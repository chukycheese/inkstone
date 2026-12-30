import { Hono } from 'hono'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SCHEMA_STATEMENTS } from '../src/worker/db/schema'
import type { AppBindings, Env } from '../src/worker/env'
import { errorResponse } from '../src/worker/lib/errors'
import type { McpWriteContext } from '../src/worker/mcp/writes'
import { ensureLintLogsFolderId, lintRoutes, runWikiLint } from '../src/worker/routes/lint'
import { SqliteD1 } from './helpers/sqlite-d1'

const USER = 'lint-user'
const INBOX = 'folder000000000000000000001'
const PAPERS = 'folder000000000000000000002'
const LOGS = 'folder000000000000000000099'
const NOTE = 'note00000000000000000000001'

let db: SqliteD1

function makeEnv(): Env {
  return { DB: db } as Env
}

function executionCtx(): ExecutionContext {
  return { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext
}

function makeWriteContext(): McpWriteContext {
  return { env: makeEnv(), userId: USER, ftsEnabled: false, executionCtx: executionCtx() }
}

function makeApp(): Hono<AppBindings> {
  const app = new Hono<AppBindings>()
  app.use('*', async (c, next) => {
    c.set('userId', USER)
    c.set('database', { ftsEnabled: false })
    await next()
  })
  app.onError((err, c) => errorResponse(c, err))
  app.route('/api/lint', lintRoutes)
  return app
}

function seedFolder(id: string, name: string, position = 0): void {
  db.db.prepare(
    `INSERT INTO folders (id, user_id, parent_id, name, position, created_at, updated_at)
     VALUES (?, ?, NULL, ?, ?, 0, 0)`,
  ).run(id, USER, name, position)
}

function seedNote(id: string, folderId: string | null, title: string, content: string): void {
  db.db.prepare(
    `INSERT INTO notes (id, user_id, folder_id, title, content, excerpt, rev, content_hash, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 1, ?, 1, 1)`,
  ).run(id, USER, folderId, title, content, content.slice(0, 100), `hash-${id}`)
}

interface FolderRow {
  id: string
  name: string
  parent_id: string | null
  position: number
}

function logsFolders(): FolderRow[] {
  return db.db.prepare(
    `SELECT id, name, parent_id, position FROM folders
      WHERE user_id = ? AND lower(name) = '98 logs' AND deleted_at IS NULL`,
  ).all(USER) as unknown as FolderRow[]
}

interface ReportRow {
  id: string
  folder_id: string | null
  title: string
  content: string
}

function reportNotes(): ReportRow[] {
  return db.db.prepare(
    `SELECT id, folder_id, title, content FROM notes
      WHERE user_id = ? AND title LIKE 'LLM Wiki Lint Report%' AND deleted_at IS NULL`,
  ).all(USER) as unknown as ReportRow[]
}

beforeEach(() => {
  db = new SqliteD1()
  for (const statement of SCHEMA_STATEMENTS) db.exec(statement)
  db.db.prepare(
    `INSERT INTO users (id, username, password_hash, login, name, created_at, last_seen_at)
     VALUES (?, ?, 'x', ?, ?, 0, 0)`,
  ).run(USER, USER, USER, 'Lint User')
  seedFolder(INBOX, '00 Inbox', 0)
  seedFolder(PAPERS, '02 Papers', 1000)
  seedNote(NOTE, INBOX, 'Pending capture', `# Pending capture\n\n${'raw capture text '.repeat(60)}`)
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('ensureLintLogsFolderId', () => {
  it('creates 98 Logs on first use and reuses it afterwards', async () => {
    const context = makeWriteContext()

    const created = await ensureLintLogsFolderId(context)

    expect(created).toBeTruthy()
    const folders = logsFolders()
    expect(folders).toHaveLength(1)
    expect(folders[0]).toMatchObject({ id: created, name: '98 Logs', parent_id: null })
    // Positioned after the existing top-level siblings (00 Inbox 0, 02 Papers 1000).
    expect(folders[0]!.position).toBe(2000)
    const change = db.db.prepare(
      `SELECT op FROM changes WHERE user_id = ? AND entity = 'folder' AND entity_id = ?`,
    ).get(USER, created) as { op: string } | undefined
    expect(change?.op).toBe('upsert')

    await expect(ensureLintLogsFolderId(context)).resolves.toBe(created)
    expect(logsFolders()).toHaveLength(1)
  })

  it('reuses an existing 98 Logs folder regardless of name casing', async () => {
    seedFolder(LOGS, '98 logs', 3000)

    const found = await ensureLintLogsFolderId(makeWriteContext())

    expect(found).toBe(LOGS)
    expect(logsFolders()).toHaveLength(1)
  })

  it('leaves 00 Inbox in place', async () => {
    await ensureLintLogsFolderId(makeWriteContext())

    const inbox = db.db.prepare(`SELECT id, name FROM folders WHERE id = ?`).get(INBOX) as { id: string; name: string }
    expect(inbox).toEqual({ id: INBOX, name: '00 Inbox' })
  })
})

describe('runWikiLint cron folder', () => {
  it('saves the daily report into an auto-created 98 Logs folder', async () => {
    const result = await runWikiLint(makeEnv(), executionCtx())

    expect(result).toEqual({ reports: 1, limited: false, pruned: 0 })
    const folders = logsFolders()
    expect(folders).toHaveLength(1)
    const reports = reportNotes()
    expect(reports).toHaveLength(1)
    expect(reports[0]!.folder_id).toBe(folders[0]!.id)
    expect(reports[0]!.content).toContain('> status: lint')
    // No report landed in 00 Inbox.
    const inInbox = db.db.prepare(
      `SELECT COUNT(*) AS n FROM notes WHERE user_id = ? AND folder_id = ? AND title LIKE 'LLM Wiki Lint Report%'`,
    ).get(USER, INBOX) as { n: number }
    expect(inInbox.n).toBe(0)

    // Second run on the same UTC day is capped and creates no duplicate.
    const second = await runWikiLint(makeEnv(), executionCtx())
    expect(second).toEqual({ reports: 0, limited: true, pruned: 0 })
    expect(reportNotes()).toHaveLength(1)
  })

  it('reuses an existing 98 Logs folder on cron', async () => {
    seedFolder(LOGS, '98 Logs', 2000)

    const result = await runWikiLint(makeEnv(), executionCtx())

    expect(result).toEqual({ reports: 1, limited: false, pruned: 0 })
    expect(logsFolders()).toHaveLength(1)
    const reports = reportNotes()
    expect(reports).toHaveLength(1)
    expect(reports[0]!.folder_id).toBe(LOGS)
  })
})

describe('POST /api/lint folder', () => {
  async function postLint(body: Record<string, unknown>): Promise<Response> {
    const app = makeApp()
    const req = new Request('http://localhost/api/lint', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    return app.fetch(req, makeEnv(), executionCtx())
  }

  it('saves into an auto-created 98 Logs folder when folder_id is omitted', async () => {
    const res = await postLint({ save: true })

    expect(res.status).toBe(200)
    const json = await res.json() as { saved: { id: string; url: string } | null }
    expect(json.saved).not.toBeNull()
    const folders = logsFolders()
    expect(folders).toHaveLength(1)
    const reports = reportNotes()
    expect(reports).toHaveLength(1)
    expect(reports[0]!.folder_id).toBe(folders[0]!.id)
    expect(reports[0]!.id).toBe(json.saved!.id)
  })

  it('honors an explicit folder_id and does not create 98 Logs', async () => {
    const res = await postLint({ save: true, folder_id: PAPERS })

    expect(res.status).toBe(200)
    const folders = logsFolders()
    expect(folders).toHaveLength(0)
    const reports = reportNotes()
    expect(reports).toHaveLength(1)
    expect(reports[0]!.folder_id).toBe(PAPERS)
  })

  it('does not touch folders when save is not requested', async () => {
    const res = await postLint({ dry_run: true })

    expect(res.status).toBe(200)
    const json = await res.json() as { saved: unknown; dryRun: boolean }
    expect(json.saved).toBeNull()
    expect(json.dryRun).toBe(true)
    expect(logsFolders()).toHaveLength(0)
    expect(reportNotes()).toHaveLength(0)
  })
})
