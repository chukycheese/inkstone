import { beforeEach, describe, expect, it } from 'vitest'
import { SCHEMA_STATEMENTS } from '../src/worker/db/schema'
import {
  isExpiredLintReportTitle,
  lintReportCutoffDate,
  pruneExpiredLintReports,
} from '../src/worker/routes/lint'
import { SqliteD1 } from './helpers/sqlite-d1'

// Fixed clock: 2026-12-31 04:00 UTC is 13:00 KST on the same day, so the
// cutoff lands on 2026-12-25 and day-8-and-older reports (2026-12-24) expire.
const NOW = Date.parse('2026-12-31T04:00:00Z')
const CUTOFF = '2026-12-25'
const USER = 'retention-user'

const FTS_STATEMENT = `CREATE VIRTUAL TABLE IF NOT EXISTS notes_fts USING fts5(
  note_id,
  user_id UNINDEXED,
  title,
  body,
  tokenize = "unicode61 remove_diacritics 2"
)`

let db: SqliteD1

function reportTitle(date: string): string {
  return `LLM Wiki Lint Report — ${date}`
}

function seedNote(id: string, title: string): void {
  db.db.prepare(
    `INSERT INTO notes (id, user_id, title, title_key, content, rev, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'snapshot', 1, 1, 1)`,
  ).run(id, USER, title, title.toLowerCase())
}

