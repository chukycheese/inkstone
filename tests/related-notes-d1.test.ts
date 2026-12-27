import { beforeEach, describe, expect, it, vi } from 'vitest'
import { segmentCJK } from '../src/shared/markdown-utils'
import { SCHEMA_STATEMENTS } from '../src/worker/db/schema'
import {
  AI_EMBEDDING_MODEL,
  clearSemanticCandidateCache,
  encodeVector,
  findRelatedNotes,
} from '../src/worker/mcp/ai-search'
import { SqliteD1 } from './helpers/sqlite-d1'

const DIMS = 1024
const USER = 'user-1'
const OTHER = 'other-user'

const FTS_STATEMENT = `CREATE VIRTUAL TABLE IF NOT EXISTS notes_fts USING fts5(
  note_id,
  user_id UNINDEXED,
  title,
  body,
  tokenize = "unicode61 remove_diacritics 2"
)`

interface RecordedStatement {
  sql: string
  binds: unknown[]
}

function makeSqlite(withFts: boolean) {
  const sqlite = new SqliteD1()
  for (const stmt of SCHEMA_STATEMENTS) sqlite.db.exec(stmt)
  if (withFts) sqlite.db.exec(FTS_STATEMENT)
  for (const uid of [USER, OTHER]) {
    sqlite.db.prepare(
      `INSERT INTO users (id, username, password_hash, login, name, created_at, last_seen_at)
       VALUES (?, ?, 'x', ?, ?, 0, 0)`,
    ).run(uid, uid, uid, uid)
  }
  return sqlite
}

function recordStatements(sqlite: SqliteD1): RecordedStatement[] {
  const recorded: RecordedStatement[] = []
  const original = sqlite.prepare.bind(sqlite)
  sqlite.prepare = ((sql: string) => {
    const stmt = original(sql)
    const bind = stmt.bind.bind(stmt)
    stmt.bind = (...binds: unknown[]) => {
      recorded.push({ sql, binds })
      return bind(...binds)
    }
    return stmt
  }) as typeof sqlite.prepare
  return recorded
}

function seedNote(
  sqlite: SqliteD1,
  id: string,
  userId: string,
  title: string,
  excerpt: string,
  opts: { folderId?: string | null; deletedAt?: number | null; updatedAt?: number; fts?: boolean; content?: string } = {},
) {
  const updatedAt = opts.updatedAt ?? 100
  sqlite.db.prepare(
    `INSERT INTO notes (id, user_id, folder_id, title, title_key, content, excerpt, rev, created_at, updated_at, deleted_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 1, 100, ?, ?)`,
  ).run(
    id,
    userId,
    opts.folderId ?? null,
    title,
    title.toLowerCase(),
    opts.content ?? excerpt,
    excerpt,
    updatedAt,
    opts.deletedAt ?? null,
  )
  if (opts.fts) indexFts(sqlite, id, userId, title, opts.content ?? excerpt)
}

function indexFts(sqlite: SqliteD1, id: string, userId: string, title: string, body: string) {
  sqlite.db.prepare(
    `INSERT INTO notes_fts (note_id, user_id, title, body) VALUES (?, ?, ?, ?)`,
  ).run(id, userId, segmentCJK(title), segmentCJK(body))
}

function seedTag(sqlite: SqliteD1, id: string, userId: string, name: string, noteIds: readonly string[]) {
  sqlite.db.prepare(`INSERT INTO tags (id, user_id, name, created_at) VALUES (?, ?, ?, 0)`).run(id, userId, name)
  for (const noteId of noteIds) {
    sqlite.db.prepare(`INSERT INTO note_tags (note_id, tag_id) VALUES (?, ?)`).run(noteId, id)
  }
}

function seedQueue(sqlite: SqliteD1, noteId: string, userId: string, kind: 'upsert' | 'delete', createdAt: number) {
  sqlite.db.prepare(
    `INSERT INTO fts_index_queue (user_id, note_id, kind, created_at) VALUES (?, ?, ?, ?)`,
  ).run(userId, noteId, kind, createdAt)
}

function queryPlan(sqlite: SqliteD1, sql: string, binds: unknown[]): string[] {
  const rows = sqlite.db
    .prepare(`EXPLAIN QUERY PLAN ${sql}`)
    .all(...(binds as never[])) as Array<{ detail: string }>
  return rows.map((row) => row.detail)
}

function vector(dominantIndex: number, weight = 1): ArrayBuffer {
  const values = new Float32Array(DIMS).fill(0.05)
  values[dominantIndex] = weight
  return encodeVector(values)
}

