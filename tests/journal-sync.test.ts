import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Hono } from 'hono'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { classifyJournalEntry } from '../src/shared/journal-sync'
import { SCHEMA_STATEMENTS } from '../src/worker/db/schema'
import type { AppBindings, Env } from '../src/worker/env'
import { errorResponse } from '../src/worker/lib/errors'
import { createMcpApiKey } from '../src/worker/mcp/api-keys'
import { createMcpNote, upsertMcpNote, type McpWriteContext } from '../src/worker/mcp/writes'
import { journalSyncRoutes } from '../src/worker/routes/journal-sync'
import { runJournalSync } from '../scripts/ray-journal-sync.mjs'
import { SqliteD1 } from './helpers/sqlite-d1'

const USER_A = 'user_aaaaaaaaaaaaaaaaaaaaa'
const USER_B = 'user_bbbbbbbbbbbbbbbbbbbbb'

let db: SqliteD1
let tempDirs: string[] = []

function makeEnv(): Env {
  return { DB: db } as Env
}

function executionCtx(): ExecutionContext {
  return { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext
}

function makeTestApp(): Hono<AppBindings> {
  const app = new Hono<AppBindings>()
  app.use('*', async (c, next) => {
    c.set('database', { ftsEnabled: false })
    await next()
  })
  app.onError((err, c) => errorResponse(c, err))
  app.route('/api/journal/sync', journalSyncRoutes)
  return app
}

function makeWriteContext(userId = USER_A): McpWriteContext {
  return {
    env: makeEnv(),
    userId,
    ftsEnabled: false,
    executionCtx: executionCtx(),
  }
}

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'inkstone-journal-sync-'))
  tempDirs.push(dir)
  return dir
}

async function seedApiKey(userId: string): Promise<string> {
  const { token } = await createMcpApiKey(db as unknown as D1Database, userId, 'test-key')
  return token
}

beforeEach(() => {
  db = new SqliteD1()
  for (const statement of SCHEMA_STATEMENTS) db.exec(statement)
  for (const [id, name] of [
    [USER_A, 'Ray User'],
    [USER_B, 'Other User'],
  ]) {
    db.db.prepare(
      `INSERT INTO users (id, username, password_hash, login, name, created_at, last_seen_at)
       VALUES (?, ?, 'x', ?, ?, 0, 0)`,
    ).run(id, id, id, name)
  }
  db.db.prepare(
    `INSERT INTO mcp_preferences (user_id, write_enabled, trash_enabled, updated_at)
     VALUES (?, 1, 0, 0)`,
  ).run(USER_A)
})

afterEach(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true })
  }
  tempDirs = []
  vi.restoreAllMocks()
})

describe('classifyJournalEntry', () => {
  it('routes daily journal files to Logs with deterministic date-keyed syncKey and title', async () => {
    const plain = await classifyJournalEntry('2026-12-14.md', '# Morning Notes\n\nDid work.')
    expect(plain.folder).toBe('Logs')
    expect(plain.dateKey).toBe('2026-12-14')
    expect(plain.syncKey).toBe('logs/2026-12-14')
    expect(plain.title).toBe('2026-12-14 — Morning Notes')

    const nestedDaily = await classifyJournalEntry('logs/2026-12-14-daily.md', '# 2026-12-14\n\nSame day.')
    expect(nestedDaily.folder).toBe('Logs')
    expect(nestedDaily.syncKey).toBe('logs/2026-12-14')
    expect(nestedDaily.title).toBe('2026-12-14')
  })

  it('routes research reports to Reports via path, filename, or frontmatter', async () => {
    const byDir = await classifyJournalEntry(
      'reports/2026-12-14-d1-rows.md',
      '# D1 Row Optimization\n\nFindings.',
    )
    expect(byDir.folder).toBe('Reports')
    expect(byDir.syncKey).toBe('reports/2026-12-14-d1-rows')
    expect(byDir.title).toBe('2026-12-14 — D1 Row Optimization')

    const byName = await classifyJournalEntry(
      '2026-12-14-market-research.md',
      'Body without heading',
    )
    expect(byName.folder).toBe('Reports')
    expect(byName.syncKey).toBe('reports/2026-12-14-market-research')
    expect(byName.title).toBe('2026-12-14 — market research')

    const byFrontMatter = await classifyJournalEntry(
      '2026-12-14-notes.md',
      '---\nfolder: Reports\ntitle: Custom Report\n---\n\nDetails.',
    )
    expect(byFrontMatter.folder).toBe('Reports')
    expect(byFrontMatter.title).toBe('2026-12-14 — Custom Report')
  })
})

