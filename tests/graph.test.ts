import { Hono } from 'hono'
import { beforeEach, describe, expect, it } from 'vitest'
import type { GraphResponse } from '../src/shared/types'
import type { AppBindings } from '../src/worker/env'
import { SCHEMA_STATEMENTS } from '../src/worker/db/schema'
import { errorResponse } from '../src/worker/lib/errors'
import { foldersRoutes } from '../src/worker/routes/folders'
import { notesRoutes } from '../src/worker/routes/notes'
import { GRAPH_CHUNK_SIZE, GRAPH_DEFAULT_LIMIT, GRAPH_MAX_LIMIT, searchRoutes } from '../src/worker/routes/search'
import { SqliteD1, type SqliteStatement } from './helpers/sqlite-d1'

const OWNER = 'owner-user'
const GRANTEE = 'grantee-user'
const OTHER = 'other-user'
const SHARED_FOLDER = '01arz3ndektsv4rrffq69g5fav'
const PRIVATE_FOLDER = '01arz3ndektsv4rrffq69g5faw'

let db: SqliteD1

function makeApp(userId: string, database: D1Database = db as unknown as D1Database): Hono<AppBindings> {
  const app = new Hono<AppBindings>()
  app.use('*', async (c, next) => {
    c.set('userId', userId)
    c.set('database', { ftsEnabled: true })
    c.env = { ...(c.env ?? {}), DB: database }
    await next()
  })
  app.onError((err, c) => errorResponse(c, err))
  app.route('/api/folders', foldersRoutes)
  app.route('/api/notes', notesRoutes)
  app.route('/api', searchRoutes)
  return app
}

async function call<T = unknown>(
  userId: string,
  method: string,
  path: string,
  body?: unknown,
  database?: D1Database,
): Promise<{ status: number; json: T }> {
  const app = makeApp(userId, database)
  const res = await app.request(
    path,
    {
      method,
      headers: { 'Content-Type': 'application/json', 'X-Inkstone-Client': '1' },
      body: body === undefined ? undefined : JSON.stringify(body),
    },
    undefined,
    { waitUntil() {}, passThroughOnException() {} },
  )
  const text = await res.text()
  return { status: res.status, json: (text ? JSON.parse(text) : null) as T }
}

function seedUser(id: string, name: string): void {
  db.db.prepare(
    `INSERT INTO users (id, username, password_hash, login, name, created_at, last_seen_at)
     VALUES (?, ?, 'x', ?, ?, 0, 0)`,
  ).run(id, id, id, name)
}

function seedFolder(id: string, userId: string, name: string, color = 'indigo'): void {
  db.db.prepare(
    `INSERT INTO folders (id, user_id, parent_id, name, color, position, created_at, updated_at)
     VALUES (?, ?, NULL, ?, ?, 0, 0, 0)`,
  ).run(id, userId, name, color)
}

async function createNote(userId: string, title: string, content: string, folderId?: string): Promise<string> {
  const res = await call<{ id: string }>(userId, 'POST', '/api/notes', {
    title,
    content,
    folderId: folderId ?? null,
  })
  expect(res.status).toBe(201)
  return res.json.id
}

beforeEach(() => {
  db = new SqliteD1()
  for (const statement of SCHEMA_STATEMENTS) db.exec(statement)
  seedUser(OWNER, 'Owner')
  seedUser(GRANTEE, 'Grantee')
  seedUser(OTHER, 'Other')
  seedFolder(SHARED_FOLDER, OWNER, 'Shared Wiki', 'celadon')
  seedFolder(PRIVATE_FOLDER, OWNER, 'Private Vault', 'cinnabar')
})