function fakeAi(dominantIndex = 0) {
  return {
    run: vi.fn(async (model: string) => {
      expect(model).toBe(AI_EMBEDDING_MODEL)
      const values = new Array<number>(DIMS).fill(0.05)
      values[dominantIndex] = 1
      return { data: [{ embedding: values }] }
    }),
  }
}

function fullTableScans(plans: Array<{ label: string; details: string[] }>): string[] {
  const offenders: string[] = []
  for (const { label, details } of plans) {
    for (const detail of details) {
      if (/^SCAN (n|notes|e|ai_note_embeddings)\b/.test(detail)) offenders.push(`${label}: ${detail}`)
    }
  }
  return offenders
}

beforeEach(() => {
  clearSemanticCandidateCache()
})

describe('findRelatedNotes fallback D1 read paths', () => {
  it('collects keyword candidates through notes_fts and keeps access, deletion, and shared-folder rules', async () => {
    const sqlite = makeSqlite(true)
    sqlite.db.prepare(
      `INSERT INTO folders (id, user_id, name, created_at, updated_at) VALUES ('shared-f', ?, 'Shared', 1, 1)`,
    ).run(OTHER)
    sqlite.db.prepare(
      `INSERT INTO folder_shares (folder_id, owner_user_id, grantee_user_id, role) VALUES ('shared-f', ?, ?, 'read')`,
    ).run(OTHER, USER)

    seedNote(sqlite, 'src', USER, 'Cloudflare Workers', 'Workers AI and Vectorize guide', { updatedAt: 500, fts: true })
    seedNote(sqlite, 'own-rel', USER, 'Workers Caching', 'Caching in Cloudflare Workers', { updatedAt: 400, fts: true })
    seedNote(sqlite, 'shared-rel', OTHER, 'Vectorize Setup', 'Vectorize index setup', {
      folderId: 'shared-f', updatedAt: 300, fts: true,
    })
    seedNote(sqlite, 'deleted-rel', USER, 'Cloudflare Deleted', 'Workers AI deleted note', {
      deletedAt: 999, updatedAt: 600, fts: true,
    })
    seedNote(sqlite, 'private-other', OTHER, 'Cloudflare Secret', 'Workers AI private note', { updatedAt: 700, fts: true })
    for (let index = 0; index < 40; index++) {
      seedNote(sqlite, `filler-${index}`, USER, `Unrelated ${index}`, 'zzz nothing in common', {
        updatedAt: 50, fts: true,
      })
    }

    const recorded = recordStatements(sqlite)
    const res = await findRelatedNotes(
      {} as never,
      sqlite as unknown as D1Database,
      USER,
      { id: 'src', title: 'Cloudflare Workers', content: 'Workers AI and Vectorize guide', tags: [] },
    )

    expect(res.mode).toBe('fallback')
    const ids = res.related.map((item) => item.id)
    expect(ids).toContain('own-rel')
    expect(ids).toContain('shared-rel')
    expect(ids).not.toContain('src')
    expect(ids).not.toContain('deleted-rel')
    expect(ids).not.toContain('private-other')
    expect(res.related.length).toBeLessThanOrEqual(3)

    const ftsStatements = recorded.filter((stmt) => /notes_fts MATCH/.test(stmt.sql))
    expect(ftsStatements).toHaveLength(1)
    const likeStatements = recorded.filter((stmt) => /\bLIKE\b/i.test(stmt.sql))
    expect(likeStatements.length).toBeGreaterThan(0)
    expect(likeStatements.every((stmt) => /fts_index_queue/.test(stmt.sql))).toBe(true)
    expect(fullTableScans(
      recorded.map((stmt, index) => ({
        label: `stmt-${index}`,
        details: queryPlan(sqlite, stmt.sql, stmt.binds),
      })),
    )).toEqual([])
  })

  it('merges notes still waiting in fts_index_queue into keyword candidates within the bounded window', async () => {
    const sqlite = makeSqlite(true)
    seedNote(sqlite, 'src', USER, 'Cloudflare Workers', 'Workers AI and Vectorize guide', { updatedAt: 500, fts: true })
    seedNote(sqlite, 'indexed-rel', USER, 'Workers Caching', 'Caching in Workers', { updatedAt: 400, fts: true })
    seedNote(sqlite, 'fresh-rel', USER, 'Workers Pending', 'Fresh note still queued for FTS', { updatedAt: 600 })
    seedNote(sqlite, 'pending-deleted', USER, 'Workers Deleted', 'deleted pending note', { deletedAt: 999, updatedAt: 700 })
    seedNote(sqlite, 'pending-other', OTHER, 'Workers Other', 'other user queue note', { updatedAt: 800 })
    seedNote(sqlite, 'pending-no-match', USER, 'Unrelated', 'zzz nothing in common', { updatedAt: 650 })
    seedNote(sqlite, 'pending-old', USER, 'Workers Old Pending', 'queued long ago', { updatedAt: 100 })
    seedQueue(sqlite, 'fresh-rel', USER, 'upsert', 900)
    seedQueue(sqlite, 'pending-deleted', USER, 'upsert', 890)
    seedQueue(sqlite, 'pending-no-match', USER, 'upsert', 880)
    seedQueue(sqlite, 'pending-other', OTHER, 'upsert', 999)
    seedQueue(sqlite, 'pending-old', USER, 'upsert', 1)
    for (let index = 0; index < 45; index++) {
      seedQueue(sqlite, `queue-filler-${index}`, USER, 'upsert', 100 + index)
    }

    const recorded = recordStatements(sqlite)
    const res = await findRelatedNotes(
      {} as never,
      sqlite as unknown as D1Database,
      USER,
      { id: 'src', title: 'Cloudflare Workers', content: 'Workers AI and Vectorize guide', tags: [] },
    )

    expect(res.mode).toBe('fallback')
    const ids = res.related.map((item) => item.id)
    expect(ids).toContain('fresh-rel')
    expect(ids).toContain('indexed-rel')
    expect(ids).not.toContain('pending-old')
    expect(ids).not.toContain('pending-deleted')
    expect(ids).not.toContain('pending-other')
    expect(ids).not.toContain('pending-no-match')
    expect(ids).not.toContain('src')

    const pendingStatements = recorded.filter((stmt) => /FROM \(SELECT q\.note_id AS note_id/.test(stmt.sql))
    expect(pendingStatements).toHaveLength(1)
    const pending = pendingStatements[0]!
    expect(pending.sql).toContain('fts_index_queue')
    expect(pending.sql).toContain('deleted_at IS NULL')
    expect(pending.sql).toContain('n.id != ?2')
    expect(pending.sql).toContain('folder_shares')
    expect(pending.binds[0]).toBe(USER)
    expect(pending.binds[1]).toBe('src')
    expect(pending.binds[2]).toBe(40)
    const details = queryPlan(sqlite, pending.sql, pending.binds)
    expect(details.some((line) => line.includes('idx_fts_index_queue_due'))).toBe(true)
    expect(fullTableScans([{ label: 'pending', details }])).toEqual([])
    expect(fullTableScans(recorded.map((stmt, index) => ({
      label: `stmt-${index}`,
      details: queryPlan(sqlite, stmt.sql, stmt.binds),
    })))).toEqual([])
  })

  it('scores shared tags above keyword-only matches and honours limit and ordering', async () => {
    const sqlite = makeSqlite(true)
    seedNote(sqlite, 'src', USER, 'Source Note', 'alpha beta keywordzz', { updatedAt: 500, fts: true })
    seedNote(sqlite, 'tag-two', USER, 'Nothing Shared', 'plain text', { updatedAt: 100, fts: true })
    seedNote(sqlite, 'tag-one', USER, 'Plain Guide', 'nothing else', { updatedAt: 250, fts: true })
    seedNote(sqlite, 'kw-title', USER, 'Alpha Guide', 'keywordzz notes', { updatedAt: 200, fts: true })
    seedNote(sqlite, 'kw-only-new', USER, 'Keywordzz Digest', 'other text', { updatedAt: 400, fts: true })
    seedNote(sqlite, 'kw-only-old', USER, 'Keywordzz Weekly', 'other text', { updatedAt: 300, fts: true })
    seedTag(sqlite, 'tag-a', USER, 'alpha', ['src', 'tag-two', 'tag-one'])
    seedTag(sqlite, 'tag-b', USER, 'beta', ['src', 'tag-two'])

    const recorded = recordStatements(sqlite)
    const res = await findRelatedNotes(
      {} as never,
      sqlite as unknown as D1Database,
      USER,
      { id: 'src', title: 'Source Note', content: 'alpha beta keywordzz', tags: ['alpha', 'beta'] },
    )

    expect(res.mode).toBe('fallback')
    const ids = res.related.map((item) => item.id)
    expect(ids).toEqual(['tag-two', 'tag-one', 'kw-title'])
    expect(ids).not.toContain('src')
    expect(res.related.length).toBeLessThanOrEqual(3)
    const scores = res.related.map((item) => item.score)
    expect([...scores].sort((a, b) => b - a)).toEqual(scores)
    const tagTwo = res.related.find((item) => item.id === 'tag-two')!
    const kwOnly = res.related.find((item) => item.id === 'kw-title')!
    expect(tagTwo.score).toBeGreaterThan(kwOnly.score)
    expect(recorded.some((stmt) => /WITH matched_tags/.test(stmt.sql))).toBe(true)
    expect(fullTableScans(recorded.map((stmt, index) => ({
      label: `stmt-${index}`,
      details: queryPlan(sqlite, stmt.sql, stmt.binds),
    })))).toEqual([])

    const limited = await findRelatedNotes(
      {} as never,
      sqlite as unknown as D1Database,
      USER,
      { id: 'src', title: 'Source Note', content: 'alpha beta keywordzz', tags: ['alpha', 'beta'] },
      1,
    )
    expect(limited.related.map((item) => item.id)).toEqual(['tag-two'])
  })

  it('falls back to a bounded recent-note scan when notes_fts is unavailable', async () => {
    const sqlite = makeSqlite(false)
    sqlite.db.prepare(
      `INSERT INTO folders (id, user_id, name, created_at, updated_at) VALUES ('shared-f', ?, 'Shared', 1, 1)`,
    ).run(OTHER)
    sqlite.db.prepare(
      `INSERT INTO folder_shares (folder_id, owner_user_id, grantee_user_id, role) VALUES ('shared-f', ?, ?, 'read')`,
    ).run(OTHER, USER)

    seedNote(sqlite, 'src', USER, 'Cloudflare Workers', 'Workers AI and Vectorize guide', { updatedAt: 900 })
    seedNote(sqlite, 'own-rel', USER, 'Workers Caching', 'Caching in Workers', { updatedAt: 400 })
    seedNote(sqlite, 'shared-rel', OTHER, 'Vectorize Setup', 'Vectorize index setup', {
      folderId: 'shared-f', updatedAt: 300,
    })
    seedNote(sqlite, 'deleted-rel', USER, 'Workers Deleted', 'Workers AI deleted', { deletedAt: 999, updatedAt: 600 })
    seedNote(sqlite, 'private-other', OTHER, 'Workers Secret', 'Workers AI private', { updatedAt: 700 })
    for (let index = 0; index < 30; index++) {
      seedNote(sqlite, `filler-${index}`, USER, `Unrelated ${index}`, 'zzz', { updatedAt: 50 })
    }

    const recorded = recordStatements(sqlite)
    const res = await findRelatedNotes(
      {} as never,
      sqlite as unknown as D1Database,
      USER,
      { id: 'src', title: 'Cloudflare Workers', content: 'Workers AI and Vectorize guide', tags: [] },
    )

    expect(res.mode).toBe('fallback')
    const ids = res.related.map((item) => item.id)
    expect(ids).toContain('own-rel')
    expect(ids).toContain('shared-rel')
    expect(ids).not.toContain('src')
    expect(ids).not.toContain('deleted-rel')
    expect(ids).not.toContain('private-other')

    const executed = recorded.filter((stmt) => !/notes_fts/.test(stmt.sql))
    const recentScan = executed.find((stmt) => /is_archived ASC/.test(stmt.sql))
    expect(recentScan).toBeTruthy()
    const detail = queryPlan(sqlite, recentScan!.sql, recentScan!.binds)
    expect(detail.some((line) => line.includes('idx_notes_user_updated'))).toBe(true)
    expect(fullTableScans(executed.map((stmt, index) => ({
      label: `stmt-${index}`,
      details: queryPlan(sqlite, stmt.sql, stmt.binds),
    })))).toEqual([])
  })
})

describe('findRelatedNotes semantic D1 read paths', () => {
  it('reads embedding versions and source vectors through indexed lookups, including shared folders', async () => {
    const sqlite = makeSqlite(false)
    sqlite.db.prepare(
      `INSERT INTO folders (id, user_id, name, created_at, updated_at) VALUES ('shared-f', ?, 'Shared', 1, 1)`,
    ).run(OTHER)
    sqlite.db.prepare(
      `INSERT INTO folder_shares (folder_id, owner_user_id, grantee_user_id, role) VALUES ('shared-f', ?, ?, 'read')`,
    ).run(OTHER, USER)
    sqlite.db.prepare(`INSERT INTO app_meta (key, value) VALUES (?, '1')`).run(`ai-search-enabled:${USER}`)

    seedNote(sqlite, 'src', USER, 'Source', 'body', { updatedAt: 500 })
    seedNote(sqlite, 'own-rel', USER, 'Own Related', 'body', { updatedAt: 400 })
    seedNote(sqlite, 'shared-rel', OTHER, 'Shared Related', 'body', { folderId: 'shared-f', updatedAt: 300 })
    seedNote(sqlite, 'shared-new', OTHER, 'Shared New', 'body', { folderId: 'shared-f', updatedAt: 350 })

    const insertEmbedding = sqlite.db.prepare(
      `INSERT INTO ai_note_embeddings (user_id, note_id, model, vector, indexed_at) VALUES (?, ?, ?, ?, ?)`,
    )
    insertEmbedding.run(USER, 'src', AI_EMBEDDING_MODEL, Buffer.from(vector(0, 1)), 100)
    insertEmbedding.run(USER, 'own-rel', AI_EMBEDDING_MODEL, Buffer.from(vector(0, 0.95)), 100)
    insertEmbedding.run(OTHER, 'shared-rel', AI_EMBEDDING_MODEL, Buffer.from(vector(0, 0.9)), 110)

    const recorded = recordStatements(sqlite)
    const ai = fakeAi(0)
    const res = await findRelatedNotes(
      { AI: ai } as never,
      sqlite as unknown as D1Database,
      USER,
      { id: 'src', title: 'Source', content: 'body', tags: [] },
    )

    expect(res.mode).toBe('semantic')
    expect(ai.run).not.toHaveBeenCalled()
    expect(res.related.map((item) => item.id)).toEqual(['own-rel', 'shared-rel'])

    const versionStatement = recorded.find((stmt) => /MAX\(version\) AS version/.test(stmt.sql))
    expect(versionStatement).toBeTruthy()
    expect(versionStatement!.sql).toContain('folder_shares')
    const vectorStatement = recorded.find((stmt) => /SELECT e\.vector FROM ai_note_embeddings e/.test(stmt.sql))
    expect(vectorStatement).toBeTruthy()
    expect(fullTableScans(recorded.map((stmt, index) => ({
      label: `stmt-${index}`,
      details: queryPlan(sqlite, stmt.sql, stmt.binds),
    })))).toEqual([])

    insertEmbedding.run(OTHER, 'shared-new', AI_EMBEDDING_MODEL, Buffer.from(vector(0, 0.92)), 200)
    const next = await findRelatedNotes(
      { AI: ai } as never,
      sqlite as unknown as D1Database,
      USER,
      { id: 'src', title: 'Source', content: 'body', tags: [] },
    )
    expect(next.mode).toBe('semantic')
    expect(next.related.map((item) => item.id)).toEqual(['own-rel', 'shared-new', 'shared-rel'])
  })

  it('finds an existing embedding for a shared-folder note through the shared branch', async () => {
    const sqlite = makeSqlite(false)
    sqlite.db.prepare(
      `INSERT INTO folders (id, user_id, name, created_at, updated_at) VALUES ('shared-f', ?, 'Shared', 1, 1)`,
    ).run(OTHER)
    sqlite.db.prepare(
      `INSERT INTO folder_shares (folder_id, owner_user_id, grantee_user_id, role) VALUES ('shared-f', ?, ?, 'read')`,
    ).run(OTHER, USER)
    sqlite.db.prepare(`INSERT INTO app_meta (key, value) VALUES (?, '1')`).run(`ai-search-enabled:${USER}`)

    seedNote(sqlite, 'shared-src', OTHER, 'Shared Source', 'body', { folderId: 'shared-f', updatedAt: 500 })
    seedNote(sqlite, 'own-rel', USER, 'Own Related', 'body', { updatedAt: 400 })
    sqlite.db.prepare(
      `INSERT INTO ai_note_embeddings (user_id, note_id, model, vector, indexed_at) VALUES (?, ?, ?, ?, ?)`,
    ).run(OTHER, 'shared-src', AI_EMBEDDING_MODEL, Buffer.from(vector(0, 1)), 100)
    sqlite.db.prepare(
      `INSERT INTO ai_note_embeddings (user_id, note_id, model, vector, indexed_at) VALUES (?, ?, ?, ?, ?)`,
    ).run(USER, 'own-rel', AI_EMBEDDING_MODEL, Buffer.from(vector(0, 0.9)), 100)

    const ai = fakeAi(0)
    const res = await findRelatedNotes(
      { AI: ai } as never,
      sqlite as unknown as D1Database,
      USER,
      { id: 'shared-src', title: 'Shared Source', content: 'body', tags: [] },
    )

    expect(res.mode).toBe('semantic')
    expect(ai.run).not.toHaveBeenCalled()
    expect(res.related.map((item) => item.id)).toEqual(['own-rel'])
  })
})