describe('upsertMcpNote', () => {
  it('creates target folder and note idempotently and skips unchanged updates', async () => {
    const ctx = makeWriteContext(USER_A)

    const first = await upsertMcpNote(ctx, {
      operationId: 'op-journal-1',
      syncKey: 'logs/2026-12-14',
      folderPath: 'Logs',
      title: '2026-12-14',
      content: '# 2026-12-14\n\nInitial entry.',
    })
    expect(first.action).toBe('created')
    expect(first.folderId).toBeTruthy()
    expect(first.note.rev).toBe(1)

    const second = await upsertMcpNote(ctx, {
      operationId: 'op-journal-2',
      syncKey: 'logs/2026-12-14',
      folderPath: 'Logs',
      title: '2026-12-14',
      content: '# 2026-12-14\n\nInitial entry.',
    })
    expect(second.action).toBe('unchanged')
    expect(second.note.id).toBe(first.note.id)
    expect(second.note.rev).toBe(1)

    const third = await upsertMcpNote(ctx, {
      operationId: 'op-journal-3',
      syncKey: 'logs/2026-12-14',
      folderPath: 'Logs',
      title: '2026-12-14',
      content: '# 2026-12-14\n\nUpdated entry.',
    })
    expect(third.action).toBe('updated')
    expect(third.note.id).toBe(first.note.id)
    expect(third.note.rev).toBe(2)

    const noteCount = db.db
      .prepare(`SELECT COUNT(*) AS count FROM notes WHERE user_id = ?`)
      .get(USER_A) as { count: number }
    const folderCount = db.db
      .prepare(`SELECT COUNT(*) AS count FROM folders WHERE user_id = ? AND name = 'Logs'`)
      .get(USER_A) as { count: number }
    expect(noteCount.count).toBe(1)
    expect(folderCount.count).toBe(1)
  })

  it('prevents duplicates when a matching note already exists by folder and title', async () => {
    const ctx = makeWriteContext(USER_A)
    const folder = await upsertMcpNote(ctx, {
      operationId: 'op-seed-folder',
      syncKey: 'logs/2026-12-10',
      folderPath: 'Logs',
      title: '2026-12-10',
      content: 'Seed',
    })
    const manual = await createMcpNote(ctx, {
      operationId: 'op-manual-note',
      folderId: folder.folderId,
      title: '2026-12-14',
      content: 'Manual draft',
    })

    const upserted = await upsertMcpNote(ctx, {
      operationId: 'op-upsert-match-title',
      syncKey: 'logs/2026-12-14',
      folderPath: 'Logs',
      title: '2026-12-14',
      content: 'Synced draft',
    })
    expect(upserted.action).toBe('updated')
    expect(upserted.note.id).toBe(manual.id)
    expect(upserted.note.rev).toBe(2)
  })

  it('isolates deterministic note IDs across different users', async () => {
    const resA = await upsertMcpNote(makeWriteContext(USER_A), {
      operationId: 'op-user-a-1',
      syncKey: 'logs/2026-12-14',
      folderPath: 'Logs',
      title: '2026-12-14',
      content: 'User A journal',
    })
    const resB = await upsertMcpNote(makeWriteContext(USER_B), {
      operationId: 'op-user-b-1',
      syncKey: 'logs/2026-12-14',
      folderPath: 'Logs',
      title: '2026-12-14',
      content: 'User B journal',
    })

    expect(resA.note.id).not.toBe(resB.note.id)
    expect(resA.action).toBe('created')
    expect(resB.action).toBe('created')
  })
})

