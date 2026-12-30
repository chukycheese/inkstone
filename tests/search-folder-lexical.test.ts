import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import { mcpUnexpectedErrorResponse } from '../src/worker/mcp/error-response'
import { searchMcpNotes } from '../src/worker/mcp/retrieval'
import { searchUserNotes } from '../src/worker/routes/search'

/**
 * Regression tests for MCP `search_notes` with `folder` + `mode: "lexical"`.
 *
 * The lexical path builds an FTS5 MATCH query whose folder qualifier becomes an
 * `EXISTS` subquery on `folders`; these tests pin the exact SQL behavior against
 * a real SQLite engine behind a D1-shaped shim so a bind/placeholder mismatch
 * or bad clause ordering cannot silently return.
 */

const USER = 'user-1'

class D1Shim {
  readonly calls: { sql: string; binds: unknown[] }[] = []

  constructor(private readonly sqlite: DatabaseSync) {}

  prepare(sql: string) {
    const stmt = this.sqlite.prepare(sql)
    const self = this
    let bound: unknown[] = []
    const call = { sql, binds: [] as unknown[] }
    this.calls.push(call)
    const statement = {
      bind(...binds: unknown[]) {
        bound = binds
        call.binds = binds
        return statement
      },
      async all<T>() {
        return { results: self.run(stmt, bound) as T[], success: true, meta: { changes: 0 } }
      },
      async first<T>() {
        return (self.run(stmt, bound)[0] ?? null) as T | null
      },
      async run() {
        self.run(stmt, bound)
        return { results: [], success: true, meta: { changes: 0 } }
      },
    }
    return statement
  }

  async batch(statements: unknown[]) {
    return statements
  }

  private run(stmt: ReturnType<DatabaseSync['prepare']>, binds: unknown[]) {
    // D1 rejects `undefined` binds; mirror the values the real path may pass.
    return stmt.all(...binds.map((b) => (b === undefined ? null : b))) as Record<string, unknown>[]
  }
}

interface SeedOptions {
  /** Folder names to create (first one gets the IELTS note). */
  folders?: string[]
  /** Queue more notes than the FTS merge window, forcing the LIKE fallback. */
  overflowFtsQueue?: boolean
  /** A second user sharing a folder that shares the first folder's name. */
  sharedFolderClash?: boolean
}

function makeDb(options: SeedOptions = {}): D1Shim {
  const folders = options.folders ?? ['10 English']
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec(`
    CREATE TABLE app_meta (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE folders (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL, parent_id TEXT, name TEXT NOT NULL,
      icon TEXT, color TEXT, position INTEGER, created_at INTEGER, updated_at INTEGER, deleted_at INTEGER
    );
    CREATE TABLE notes (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL, folder_id TEXT, title TEXT, title_key TEXT,
      content TEXT, excerpt TEXT, rev INTEGER, word_count INTEGER, char_count INTEGER,
      is_pinned INTEGER, is_starred INTEGER, is_archived INTEGER, position INTEGER,
      content_hash TEXT, created_at INTEGER, updated_at INTEGER, deleted_at INTEGER
    );
    CREATE TABLE tags (id TEXT PRIMARY KEY, user_id TEXT, name TEXT, color TEXT, is_manual INTEGER, created_at INTEGER);
    CREATE TABLE note_tags (note_id TEXT, tag_id TEXT);
    CREATE TABLE folder_shares (folder_id TEXT, owner_user_id TEXT, grantee_user_id TEXT, role TEXT);
    CREATE TABLE fts_index_queue (user_id TEXT, note_id TEXT, kind TEXT, created_at INTEGER);
    CREATE VIRTUAL TABLE notes_fts USING fts5(
      note_id, user_id UNINDEXED, title, body,
      tokenize = "unicode61 remove_diacritics 2"
    );
  `)

  folders.forEach((name, index) => {
    const id = `folder-${index}`
    sqlite
      .prepare(
        `INSERT INTO folders (id, user_id, parent_id, name, icon, color, position, created_at, updated_at, deleted_at)
         VALUES (?, ?, NULL, ?, NULL, NULL, 0, 1, 1, NULL)`,
      )
      .run(id, USER, name)
    const content = index === 0 ? 'IELTS vocabulary list' : `${name} filler text`
    const noteId = `note-${index}`
    sqlite
      .prepare(
        `INSERT INTO notes (id, user_id, folder_id, title, title_key, content, excerpt, rev, word_count, char_count,
          is_pinned, is_starred, is_archived, position, content_hash, created_at, updated_at, deleted_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 1, 3, 40, 0, 0, 0, 0, ?, 1, 2, NULL)`,
      )
      .run(noteId, USER, id, `Note ${index}`, `note ${index}`, content, content.slice(0, 20), `h${index}`)
    sqlite
      .prepare(`INSERT INTO notes_fts (note_id, user_id, title, body) VALUES (?, ?, ?, ?)`)
      .run(noteId, USER, `Note ${index}`, content)
  })

  if (options.overflowFtsQueue) {
    for (let i = 0; i < 40; i++) {
      sqlite
        .prepare(`INSERT INTO fts_index_queue (user_id, note_id, kind, created_at) VALUES (?, ?, 'upsert', ?)`)
        .run(USER, `queued-${i}`, 1000 + i)
    }
  }

  if (options.sharedFolderClash) {
    const other = 'user-2'
    sqlite
      .prepare(
        `INSERT INTO folders (id, user_id, parent_id, name, icon, color, position, created_at, updated_at, deleted_at)
         VALUES ('folder-shared', ?, NULL, '10 English', NULL, NULL, 0, 1, 1, NULL)`,
      )
      .run(other)
    sqlite
      .prepare(
        `INSERT INTO notes (id, user_id, folder_id, title, title_key, content, excerpt, rev, word_count, char_count,
          is_pinned, is_starred, is_archived, position, content_hash, created_at, updated_at, deleted_at)
         VALUES ('note-shared', ?, 'folder-shared', 'IELTS shared', 'ielts shared', 'IELTS from a friend', 'IELTS from', 1, 3, 40, 0, 0, 0, 0, 'hs', 1, 2, NULL)`,
      )
      .run(other)
    sqlite
      .prepare(`INSERT INTO notes_fts (note_id, user_id, title, body) VALUES ('note-shared', ?, 'IELTS shared', 'IELTS from a friend')`)
      .run(other)
    sqlite
      .prepare(`INSERT INTO folder_shares (folder_id, owner_user_id, grantee_user_id, role) VALUES ('folder-shared', ?, ?, 'read')`)
      .run(other, USER)
  }

  return new D1Shim(sqlite)
}