function seedLink(id: string, targetKey: string, targetNoteId: string | null): void {
  db.db.prepare(
    `INSERT INTO links (source_note_id, target_key, target_title, target_note_id, user_id)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(id, targetKey, 'target', targetNoteId, USER)
}

function seedAiRows(noteId: string): void {
  db.db.prepare(
    `INSERT INTO ai_note_embeddings (user_id, note_id, model, vector, indexed_at)
     VALUES (?, ?, 'test-model', x'00', 1)`,
  ).run(USER, noteId)
  db.db.prepare(
    `INSERT INTO ai_index_queue (user_id, note_id, kind, created_at)
     VALUES (?, ?, 'delete', 1)`,
  ).run(USER, noteId)
}

function seedFts(noteId: string, title: string): void {
  db.db.prepare(
    `INSERT INTO notes_fts (note_id, user_id, title, body) VALUES (?, ?, ?, 'snapshot')`,
  ).run(noteId, USER, title)
}

function noteState(id: string): { rev: number; deleted_at: number | null; updated_at: number } {
  return db.db.prepare(
    `SELECT rev, deleted_at, updated_at FROM notes WHERE id = ?`,
  ).get(id) as { rev: number; deleted_at: number | null; updated_at: number }
}

function count(sql: string, ...binds: string[]): number {
  const row = db.db.prepare(sql).get(...binds) as { n: number }
  return Number(row.n)
}

beforeEach(() => {
  db = new SqliteD1()
  for (const statement of SCHEMA_STATEMENTS) db.exec(statement)
  db.db.prepare(
    `INSERT INTO users (id, username, password_hash, login, name, created_at, last_seen_at)
     VALUES (?, ?, 'x', ?, ?, 0, 0)`,
  ).run(USER, USER, USER, 'Retention User')
})

describe('lintReportCutoffDate', () => {
  it('keeps the last 7 KST calendar days including today', () => {
    expect(lintReportCutoffDate(NOW)).toBe(CUTOFF)
  })

  it('rolls over at the KST midnight boundary', () => {
    // 15:30 UTC is already 2027-01-01 in KST, so the window moves one day.
    expect(lintReportCutoffDate(Date.parse('2026-12-31T15:30:00Z'))).toBe('2026-12-26')
    expect(lintReportCutoffDate(Date.parse('2026-12-31T14:59:59Z'))).toBe('2026-12-25')
  })
})

describe('isExpiredLintReportTitle', () => {
  it('matches only exact titles older than the cutoff', () => {
    expect(isExpiredLintReportTitle(reportTitle('2026-11-01'), CUTOFF)).toBe(true)
    expect(isExpiredLintReportTitle(reportTitle('2026-12-25'), CUTOFF)).toBe(false)
    expect(isExpiredLintReportTitle(reportTitle('2026-12-31'), CUTOFF)).toBe(false)
    expect(isExpiredLintReportTitle(reportTitle('2027-01-02'), CUTOFF)).toBe(false)
  })

  it('rejects lookalike titles', () => {
    expect(isExpiredLintReportTitle(`${reportTitle('2026-11-01')} (old)`, CUTOFF)).toBe(false)
    expect(isExpiredLintReportTitle(`My ${reportTitle('2026-11-01')}`, CUTOFF)).toBe(false)
    expect(isExpiredLintReportTitle('LLM Wiki Lint Report 2026-11-01', CUTOFF)).toBe(false)
    expect(isExpiredLintReportTitle('LLM Wiki Lint Report — 2026/11/01', CUTOFF)).toBe(false)
    expect(isExpiredLintReportTitle('LLM Wiki Lint Report — 2026-11-1', CUTOFF)).toBe(false)
    expect(isExpiredLintReportTitle('llm wiki lint report — 2026-11-01', CUTOFF)).toBe(false)
  })
})

describe('pruneExpiredLintReports', () => {
  it('keeps the newest 7 KST days and future-dated reports', async () => {
    const dates = ['2026-12-25', '2026-12-26', '2026-12-27', '2026-12-28', '2026-12-29', '2026-12-30', '2026-12-31', '2027-01-02']
    dates.forEach((date, index) => seedNote(`keep-${index}`, reportTitle(date)))

    await expect(pruneExpiredLintReports(db, { now: NOW })).resolves.toEqual({ pruned: 0 })
    dates.forEach((_date, index) => expect(noteState(`keep-${index}`).deleted_at).toBeNull())
    expect(count('SELECT COUNT(*) AS n FROM changes')).toBe(0)
  })

  it('soft-deletes expired reports with the full MCP trash side effects', async () => {
    db.exec(FTS_STATEMENT)
    seedNote('old-report', reportTitle('2026-12-24'))
    seedNote('older-report', reportTitle('2026-12-20'))
    seedNote('keep-report', reportTitle('2026-12-25'))
    seedNote('linker-note', 'Some concept note')
    seedLink('old-report', 'some concept note', 'linker-note')
    seedLink('linker-note', 'llm wiki lint report — 2026-12-24', 'old-report')
    seedAiRows('old-report')
    seedFts('old-report', reportTitle('2026-12-24'))

    await expect(pruneExpiredLintReports(db, { ftsEnabled: true, now: NOW })).resolves.toEqual({ pruned: 2 })

    const trashed = noteState('old-report')
    expect(trashed.deleted_at).toBe(NOW)
    expect(trashed.updated_at).toBe(NOW)
    expect(trashed.rev).toBe(2)
    expect(noteState('older-report').deleted_at).toBe(NOW)
    expect(noteState('keep-report')).toMatchObject({ rev: 1, deleted_at: null })
    expect(noteState('linker-note')).toMatchObject({ rev: 1, deleted_at: null })

    // Outgoing links of the report are gone; the inbound link survives as an
    // unresolved link (target_note_id NULL) because no live note carries the
    // trashed report's title anymore.
    expect(count('SELECT COUNT(*) AS n FROM links WHERE source_note_id = ?', 'old-report')).toBe(0)
    const inbound = db.db.prepare(
      `SELECT target_note_id FROM links WHERE source_note_id = ?`,
    ).get('linker-note') as { target_note_id: string | null }
    expect(inbound.target_note_id).toBeNull()

    expect(count('SELECT COUNT(*) AS n FROM changes WHERE user_id = ? AND entity = ? AND op = ?', USER, 'note', 'upsert')).toBe(2)
    expect(count('SELECT COUNT(*) AS n FROM ai_note_embeddings WHERE note_id = ?', 'old-report')).toBe(0)
    expect(count('SELECT COUNT(*) AS n FROM ai_index_queue WHERE note_id = ?', 'old-report')).toBe(0)
    expect(count('SELECT COUNT(*) AS n FROM notes_fts WHERE note_id = ?', 'old-report')).toBe(0)
  })

  it('ignores lookalike titles even inside 98 Logs', async () => {
    db.db.prepare(
      `INSERT INTO folders (id, user_id, name, position, created_at, updated_at)
       VALUES ('folder-logs', ?, '98 Logs', 0, 0, 0)`,
    ).run(USER)
    db.db.prepare(`UPDATE notes SET folder_id = 'folder-logs' WHERE user_id = ?`).run(USER)
    seedNote('lookalike-1', `${reportTitle('2026-11-01')} (old)`)
    seedNote('lookalike-2', `My ${reportTitle('2026-11-01')}`)
    seedNote('lookalike-3', 'LLM Wiki Lint Report 2026-11-01')
    seedNote('lookalike-4', 'LLM Wiki Lint Report — 2026/11/01')
    seedNote('lookalike-5', 'LLM Wiki Lint Report — 2026-11-1')
    seedNote('lookalike-6', 'llm wiki lint report — 2026-11-01')
    seedNote('expired-report', reportTitle('2026-12-24'))

    await expect(pruneExpiredLintReports(db, { now: NOW })).resolves.toEqual({ pruned: 1 })

    for (let index = 1; index <= 6; index += 1) {
      expect(noteState(`lookalike-${index}`).deleted_at).toBeNull()
    }
    expect(noteState('expired-report').deleted_at).toBe(NOW)
  })

  it('is a no-op with zero writes on an empty database', async () => {
    await expect(pruneExpiredLintReports(db, { now: NOW })).resolves.toEqual({ pruned: 0 })
    expect(count('SELECT COUNT(*) AS n FROM changes')).toBe(0)
  })

  it('prunes at most the batch, oldest titles first', async () => {
    for (let day = 1; day <= 25; day += 1) {
      const date = `2026-11-${String(day).padStart(2, '0')}`
      seedNote(`report-${day}`, reportTitle(date))
    }

    await expect(pruneExpiredLintReports(db, { now: NOW, batch: 10 })).resolves.toEqual({ pruned: 10 })

    // Titles sort lexicographically, so for zero-padded dates the scan order
    // is also chronological: the oldest 10 reports are the ones pruned.
    for (let day = 1; day <= 10; day += 1) {
      expect(noteState(`report-${day}`).deleted_at).toBe(NOW)
    }
    for (let day = 11; day <= 25; day += 1) {
      expect(noteState(`report-${day}`).deleted_at).toBeNull()
    }
  })
})