describe('runJournalSync CLI helper + /api/journal/sync', () => {
  it('supports --dry-run without mutating D1 or writing state, then syncs and skips unchanged files', async () => {
    const journalDir = makeTempDir()
    mkdirSync(path.join(journalDir, 'reports'), { recursive: true })
    writeFileSync(path.join(journalDir, '2026-12-14.md'), '# Daily Log\n\nCompleted CKCZ-84.', 'utf8')
    writeFileSync(
      path.join(journalDir, 'reports', '2026-12-14-architecture.md'),
      '# Architecture Study\n\nDetails.',
      'utf8',
    )

    const token = await seedApiKey(USER_A)
    const app = makeTestApp()
    const env = makeEnv()
    const ctx = executionCtx()
    let fetchCalls = 0
    const fetchImpl: typeof fetch = async (input, init) => {
      fetchCalls++
      const url = typeof input === 'string' ? input : input.toString()
      const pathname = new URL(url).pathname
      const req = new Request(`http://localhost${pathname}`, init)
      return app.fetch(req, env, ctx)
    }

    const dry = await runJournalSync({
      dir: journalDir,
      base: 'http://localhost:7712',
      token,
      dryRun: true,
      fetchImpl,
    })
    expect(dry.dryRun).toBe(true)
    expect(dry.created).toBe(2)
    expect(dry.updated).toBe(0)
    expect(existsSync(path.join(journalDir, '.inkstone-sync-state.json'))).toBe(false)
    const notesAfterDry = db.db.prepare(`SELECT COUNT(*) AS count FROM notes`).get() as { count: number }
    const foldersAfterDry = db.db.prepare(`SELECT COUNT(*) AS count FROM folders`).get() as { count: number }
    expect(notesAfterDry.count).toBe(0)
    expect(foldersAfterDry.count).toBe(0)

    const firstSync = await runJournalSync({
      dir: journalDir,
      base: 'http://localhost:7712',
      token,
      dryRun: false,
      fetchImpl,
    })
    expect(firstSync.created).toBe(2)
    expect(firstSync.updated).toBe(0)
    expect(firstSync.skipped).toBe(0)
    expect(existsSync(path.join(journalDir, '.inkstone-sync-state.json'))).toBe(true)

    const folders = db.db
      .prepare(`SELECT id, name FROM folders WHERE user_id = ? AND deleted_at IS NULL`)
      .all(USER_A) as Array<{ id: string; name: string }>
    expect(folders.map((f) => f.name).sort()).toEqual(['Logs', 'Reports'])
    const folderByName = new Map(folders.map((f) => [f.name, f.id]))

    const notes = db.db
      .prepare(`SELECT title, folder_id, rev FROM notes WHERE user_id = ? AND deleted_at IS NULL`)
      .all(USER_A) as Array<{ title: string; folder_id: string; rev: number }>
    expect(notes).toHaveLength(2)
    expect(notes.find((n) => n.folder_id === folderByName.get('Logs'))?.title).toBe('2026-12-14 — Daily Log')
    expect(notes.find((n) => n.folder_id === folderByName.get('Reports'))?.title).toBe(
      '2026-12-14 — Architecture Study',
    )

    const callsBeforeSkip = fetchCalls
    const secondSync = await runJournalSync({
      dir: journalDir,
      base: 'http://localhost:7712',
      token,
      dryRun: false,
      fetchImpl,
    })
    expect(secondSync.skipped).toBe(2)
    expect(secondSync.created).toBe(0)
    expect(secondSync.updated).toBe(0)
    expect(fetchCalls).toBe(callsBeforeSkip)

    writeFileSync(path.join(journalDir, '2026-12-14.md'), '# Daily Log\n\nUpdated body.', 'utf8')
    const thirdSync = await runJournalSync({
      dir: journalDir,
      base: 'http://localhost:7712',
      token,
      dryRun: false,
      fetchImpl,
    })
    expect(thirdSync.updated).toBe(1)
    expect(thirdSync.skipped).toBe(1)
    const state = JSON.parse(readFileSync(path.join(journalDir, '.inkstone-sync-state.json'), 'utf8'))
    expect(Object.keys(state).sort()).toEqual(['2026-12-14.md', 'reports/2026-12-14-architecture.md'])
  })

  it('supports offline --dry-run without a token and MCP transport mode', async () => {
    const journalDir = makeTempDir()
    writeFileSync(path.join(journalDir, '2026-12-15.md'), '# Offline Test', 'utf8')

    const offlineDry = await runJournalSync({
      dir: journalDir,
      dryRun: true,
    })
    expect(offlineDry.pending).toBe(1)
    expect(offlineDry.results[0]).toMatchObject({
      relative_path: '2026-12-15.md',
      folder_path: 'Logs',
      sync_key: 'logs/2026-12-15',
      action: 'pending',
      dry_run: true,
    })

    const mcpFetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const payload = JSON.parse(String(init?.body))
      expect(payload.method).toBe('tools/call')
      expect(payload.params.name).toBe('upsert_note')
      expect(payload.params.arguments.folder_path).toBe('Logs')
      return new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          result: {
            structuredContent: {
              id: 'note0000000000000000000001',
              title: payload.params.arguments.title,
              action: 'created',
              rev: 1,
            },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )
    })

    const mcpSync = await runJournalSync({
      dir: journalDir,
      token: 'ink_test_token',
      transport: 'mcp',
      fetchImpl: mcpFetch as unknown as typeof fetch,
    })
    expect(mcpFetch).toHaveBeenCalledTimes(1)
    expect(mcpSync.created).toBe(1)
  })

  it('rejects MCP isError and missing structuredContent.id without poisoning sync state, while persisting prior entries', async () => {
    const journalDir = makeTempDir()
    const statePath = path.join(journalDir, '.inkstone-sync-state.json')
    writeFileSync(path.join(journalDir, '2026-12-16.md'), '# Day One\n\nFirst.', 'utf8')

    const isErrorFetch = vi.fn(async () => new Response(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        result: {
          isError: true,
          content: [{ type: 'text', text: JSON.stringify({ error: { message: 'MCP writes are disabled in Inkstone settings' } }) }],
        },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    ))

    await expect(
      runJournalSync({
        dir: journalDir,
        token: 'ink_test_token',
        transport: 'mcp',
        fetchImpl: isErrorFetch as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/MCP upsert failed for 2026-12-16\.md: MCP writes are disabled/)
    expect(existsSync(statePath)).toBe(false)

    const missingIdFetch = vi.fn(async () => new Response(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        result: {
          structuredContent: {
            action: 'updated',
          },
        },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    ))

    await expect(
      runJournalSync({
        dir: journalDir,
        token: 'ink_test_token',
        transport: 'mcp',
        fetchImpl: missingIdFetch as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/missing structuredContent\.id/)
    expect(existsSync(statePath)).toBe(false)

    writeFileSync(path.join(journalDir, '2026-12-17.md'), '# Day Two\n\nSecond.', 'utf8')
    writeFileSync(path.join(journalDir, '2026-12-18.md'), '# Day Three\n\nThird.', 'utf8')

    let callIndex = 0
    const partialFailFetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      callIndex++
      const payload = JSON.parse(String(init?.body))
      if (callIndex === 1) {
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            result: {
              structuredContent: {
                id: 'note0000000000000000000016',
                title: payload.params.arguments.title,
                action: 'created',
                rev: 1,
              },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      return new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          result: {
            isError: true,
            content: [{ type: 'text', text: 'D1 temporary failure' }],
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )
    })

    await expect(
      runJournalSync({
        dir: journalDir,
        token: 'ink_test_token',
        transport: 'mcp',
        fetchImpl: partialFailFetch as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/MCP upsert failed for 2026-12-17\.md: D1 temporary failure/)

    expect(partialFailFetch).toHaveBeenCalledTimes(2)
    expect(existsSync(statePath)).toBe(true)
    const partialState = JSON.parse(readFileSync(statePath, 'utf8'))
    expect(Object.keys(partialState)).toEqual(['2026-12-16.md'])
    expect(partialState['2026-12-16.md'].noteId).toBe('note0000000000000000000016')

    const retryFetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const payload = JSON.parse(String(init?.body))
      const syncKey = String(payload.params.arguments.sync_key)
      return new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          result: {
            structuredContent: {
              data: {
                note: {
                  id: syncKey.endsWith('17') ? 'note0000000000000000000017' : 'note0000000000000000000018',
                  title: payload.params.arguments.title,
                  rev: 1,
                },
                action: 'created',
              },
            },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )
    })

    const retrySync = await runJournalSync({
      dir: journalDir,
      token: 'ink_test_token',
      transport: 'mcp',
      fetchImpl: retryFetch as unknown as typeof fetch,
    })
    expect(retryFetch).toHaveBeenCalledTimes(2)
    expect(retrySync.skipped).toBe(1)
    expect(retrySync.created).toBe(2)
    const finalState = JSON.parse(readFileSync(statePath, 'utf8'))
    expect(Object.keys(finalState).sort()).toEqual(['2026-12-16.md', '2026-12-17.md', '2026-12-18.md'])
  })
})
