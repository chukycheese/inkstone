import { Hono } from 'hono'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { SCHEMA_STATEMENTS } from '../src/worker/db/schema'
import type { AppBindings, Env } from '../src/worker/env'
import { errorResponse } from '../src/worker/lib/errors'
import {
  AI_EMBEDDING_MODEL,
  clearSemanticCandidateCache,
  encodeVector,
  findRelatedNotes,
  suggestSemanticTags,
} from '../src/worker/mcp/ai-search'
import { extractContentKeywords, normalizeTagCandidate } from '../src/worker/mcp/semantic-tags'
import { notesRoutes } from '../src/worker/routes/notes'
import { SqliteD1 } from './helpers/sqlite-d1'

const DIMS = 1024
const USER = 'user-1'

interface Call {
  sql: string
  binds: unknown[]
}

interface Route {
  match: RegExp
  binds?: (binds: unknown[]) => boolean
  rows?: unknown[]
}

class FakeDb {
  readonly calls: Call[] = []

  constructor(private readonly routes: Route[]) {}

  prepare(sql: string): unknown {
    const call: Call = { sql, binds: [] }
    this.calls.push(call)
    const self = this
    const statement = {
      bind(...binds: unknown[]) {
        call.binds = binds
        return statement
      },
      async all() {
        return { results: self.answer(call), success: true, meta: {} }
      },
      async first() {
        const rows = self.answer(call)
        return rows[0] ?? null
      },
      async run() {
        return { results: [], success: true, meta: { changes: 1 } }
      },
    }
    return statement
  }

  private answer(call: Call): unknown[] {
    for (const route of this.routes) {
      if (route.match.test(call.sql) && (!route.binds || route.binds(call.binds))) {
        return route.rows ?? []
      }
    }
    return []
  }

