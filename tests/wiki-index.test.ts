import { beforeEach, describe, expect, it } from 'vitest'
import { SCHEMA_STATEMENTS } from '../src/worker/db/schema'
import { buildWikiIndex } from '../src/worker/lib/wiki-index'
import { SqliteD1 } from './helpers/sqlite-d1'

const USER = 'user-1'

let db: SqliteD1

beforeEach(() => {
  db = new SqliteD1()
  for (const statement of SCHEMA_STATEMENTS) db.exec(statement)
})

function insertFolder(id: string, name: string, position = 0): void {
  db.db.prepare(
    `INSERT INTO folders (id, user_id, parent_id, name, position, created_at, updated_at)
     VALUES (?, ?, NULL, ?, ?, 0, 0)`,
  ).run(id, USER, name, position)
}

function insertNote(
  id: string,
  title: string,
  content: string,
  options: { folderId?: string; archived?: boolean; updatedAt?: number } = {},
): void {
  db.db.prepare(
    `INSERT INTO notes (id, user_id, folder_id, title, title_key, content, excerpt, is_archived, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, '', ?, 0, ?)`,
  ).run(id, USER, options.folderId ?? null, title, title.toLowerCase(), content, options.archived ? 1 : 0, options.updatedAt ?? 0)
}

function insertLink(sourceNoteId: string, targetTitle: string, targetNoteId: string | null): void {
  db.db.prepare(
    `INSERT INTO links (user_id, source_note_id, target_key, target_title, target_note_id)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(USER, sourceNoteId, targetTitle.trim().toLowerCase(), targetTitle, targetNoteId)
}

describe('buildWikiIndex (issue #32)', () => {
  it('returns an empty-shell index for a wiki without notes', async () => {
    const result = await buildWikiIndex(db as unknown as D1Database, USER)
    expect(result.total_notes).toBe(0)
    expect(result.truncated).toBe(false)
    expect(result.index).toContain('# 위키 인덱스')
    expect(result.index).toContain('- 총 노트: 0')
    expect(result.index).toContain('- 신뢰: human-reviewed 0 / machine-confirmed 0 / unverified 0')
  })

  it('summarises folders, trust, hubs and recent entry points', async () => {
    insertFolder('f1', '01 Concepts', 1)
    insertFolder('f2', '02 Papers', 2)
    insertFolder('f3', '30 Empty', 3)
    insertFolder('f4', '99 Logs', 4)
    insertNote('n1', 'Alpha', '## Wiki\n\n> status: distilled\n> trust: human-reviewed\n> verified_at: 2026-12-01', { folderId: 'f1', updatedAt: Date.UTC(2026, 11, 28) })
    insertNote('n2', 'Beta', '> status: distilled', { folderId: 'f1', updatedAt: Date.UTC(2026, 11, 27) })
    insertNote('n3', 'Gamma', 'raw 본문', { folderId: 'f2', updatedAt: Date.UTC(2026, 11, 26) })
    insertNote('n4', 'Lint Report — 2026-12-28', '> status: lint', { folderId: 'f4', updatedAt: Date.UTC(2026, 11, 28) })
    insertLink('n3', 'Alpha', 'n1')
    insertLink('n2', 'Alpha', 'n1')
    insertLink('n1', 'Beta', 'n2')

    const result = await buildWikiIndex(db as unknown as D1Database, USER)
    expect(result.total_notes).toBe(4)
    expect(result.index).toContain('- 신뢰: human-reviewed 1 / machine-confirmed 0 / unverified 3')
    expect(result.index).toContain('- 폴더: 01 Concepts 2 · 02 Papers 1 · 99 Logs 1 (lint)')
    expect(result.index).toContain('- 빈 폴더 1: 30 Empty')
    expect(result.index).toContain('- 허브 노트: [[Alpha]] ×3 · [[Beta]] ×2')
    expect(result.index).toContain('- 최근 정리: [[Alpha]] 12-28 · [[Beta]] 12-27')
    expect(result.index).toContain('- 최근 검증: [[Alpha]] 12-28')
  })

  it('excludes archived notes and lint reports from the knowledge lists', async () => {
    insertNote('n1', 'Alpha', '> status: distilled', { updatedAt: Date.UTC(2026, 11, 28) })
    insertNote('n2', 'Archived capture', '> status: distilled', { archived: true, updatedAt: Date.UTC(2026, 11, 27) })
    insertNote('n3', 'LLM Wiki Lint Report — 2026-12-27', '> status: distilled', { updatedAt: Date.UTC(2026, 11, 26) })

    const result = await buildWikiIndex(db as unknown as D1Database, USER)
    expect(result.total_notes).toBe(3)
    expect(result.index).toContain('- 신뢰: human-reviewed 0 / machine-confirmed 0 / unverified 1')
    expect(result.index).toContain('- 최근 정리: [[Alpha]] 12-28')
    expect(result.index).not.toContain('Archived capture')
    expect(result.index).not.toContain('LLM Wiki Lint Report')
  })

  it('flattens titles that cannot survive the wikilink parser (CKCZ-49)', async () => {
    insertNote('n1', 'Alpha', '> status: distilled', { updatedAt: Date.UTC(2026, 11, 28) })
    insertNote('n2', 'Paper | Source', '> status: distilled', { updatedAt: Date.UTC(2026, 11, 27) })
    insertNote('n3', 'Line\nbroken', '> status: distilled', { updatedAt: Date.UTC(2026, 11, 26) })
    insertLink('n3', 'Alpha', 'n1')

    const result = await buildWikiIndex(db as unknown as D1Database, USER)
    expect(result.index).toContain('Paper | Source 12-27')
    expect(result.index).toContain('Line broken 12-26')
    expect(result.index).toContain('- 허브 노트: [[Alpha]] ×1 · Line broken ×1')
    expect(result.index).not.toContain('[[Paper | Source]]')
    expect(result.index).not.toContain('[[Line\nbroken]]')
  })

  it('hard-truncates past the character budget at a line boundary', async () => {
    insertFolder('f1', '폴더', 1)
    for (let i = 0; i < 30; i++) {
      insertNote(`n${i}`, `노트 ${i} — 아주 긴 제목이 들어가면 한 줄이 꽤 길어진다`, '> status: distilled', { folderId: 'f1', updatedAt: Date.UTC(2026, 11, 1) })
    }

    const result = await buildWikiIndex(db as unknown as D1Database, USER, 250)
    expect(result.truncated).toBe(true)
    expect(result.index.length).toBeLessThanOrEqual(250)
    expect(result.index.endsWith('\n…(truncated)')).toBe(true)
  })

  it('does not truncate a wiki that fits the default budget', async () => {
    insertNote('n1', 'Alpha', '> status: distilled')
    const result = await buildWikiIndex(db as unknown as D1Database, USER)
    expect(result.truncated).toBe(false)
    expect(result.index.length).toBeLessThanOrEqual(2000)
  })
})
