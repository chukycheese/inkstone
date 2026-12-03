import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Env } from '../src/worker/env'
import { SCHEMA_STATEMENTS } from '../src/worker/db/schema'
import { runInboxEnrich, INBOX_ENRICH_DAILY_META_KEY } from '../src/worker/lib/inbox-enrich'
import { SqliteD1 } from './helpers/sqlite-d1'

const USER = 'inbox-user'
const INBOX = 'folder000000000000000000001'
const PAPERS = 'folder000000000000000000002'
const NOTE_A = 'note00000000000000000000001'
const NOTE_B = 'note00000000000000000000002'
const NOTE_C = 'note00000000000000000000003'
const NOTE_D = 'note00000000000000000000004'

const BODY = `# Inbox Article\n\n${'enriched body text '.repeat(40)}`

let db: SqliteD1

function makeEnv(): Env {
  return { DB: db } as Env
}

function executionCtx(): ExecutionContext {
  return { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext
}

function seedFolder(id: string, name: string, position = 0): void {
  db.db.prepare(
    `INSERT INTO folders (id, user_id, parent_id, name, position, created_at, updated_at)
     VALUES (?, ?, NULL, ?, ?, 0, 0)`,
  ).run(id, USER, name, position)
}

function seedNote(
  id: string,
  folderId: string,
  title: string,
  content: string,
  createdAt: number,
): void {
  db.db.prepare(
    `INSERT INTO notes (id, user_id, folder_id, title, content, excerpt, rev, content_hash, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
  ).run(id, USER, folderId, title, content, content.slice(0, 100), `hash-${id}`, createdAt, createdAt)
}

function note(id: string): { title: string; content: string; rev: number; deleted_at: number | null } {
  return db.db.prepare(`SELECT title, content, rev, deleted_at FROM notes WHERE id = ?`).get(id) as {
    title: string
    content: string
    rev: number
    deleted_at: number | null
  }
}

beforeEach(() => {
  db = new SqliteD1()
  for (const statement of SCHEMA_STATEMENTS) db.exec(statement)
  db.db.prepare(
    `INSERT INTO users (id, username, password_hash, login, name, created_at, last_seen_at)
     VALUES (?, ?, 'x', ?, ?, 0, 0)`,
  ).run(USER, USER, USER, 'Inbox User')
  seedFolder(INBOX, '00 Inbox')
  seedFolder(PAPERS, '02 Papers', 1)
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('runInboxEnrich', () => {
  it('replaces a URL-only Inbox note with the jina body', async () => {
    seedNote(NOTE_A, INBOX, 'https://example.com/article', 'https://example.com/article', 1)
    const fetchMock = vi.fn(async () => new Response(BODY, { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)

    const summary = await runInboxEnrich(makeEnv(), executionCtx(), 5)

    expect(summary).toMatchObject({ processed: 1, trashed: 0, failed: 0, limited: false })
    const enriched = note(NOTE_A)
    expect(enriched.content).toContain('# Inbox Article')
    expect(enriched.content).toContain('> 출처: https://example.com/article')
    expect(enriched.title).toBe('Inbox Article')
    expect(enriched.rev).toBe(2)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('keeps one copy and trashes duplicate URLs in the Inbox before fetching', async () => {
    seedNote(NOTE_A, INBOX, 'https://example.com/article', 'https://example.com/article', 1)
    seedNote(NOTE_B, INBOX, 'https://example.com/article', 'https://example.com/article', 2)
    const fetchMock = vi.fn(async () => new Response(BODY, { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)

    const summary = await runInboxEnrich(makeEnv(), executionCtx(), 5)

    expect(summary).toMatchObject({ processed: 1, trashed: 1, failed: 0 })
    expect(note(NOTE_A).deleted_at).toBeNull()
    expect(note(NOTE_A).content).toContain('# Inbox Article')
    expect(note(NOTE_B).deleted_at).not.toBeNull()
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('trashes an Inbox stub when a richer copy of the same URL already exists elsewhere', async () => {
    seedNote(NOTE_A, INBOX, 'https://example.com/article', 'https://example.com/article', 1)
    seedNote(
      NOTE_B,
      PAPERS,
      'Already enriched',
      `# Already enriched\n\n${'full paper body '.repeat(40)}\n\n> 출처: https://example.com/article`,
      0,
    )
    const fetchMock = vi.fn(async () => new Response(BODY, { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)

    const summary = await runInboxEnrich(makeEnv(), executionCtx(), 5)

    expect(summary).toMatchObject({ processed: 0, trashed: 1, failed: 0 })
    expect(note(NOTE_A).deleted_at).not.toBeNull()
    expect(note(NOTE_B).deleted_at).toBeNull()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('leaves URL-only notes outside 00 Inbox alone', async () => {
    seedNote(NOTE_A, PAPERS, 'https://example.com/article', 'https://example.com/article', 1)
    const fetchMock = vi.fn(async () => new Response(BODY, { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)

    const summary = await runInboxEnrich(makeEnv(), executionCtx(), 5)

    expect(summary.processed).toBe(0)
    expect(note(NOTE_A).content).toBe('https://example.com/article')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('runs at most the requested batch size per day', async () => {
    seedNote(NOTE_A, INBOX, 'https://example.com/a', 'https://example.com/a', 1)
    seedNote(NOTE_B, INBOX, 'https://example.com/b', 'https://example.com/b', 2)
    seedNote(NOTE_C, INBOX, 'https://example.com/c', 'https://example.com/c', 3)
    const fetchMock = vi.fn(async () => new Response(BODY, { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)

    const summary = await runInboxEnrich(makeEnv(), executionCtx(), 2)

    expect(summary.processed).toBe(2)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(note(NOTE_A).content).toContain('# Inbox Article')
    expect(note(NOTE_B).content).toContain('# Inbox Article')
    expect(note(NOTE_C).content).toBe('https://example.com/c')
  })

  it('is limited to one run per UTC day', async () => {
    seedNote(NOTE_A, INBOX, 'https://example.com/article', 'https://example.com/article', 1)
    const fetchMock = vi.fn(async () => new Response(BODY, { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)

    expect((await runInboxEnrich(makeEnv(), executionCtx(), 5)).limited).toBe(false)
    seedNote(NOTE_D, INBOX, 'https://example.com/other', 'https://example.com/other', 2)
    const second = await runInboxEnrich(makeEnv(), executionCtx(), 5)

    expect(second).toMatchObject({ processed: 0, limited: true })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(note(NOTE_D).content).toBe('https://example.com/other')
    expect(await db.prepare(`SELECT value FROM app_meta WHERE key = ?1`).bind(INBOX_ENRICH_DAILY_META_KEY).first())
      .toMatchObject({ value: new Date().toISOString().slice(0, 10) })
  })

  it('does not spend jina calls when the Inbox has no URL-only notes', async () => {
    seedNote(NOTE_A, INBOX, 'A normal note', '# A normal note\n\nwith prose', 1)
    const fetchMock = vi.fn(async () => new Response(BODY, { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)

    const summary = await runInboxEnrich(makeEnv(), executionCtx(), 5)

    expect(summary).toMatchObject({ processed: 0, trashed: 0, failed: 0 })
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