describe('GET /api/graph (CKCZ-85)', () => {
  it('extracts bidirectional wikilink edges, degrees, and unresolved targets while excluding deleted/archived notes', async () => {
    const a = await createNote(OWNER, 'Alpha', 'Links to [[Beta]], [[Beta|alias]], [[Alpha]], and [[Missing Page]] #topic')
    const b = await createNote(OWNER, 'Beta', 'Back to [[Alpha]] and [[Archived Note]]')
    const orphan = await createNote(OWNER, 'Gamma', 'No links here')
    const trashed = await createNote(OWNER, 'Trashed Note', 'Links to [[Alpha]]')
    const archived = await createNote(OWNER, 'Archived Note', 'Links to [[Beta]]')

    const delRes = await call(OWNER, 'DELETE', `/api/notes/${trashed}`)
    expect(delRes.status).toBe(200)
    const archRes = await call(OWNER, 'PATCH', `/api/notes/${archived}`, { isArchived: true, rev: 1 })
    expect(archRes.status).toBe(200)

    const res = await call<GraphResponse>(OWNER, 'GET', '/api/graph?includeUnresolved=1&includeOrphans=1')
    expect(res.status).toBe(200)
    const ids = res.json.nodes.map((n) => n.id)
    expect(ids).toContain(a)
    expect(ids).toContain(b)
    expect(ids).toContain(orphan)
    expect(ids).not.toContain(trashed)
    expect(ids).not.toContain(archived)

    const alphaNode = res.json.nodes.find((n) => n.id === a)!
    const betaNode = res.json.nodes.find((n) => n.id === b)!
    expect(alphaNode.inDegree).toBe(1)
    expect(alphaNode.outDegree).toBe(2)
    expect(alphaNode.degree).toBe(3)
    expect(alphaNode.tags.map((t) => t.name)).toContain('topic')
    expect(betaNode.inDegree).toBe(1)
    expect(betaNode.outDegree).toBe(1)
    expect(betaNode.degree).toBe(2)

    const unresolvedNode = res.json.nodes.find((n) => n.kind === 'unresolved')
    expect(unresolvedNode).toMatchObject({ title: 'Missing Page', inDegree: 1, outDegree: 0, degree: 1 })

    const noOrphans = await call<GraphResponse>(OWNER, 'GET', '/api/graph?includeOrphans=0&includeUnresolved=0')
    expect(noOrphans.status).toBe(200)
    expect(noOrphans.json.nodes.map((n) => n.id)).not.toContain(orphan)
    expect(noOrphans.json.nodes.some((n) => n.kind === 'unresolved')).toBe(false)
  })

  it('scopes visibility to user_id and shared-folder grants without leaking private notes', async () => {
    const sharedA = await createNote(OWNER, 'Shared A', 'See [[Shared B]] and [[Private Secret]] #sharedtag', SHARED_FOLDER)
    const sharedB = await createNote(OWNER, 'Shared B', 'Back to [[Shared A]]', SHARED_FOLDER)
    const priv = await createNote(OWNER, 'Private Secret', 'Points to [[Shared A]]', PRIVATE_FOLDER)

    const grantRes = await call(OWNER, 'POST', `/api/folders/${SHARED_FOLDER}/shares`, {
      granteeId: GRANTEE,
      role: 'read',
    })
    expect(grantRes.status).toBe(201)

    const granteeGraph = await call<GraphResponse>(GRANTEE, 'GET', '/api/graph?includeUnresolved=0')
    expect(granteeGraph.status).toBe(200)
    const granteeIds = granteeGraph.json.nodes.map((n) => n.id)
    expect(granteeIds).toEqual(expect.arrayContaining([sharedA, sharedB]))
    expect(granteeIds).not.toContain(priv)
    expect(granteeGraph.json.edges).toEqual([
      { source: sharedA, target: sharedB },
      { source: sharedB, target: sharedA },
    ])
    const sharedANode = granteeGraph.json.nodes.find((n) => n.id === sharedA)!
    expect(sharedANode.tags.map((t) => t.name)).toContain('sharedtag')
    expect(sharedANode.folderName).toBe('Shared Wiki')

    const localShared = await call<GraphResponse>(
      GRANTEE,
      'GET',
      `/api/graph?mode=local&center=${sharedA}&depth=2&includeUnresolved=0`,
    )
    expect(localShared.status).toBe(200)
    expect(localShared.json.nodes.map((n) => n.id)).toEqual(expect.arrayContaining([sharedA, sharedB]))
    expect(localShared.json.nodes.map((n) => n.id)).not.toContain(priv)

    const probePrivate = await call<GraphResponse>(
      GRANTEE,
      'GET',
      `/api/graph?mode=local&center=${priv}&depth=2&includeUnresolved=0`,
    )
    expect(probePrivate.status).toBe(200)
    expect(probePrivate.json.nodes).toHaveLength(0)

    const otherGraph = await call<GraphResponse>(OTHER, 'GET', '/api/graph')
    expect(otherGraph.status).toBe(200)
    expect(otherGraph.json.nodes).toHaveLength(0)
  })

  it('supports search, folder, and tag filters', async () => {
    const n1 = await createNote(OWNER, 'Design Doc', 'About [[Spec]] #arch', SHARED_FOLDER)
    const n2 = await createNote(OWNER, 'Spec', 'From [[Design Doc]] #spec', PRIVATE_FOLDER)

    const byQuery = await call<GraphResponse>(OWNER, 'GET', '/api/graph?q=design')
    expect(byQuery.json.nodes.map((n) => n.id)).toEqual([n1])

    const byFolder = await call<GraphResponse>(OWNER, 'GET', `/api/graph?folderId=${PRIVATE_FOLDER}`)
    expect(byFolder.json.nodes.map((n) => n.id)).toEqual([n2])

    const byTag = await call<GraphResponse>(OWNER, 'GET', '/api/graph?tag=arch')
    expect(byTag.json.nodes.map((n) => n.id)).toEqual([n1])
  })

  it('handles 750+ notes within D1 bind-parameter limits and skips redundant COUNT(*)', async () => {
    expect(GRAPH_CHUNK_SIZE).toBeLessThanOrEqual(80)
    expect(GRAPH_DEFAULT_LIMIT).toBeGreaterThanOrEqual(750)
    expect(GRAPH_MAX_LIMIT).toBeGreaterThanOrEqual(800)

    const noteCount = 750
    const insertNote = db.db.prepare(
      `INSERT INTO notes (id, user_id, folder_id, title, title_key, content, excerpt, rev, content_hash, created_at, updated_at)
       VALUES (?, ?, NULL, ?, ?, '', '', 1, 'h', ?, ?)`,
    )
    const insertLink = db.db.prepare(
      `INSERT INTO links (source_note_id, target_key, target_title, target_note_id, user_id)
       VALUES (?, ?, ?, ?, ?)`,
    )
    db.db.exec('BEGIN')
    for (let i = 0; i < noteCount; i++) {
      const id = `note${String(i).padStart(22, '0')}`
      const nextId = `note${String((i + 1) % noteCount).padStart(22, '0')}`
      const title = `Note ${i}`
      const nextTitle = `Note ${(i + 1) % noteCount}`
      insertNote.run(id, OWNER, title, title.toLowerCase(), i, i)
      insertLink.run(id, nextTitle.toLowerCase(), nextTitle, nextId, OWNER)
    }
    db.db.exec('COMMIT')

    const recorded: Array<{ sql: string; bindCount: number }> = []
    const instrumentedDb = {
      prepare(sql: string) {
        const stmt = db.prepare(sql)
        const wrap = (current: SqliteStatement): unknown => ({
          bind(...values: unknown[]) {
            recorded.push({ sql, bindCount: values.length })
            return wrap(current.bind(...values))
          },
          all: () => current.all(),
          first: () => current.first(),
          run: () => current.run(),
        })
        return wrap(stmt)
      },
    } as unknown as D1Database

    const res = await call<GraphResponse>(OWNER, 'GET', '/api/graph?limit=800&includeUnresolved=0', undefined, instrumentedDb)
    expect(res.status).toBe(200)
    expect(res.json.nodes).toHaveLength(noteCount)
    expect(res.json.edges).toHaveLength(noteCount)
    expect(res.json.meta.truncated).toBe(false)

    for (const q of recorded) {
      expect(q.bindCount).toBeLessThanOrEqual(90)
      expect(q.sql).not.toMatch(/SELECT COUNT\(\*\)/i)
    }
  })
})