function asD1(db: D1Shim): D1Database {
  return db as unknown as D1Database
}

const LEXICAL_FOLDER_ARGS = {
  query: 'IELTS',
  folder: '10 English',
  mode: 'lexical' as const,
  limit: 10,
}

describe('search_notes with folder + mode lexical', () => {
  it('returns notes from the folder when its name contains spaces', async () => {
    const db = makeDb()
    const result = await searchMcpNotes({ DB: asD1(db) } as never, USER, 'https://x.test', true, LEXICAL_FOLDER_ARGS)
    expect(result.mode).toBe('lexical')
    expect(result.results.map((hit) => hit.id)).toEqual(['note-0'])
  })

  it('matches notes only inside the named folder, not siblings', async () => {
    const db = makeDb({ folders: ['10 English', '20 Math'] })
    const result = await searchMcpNotes({ DB: asD1(db) } as never, USER, 'https://x.test', true, LEXICAL_FOLDER_ARGS)
    expect(result.results.map((hit) => hit.id)).toEqual(['note-0'])
  })

  it('returns an empty result (no throw) when the folder does not exist', async () => {
    const db = makeDb()
    const result = await searchMcpNotes({ DB: asD1(db) } as never, USER, 'https://x.test', true, {
      ...LEXICAL_FOLDER_ARGS,
      folder: 'No Such Folder',
    })
    expect(result.results).toEqual([])
  })

  it('still filters by folder on the LIKE fallback when FTS is disabled', async () => {
    const db = makeDb({ folders: ['10 English', '20 Math'] })
    const result = await searchMcpNotes({ DB: asD1(db) } as never, USER, 'https://x.test', false, LEXICAL_FOLDER_ARGS)
    expect(result.mode).toBe('lexical')
    expect(result.results.map((hit) => hit.id)).toEqual(['note-0'])
    expect(db.calls.some((call) => call.sql.includes('notes_fts MATCH'))).toBe(false)
  })

  it('still filters by folder when the pending FTS queue overflows and search falls back to LIKE', async () => {
    const db = makeDb({ folders: ['10 English', '20 Math'], overflowFtsQueue: true })
    const result = await searchUserNotes(asD1(db), USER, 'IELTS folder:"10 English"', 20, true)
    expect(result.mode).toBe('like')
    expect(result.results.map((hit) => hit.note.id)).toEqual(['note-0'])
  })

  it('includes shared folders that carry the same name, matching listMcpFolders', async () => {
    const db = makeDb({ folders: ['10 English'], sharedFolderClash: true })
    const result = await searchMcpNotes({ DB: asD1(db) } as never, USER, 'https://x.test', true, LEXICAL_FOLDER_ARGS)
    // The folder qualifier matches by name across every folder the caller can
    // read (own + shared), the same set listMcpFolders exposes.
    expect(new Set(result.results.map((hit) => hit.id))).toEqual(new Set(['note-0', 'note-shared']))
  })

  it('binds one value per placeholder in the folder-filtered FTS query', async () => {
    const db = makeDb()
    await searchUserNotes(asD1(db), USER, 'IELTS folder:"10 English"', 20, true)
    const ftsCall = db.calls.find((call) => call.sql.includes('notes_fts MATCH'))
    expect(ftsCall).toBeDefined()
    const placeholders = new Set(ftsCall!.sql.match(/\?\d+/g) ?? [])
    const highest = Math.max(...[...placeholders].map((p) => Number(p.slice(1))))
    expect(ftsCall!.binds).toHaveLength(highest)
  })
})

describe('mcpUnexpectedErrorResponse', () => {
  it('converts an escaped error into a 500 JSON response instead of a raw worker exception', async () => {
    const response = mcpUnexpectedErrorResponse(new Error('initializeDatabase boom'))
    expect(response.status).toBe(500)
    expect(response.headers.get('Cache-Control')).toBe('no-store')
    expect(await response.json()).toEqual({
      error: { code: 'internal', message: 'initializeDatabase boom' },
    })
  })

  it('falls back to a generic message for non-Error values', async () => {
    const response = mcpUnexpectedErrorResponse('boom')
    expect(response.status).toBe(500)
    expect(((await response.json()) as { error: { message: string } }).error.message).toBe(
      'Inkstone could not complete the request',
    )
  })
})