  queriesFor(match: RegExp): Call[] {
    return this.calls.filter((call) => match.test(call.sql))
  }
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

const ENABLED: Route = {
  match: /FROM app_meta WHERE key/,
  binds: (binds) => String(binds[0] ?? '').startsWith('ai-search-enabled:'),
  rows: [{ value: '1' }],
}
const DISABLED: Route = {
  match: /FROM app_meta WHERE key/,
  binds: (binds) => String(binds[0] ?? '').startsWith('ai-search-enabled:'),
  rows: [{ value: '0' }],
}
const VERSION = (version: number) => ({ match: /MAX\(indexed_at\) AS version/, rows: [{ version }] })

beforeEach(() => {
  clearSemanticCandidateCache()
})

describe('findRelatedNotes', () => {
  it('returns top 3 semantic related notes and excludes the source note', async () => {
    const db = new FakeDb([
      ENABLED,
      VERSION(40),
      { match: /SELECT e\.vector FROM ai_note_embeddings e/, rows: [{ vector: vector(0, 1) }] },
      {
        match: /FROM ai_note_embeddings e/,
        rows: [
          { note_id: 'src', vector: vector(0, 1), indexed_at: 40 },
          { note_id: 'r1', vector: vector(0, 0.95), indexed_at: 30 },
          { note_id: 'r2', vector: vector(0, 0.8), indexed_at: 20 },
          { note_id: 'r3', vector: vector(0, 0.6), indexed_at: 10 },
          { note_id: 'r4', vector: vector(5, 0.9), indexed_at: 5 },
        ],
      },
      {
        match: /FROM notes n/,
        rows: [
          { id: 'r1', title: 'First Related', excerpt: 'alpha', rev: 1, updated_at: 300 },
          { id: 'r2', title: 'Second Related', excerpt: 'beta', rev: 1, updated_at: 200 },
          { id: 'r3', title: 'Third Related', excerpt: 'gamma', rev: 1, updated_at: 100 },
          { id: 'r4', title: 'Fourth Related', excerpt: 'delta', rev: 1, updated_at: 50 },
        ],
      },
    ])

    const ai = fakeAi(0)
    const res = await findRelatedNotes(
      { AI: ai } as never,
      db as unknown as D1Database,
      USER,
      { id: 'src', title: 'Source', content: 'Source body', tags: [] },
    )

    expect(res.mode).toBe('semantic')
    expect(res.related).toHaveLength(3)
    expect(res.related.map((n) => n.id)).toEqual(['r1', 'r2', 'r3'])
    expect(ai.run).not.toHaveBeenCalled()

    const hydrateSql = db.queriesFor(/FROM notes n/)[0]!.sql
    expect(hydrateSql).toContain('n.deleted_at IS NULL')
    expect(hydrateSql).toContain('folder_shares')
  })

  it('embeds source note when not yet indexed', async () => {
    const db = new FakeDb([
      ENABLED,
      VERSION(10),
      { match: /SELECT e\.vector FROM ai_note_embeddings e/, rows: [] },
      {
        match: /FROM ai_note_embeddings e/,
        rows: [{ note_id: 'r1', vector: vector(0, 1), indexed_at: 10 }],
      },
      {
        match: /FROM notes n/,
        rows: [{ id: 'r1', title: 'Match', excerpt: 'text', rev: 1, updated_at: 100 }],
      },
    ])

    const ai = fakeAi(0)
    const res = await findRelatedNotes(
      { AI: ai } as never,
      db as unknown as D1Database,
      USER,
      { id: 'src', title: 'Cloudflare Workers', content: 'Vectorize embeddings', tags: [] },
    )

    expect(ai.run).toHaveBeenCalledTimes(1)
    expect(res.mode).toBe('semantic')
    expect(res.related.map((n) => n.id)).toEqual(['r1'])

    const cachedRes = await findRelatedNotes(
      { AI: ai } as never,
      db as unknown as D1Database,
      USER,
      { id: 'src', title: 'Cloudflare Workers', content: 'Vectorize embeddings', tags: [] },
    )
    expect(ai.run).toHaveBeenCalledTimes(1)
    expect(cachedRes.mode).toBe('semantic')
    expect(cachedRes.related.map((n) => n.id)).toEqual(['r1'])
  })

  it('skips ad-hoc Workers AI embedding and falls back cleanly when AI budget is exhausted', async () => {
    const db = new FakeDb([
      ENABLED,
      {
        match: /FROM app_meta WHERE key/,
        binds: (binds) => String(binds[0] ?? '').startsWith('ai_budget:'),
        rows: [{ value: '30' }],
      },
      {
        match: /FROM app_meta WHERE key/,
        binds: (binds) => binds[0] === 'setting:ai_budget_daily_calls',
        rows: [{ value: '30' }],
      },
      { match: /SELECT e\.vector FROM ai_note_embeddings e/, rows: [] },
      {
        match: /notes_fts MATCH/,
        rows: [{ id: 'fb1', title: 'Fallback Workers', excerpt: 'cloudflare workers', updated_at: 200, shared_tags: 0 }],
      },
    ])

    const ai = fakeAi(0)
    const res = await findRelatedNotes(
      { AI: ai } as never,
      db as unknown as D1Database,
      USER,
      { id: 'unindexed-src', title: 'Cloudflare Workers', content: 'Budget exhausted test', tags: ['workers'] },
    )

    expect(ai.run).not.toHaveBeenCalled()
    expect(res.mode).toBe('fallback')
    expect(res.related.map((n) => n.id)).toEqual(['fb1'])
  })

  it('falls back to tag/keyword matching when Workers AI binding is unavailable', async () => {
    const db = new FakeDb([
      {
        match: /WITH matched_tags/,
        rows: [
          { id: 'k1', title: 'Workers AI Guide', excerpt: 'semantic search', updated_at: 500, shared_tags: 1 },
        ],
      },
      {
        match: /notes_fts MATCH/,
        rows: [
          { id: 'k1', title: 'Workers AI Guide', excerpt: 'semantic search', updated_at: 500, shared_tags: 0 },
          { id: 'k2', title: 'Other', excerpt: 'workers', updated_at: 400, shared_tags: 0 },
        ],
      },
    ])

    const res = await findRelatedNotes(
      {} as never,
      db as unknown as D1Database,
      USER,
      { id: 'src', title: 'Workers Search', content: 'Using semantic search', tags: ['ai'] },
    )

    expect(res.mode).toBe('fallback')
    expect(res.related.map((n) => n.id)).toEqual(['k1', 'k2'])
    const tagQuery = db.queriesFor(/WITH matched_tags/)[0]!
    expect(tagQuery.sql).toContain('n.deleted_at IS NULL')
    expect(tagQuery.sql).toContain('n.id != ?3')
    expect(tagQuery.sql).toContain('folder_shares')
    expect(tagQuery.binds[0]).toBe(USER)
    expect(tagQuery.binds[2]).toBe('src')
    const keywordQuery = db.queriesFor(/notes_fts MATCH/)[0]!
    expect(keywordQuery.sql).toContain('n.deleted_at IS NULL')
    expect(keywordQuery.sql).toContain('n.id != ?3')
    expect(keywordQuery.sql).toContain('folder_shares')
    expect(keywordQuery.binds[2]).toBe('src')
    expect(keywordQuery.binds[3]).toBe(USER)
  })

  it('falls back gracefully when Workers AI throws', async () => {
    const db = new FakeDb([
      ENABLED,
      { match: /SELECT e\.vector FROM ai_note_embeddings e/, rows: [] },
      {
        match: /notes_fts MATCH/,
        rows: [{ id: 'f1', title: 'Fallback Note', excerpt: 'typescript', updated_at: 100, shared_tags: 0 }],
      },
    ])

    const ai = { run: vi.fn().mockRejectedValue(new Error('AI outage')) }
    const res = await findRelatedNotes(
      { AI: ai } as never,
      db as unknown as D1Database,
      USER,
      { id: 'src', title: 'TypeScript', content: 'TypeScript tips', tags: [] },
    )

    expect(res.mode).toBe('fallback')
    expect(res.related.map((n) => n.id)).toEqual(['f1'])
  })
})

describe('suggestSemanticTags', () => {
  it('suggests tags from semantically similar notes while excluding existing tags', async () => {
    const db = new FakeDb([
      { match: /SELECT name FROM tags WHERE user_id/, rows: [{ name: 'Cloudflare' }, { name: 'Vectorize' }] },
      ENABLED,
      VERSION(20),
      {
        match: /FROM ai_note_embeddings e/,
        rows: [
          { note_id: 'n1', vector: vector(0, 1), indexed_at: 20 },
          { note_id: 'n2', vector: vector(0, 0.9), indexed_at: 10 },
        ],
      },
      {
        match: /FROM note_tags nt/,
        rows: [
          { note_id: 'n1', name: 'Cloudflare' },
          { note_id: 'n1', name: 'already-tagged' },
          { note_id: 'n2', name: 'Vectorize' },
        ],
      },
    ])

    const res = await suggestSemanticTags(
      { AI: fakeAi(0) } as never,
      db as unknown as D1Database,
      USER,
      {
        noteId: 'src',
        title: 'Semantic Indexing',
        content: 'Building search #already-tagged',
        existingTags: ['existing-prop'],
        limit: 5,
      },
    )

    expect(res.mode).toBe('semantic')
    const names = res.tags.map((t) => t.name)
    expect(names).toContain('Cloudflare')
    expect(names).toContain('Vectorize')
    expect(names).not.toContain('already-tagged')
    expect(names).not.toContain('existing-prop')
    expect(res.tags.find((t) => t.name === 'Cloudflare')?.source).toBe('semantic')
    expect(res.tags.find((t) => t.name === 'Cloudflare')?.existing).toBe(true)
  })

  it('falls back to lexical keyword extraction when Workers AI is unavailable', async () => {
    const db = new FakeDb([
      DISABLED,
      { match: /SELECT name FROM tags WHERE user_id/, rows: [{ name: 'Architecture' }] },
    ])

    const res = await suggestSemanticTags(
      {} as never,
      db as unknown as D1Database,
      USER,
      {
        title: 'System Architecture',
        content: 'Designing resilient distributed database pipelines and caching.',
        limit: 4,
      },
    )

    expect(res.mode).toBe('fallback')
    expect(res.tags.length).toBeGreaterThan(0)
    expect(res.tags.length).toBeLessThanOrEqual(4)
    expect(res.tags.some((t) => t.name === 'Architecture' && t.existing)).toBe(true)
    expect(res.tags.every((t) => t.source === 'lexical')).toBe(true)
  })
})

describe('semantic-tags keyword helpers', () => {
  it('normalizes tag candidates and rejects invalid values', () => {
    expect(normalizeTagCandidate('  #Cloudflare Workers  ')).toBe('Cloudflare-Workers')
    expect(normalizeTagCandidate('12345')).toBeNull()
    expect(normalizeTagCandidate('a')).toBeNull()
  })

  it('extracts ranked keywords excluding stopwords and existing tags', () => {
    const keywords = extractContentKeywords(
      'Vectorize Search',
      'The search engine uses embeddings and vectorize for fast retrieval.',
      new Set(['search']),
      5,
    )
    expect(keywords.map((k) => k.name)).not.toContain('search')
    expect(keywords.map((k) => k.name)).not.toContain('the')
    expect(keywords[0]?.name).toBe('vectorize')
  })
})

describe('notes related & suggest-tags routes', () => {
  let sqlite: SqliteD1

  function makeApp(env: Env, userId = USER): Hono<AppBindings> {
    const app = new Hono<AppBindings>()
    app.use('*', async (c, next) => {
      c.set('userId', userId)
      c.set('database', { ftsEnabled: true })
      c.env = env
      await next()
    })
    app.onError((err, c) => errorResponse(c, err))
    app.route('/api/notes', notesRoutes)
    return app
  }

  function seedNote(
    id: string,
    userId: string,
    title: string,
    content: string,
    opts: { folderId?: string | null; deletedAt?: number | null; updatedAt?: number } = {},
  ) {
    sqlite.db.prepare(
      `INSERT INTO notes (id, user_id, folder_id, title, title_key, content, excerpt, rev, created_at, updated_at, deleted_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, 100, ?, ?)`,
    ).run(
      id,
      userId,
      opts.folderId ?? null,
      title,
      title.toLowerCase(),
      content,
      content,
      opts.updatedAt ?? 100,
      opts.deletedAt ?? null,
    )
  }

  beforeEach(() => {
    sqlite = new SqliteD1()
    for (const stmt of SCHEMA_STATEMENTS) sqlite.db.exec(stmt)
    for (const uid of [USER, 'other-user']) {
      sqlite.db.prepare(
        `INSERT INTO users (id, username, password_hash, login, name, created_at, last_seen_at)
         VALUES (?, ?, 'x', ?, ?, 0, 0)`,
      ).run(uid, uid, uid, uid)
    }
  })

  it('scopes related notes by user_id, deleted_at IS NULL, and shared folders', async () => {
    sqlite.db.prepare(
      `INSERT INTO folders (id, user_id, name, created_at, updated_at) VALUES ('shared-f', 'other-user', 'Shared', 1, 1)`,
    ).run()
    sqlite.db.prepare(
      `INSERT INTO folder_shares (folder_id, owner_user_id, grantee_user_id, role)
       VALUES ('shared-f', 'other-user', ?, 'read')`,
    ).run(USER)

    seedNote('src', USER, 'Cloudflare Workers', 'Workers AI and Vectorize guide', { updatedAt: 500 })
    seedNote('own-rel', USER, 'Workers Caching', 'Caching in Cloudflare Workers', { updatedAt: 400 })
    seedNote('shared-rel', 'other-user', 'Vectorize Setup', 'Vectorize index setup', { folderId: 'shared-f', updatedAt: 300 })
    seedNote('deleted-rel', USER, 'Cloudflare Deleted', 'Workers AI deleted note', { deletedAt: 999, updatedAt: 600 })
    seedNote('private-other', 'other-user', 'Cloudflare Secret', 'Workers AI private note', { updatedAt: 700 })

    const app = makeApp({ DB: sqlite } as unknown as Env)
    const res = await app.request('/api/notes/src/related', {}, undefined, {
      waitUntil() {},
      passThroughOnException() {},
    })
    expect(res.status).toBe(200)
    const json = await res.json() as { related: Array<{ id: string }>; mode: string }
    expect(json.mode).toBe('fallback')
    const ids = json.related.map((item) => item.id)
    expect(ids).toContain('own-rel')
    expect(ids).toContain('shared-rel')
    expect(ids).not.toContain('src')
    expect(ids).not.toContain('deleted-rel')
    expect(ids).not.toContain('private-other')
  })

  it('returns 404 for deleted or inaccessible notes and suggests tags for accessible notes', async () => {
    seedNote('n1', USER, 'Distributed Systems', 'Consensus algorithms and replication', { updatedAt: 100 })
    seedNote('trashed', USER, 'Trashed', 'Deleted content', { deletedAt: 123 })
    seedNote('foreign', 'other-user', 'Foreign', 'Private content')

    const app = makeApp({ DB: sqlite } as unknown as Env)
    const ctx = { waitUntil() {}, passThroughOnException() {} }

    const res404Trashed = await app.request('/api/notes/trashed/related', {}, undefined, ctx)
    expect(res404Trashed.status).toBe(404)

    const res404Foreign = await app.request('/api/notes/foreign/suggest-tags', { method: 'POST' }, undefined, ctx)
    expect(res404Foreign.status).toBe(404)

    const resSuggest = await app.request(
      '/api/notes/n1/suggest-tags',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ limit: 3 }),
      },
      undefined,
      ctx,
    )
    expect(resSuggest.status).toBe(200)
    const body = await resSuggest.json() as { tags: Array<{ name: string }>; mode: string }
    expect(body.mode).toBe('fallback')
    expect(body.tags.length).toBeGreaterThan(0)
    expect(body.tags.length).toBeLessThanOrEqual(3)
  })

  it('consumes AI budget for unindexed related-note lookups and falls back once daily cap is reached', async () => {
    sqlite.db.prepare(`INSERT INTO app_meta (key, value) VALUES ('ai-search-enabled:user-1', '1')`).run()
    sqlite.db.prepare(`INSERT INTO app_meta (key, value) VALUES ('setting:ai_budget_daily_calls', '1')`).run()

    seedNote('indexed-peer', USER, 'Workers Vector Guide', 'Cloudflare Workers vector guide', { updatedAt: 400 })
    sqlite.db.prepare(
      `INSERT INTO ai_note_embeddings (user_id, note_id, model, vector, indexed_at)
       VALUES (?, 'indexed-peer', ?, ?, 100)`,
    ).run(USER, AI_EMBEDDING_MODEL, Buffer.from(vector(0, 1)))

    seedNote('unindexed-a', USER, 'Workers AI Alpha', 'Cloudflare Workers vector alpha', { updatedAt: 500 })
    seedNote('unindexed-b', USER, 'Workers AI Beta', 'Cloudflare Workers vector beta', { updatedAt: 600 })

    const ai = fakeAi(0)
    const app = makeApp({ DB: sqlite, AI: ai } as unknown as Env)
    const ctx = { waitUntil() {}, passThroughOnException() {} }

    const first = await app.request('/api/notes/unindexed-a/related', {}, undefined, ctx)
    expect(first.status).toBe(200)
    const firstBody = await first.json() as { related: Array<{ id: string }>; mode: string }
    expect(firstBody.mode).toBe('semantic')
    expect(ai.run).toHaveBeenCalledTimes(1)

    const second = await app.request('/api/notes/unindexed-b/related', {}, undefined, ctx)
    expect(second.status).toBe(200)
    const secondBody = await second.json() as { related: Array<{ id: string }>; mode: string }
    expect(ai.run).toHaveBeenCalledTimes(1)
    expect(secondBody.mode).toBe('fallback')
    expect(secondBody.related.map((item) => item.id)).toContain('indexed-peer')
  })
})
