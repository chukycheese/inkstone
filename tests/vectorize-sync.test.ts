import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  AI_EMBEDDING_MODEL,
  clearAiIndex,
  clearSemanticCandidateCache,
  drainAiIndexQueue,
  encodeVector,
  findRelatedNotes,
  searchSemanticNotes,
  suggestSemanticTags,
  VECTORIZE_TOP_K,
} from '../src/worker/mcp/ai-search'

const DIMS = 1024
const USER = 'user-1'
const SHARED_OWNER = 'owner-2'

interface Call {
  sql: string
  binds: unknown[]
}

interface Route {
  match: RegExp
  binds?: (binds: unknown[]) => boolean
  rows?: unknown[]
}

/**
 * D1 stand-in: answers each statement from the first matching route, records
 * every call, and records each batch transaction.
 */
class FakeDb {
  readonly calls: Call[] = []
  readonly batches: string[][] = []
  order?: string[]

  constructor(private readonly routes: Route[]) {}

  prepare(sql: string): unknown {
    const call: Call = { sql, binds: [] }
    this.calls.push(call)
    const self = this
    const statement = {
      sql,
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

  async batch(statements: Array<{ sql: string }>) {
    this.batches.push(statements.map((statement) => statement.sql))
    this.order?.push('d1:batch')
    return statements.map(() => ({ results: [], success: true, meta: {} }))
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

type Stub = {
  query: ReturnType<typeof vi.fn>
  upsert: ReturnType<typeof vi.fn>
  deleteByIds: ReturnType<typeof vi.fn>
}

/**
 * Vectorize binding stub: records every call, returns canned matches unless
 * the caller overrides a method (e.g. to throw like a Vectorize outage).
 */
function vectorizeStub(overrides: {
  matches?: Array<{ id: string; score: number }>
  throwOnQuery?: boolean
  order?: string[]
} = {}): Stub {
  return {
    query: vi.fn(async (values: unknown, options: unknown) => {
      overrides.order?.push('vectorize:query')
      if (overrides.throwOnQuery) throw new Error('Vectorize outage')
      void values
      void options
      return { matches: overrides.matches ?? [] }
    }),
    upsert: vi.fn(async (vectors: unknown[]) => {
      overrides.order?.push('vectorize:upsert')
      void vectors
      return { mutationId: 'm' }
    }),
    deleteByIds: vi.fn(async (ids: string[]) => {
      overrides.order?.push('vectorize:delete')
      void ids
      return { mutationId: 'm' }
    }),
  }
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

function vector(dominantIndex: number, weight = 1): ArrayBuffer {
  const values = new Float32Array(DIMS).fill(0.05)
  values[dominantIndex] = weight
  return encodeVector(values)
}

function noteRow(id: string, updatedAt: number) {
  return { id, title: `title ${id}`, excerpt: `excerpt ${id}`, rev: 3, updated_at: updatedAt }
}

const ENABLED = { match: /FROM app_meta WHERE key/, binds: (b: unknown[]) => String(b[0]).startsWith('ai-search-enabled:'), rows: [{ value: '1' }] }
const VERSION = (version: number) => ({ match: /MAX\(indexed_at\) AS version/, rows: [{ version }] })
// Anchored to the semanticVectorizeUserIds SELECT: hydration and the
// loadOrEmbedNoteVector UNION also mention `FROM folder_shares fs`.
const SHARED = { match: /SELECT fs\.owner_user_id AS owner_user_id/, rows: [{ owner_user_id: SHARED_OWNER }] }
const NO_SHARED = { match: /SELECT fs\.owner_user_id AS owner_user_id/, rows: [] }
const VECTORS = {
  match: /SELECT e\.note_id, e\.vector, e\.indexed_at/,
  rows: [
    { note_id: 'a', vector: vector(0), indexed_at: 30 },
    { note_id: 'b', vector: vector(0), indexed_at: 20 },
    { note_id: 'c', vector: vector(0), indexed_at: 10 },
  ],
}
const HYDRATE_ABC = {
  match: /FROM notes n/,
  rows: [noteRow('a', 1_000), noteRow('b', 2_000), noteRow('c', 3_000)],
}

beforeEach(() => {
  clearSemanticCandidateCache()
})

describe('searchSemanticNotes Vectorize path', () => {
  it('queries the index with the user_id $in filter and hydrates all matches', async () => {
    const stub = vectorizeStub({
      matches: [{ id: 'b', score: 0.9 }, { id: 'a', score: 0.95 }, { id: 'c', score: 0.1 }],
    })
    const db = new FakeDb([ENABLED, SHARED, HYDRATE_ABC])
    const ai = fakeAi(0)

    const hits = await searchSemanticNotes(
      { AI: ai, VECTORIZE: stub } as never,
      db as unknown as D1Database,
      USER,
      'hello',
      {},
    )

    expect(stub.query).toHaveBeenCalledTimes(1)
    const [values, options] = stub.query.mock.calls[0]!
    expect(values).toBeInstanceOf(Float32Array)
    expect((values as Float32Array).length).toBe(DIMS)
    expect(options).toEqual({
      topK: VECTORIZE_TOP_K,
      filter: { user_id: { $in: [USER, SHARED_OWNER] } },
      returnMetadata: 'none',
    })

    // One ANN query replaces the 2,000-row D1 BLOB scan entirely.
    expect(db.queriesFor(/SELECT e\.note_id, e\.vector/)).toHaveLength(0)
    expect(db.queriesFor(/MAX\(indexed_at\) AS version/)).toHaveLength(0)

    const hydrate = db.queriesFor(/FROM notes n/)[0]!
    expect(JSON.parse(String(hydrate.binds[1]))).toEqual(['b', 'a', 'c'])
    expect(hydrate.sql).toContain('folder_shares')

    expect(hits!.map((hit) => hit.id)).toEqual(['a', 'b', 'c'])
    expect(hits![0]!.score).toBe(0.95)
  })

  it('keeps narrow-tag hits by hydrating the full topK headroom, capped at SEMANTIC_TOP_K', async () => {
    const matches = Array.from({ length: 100 }, (_v, i) => ({ id: `m${String(i).padStart(3, '0')}`, score: 1 - i / 200 }))
    const stub = vectorizeStub({ matches })
    const tagged = ['m007', 'm023', 'm054', 'm071', 'm099']
    const db = new FakeDb([ENABLED, NO_SHARED, { match: /FROM notes n/, rows: tagged.map((id, i) => noteRow(id, 500 + i)) }])

    const hits = await searchSemanticNotes(
      { AI: fakeAi(0), VECTORIZE: stub } as never,
      db as unknown as D1Database,
      USER,
      'hello',
      { tags: ['Work'] },
    )

    // All 100 candidates went through the tag re-check (headroom over the
    // D1 path's 80), but the result is still capped at 40.
    const hydrate = db.queriesFor(/FROM notes n/)[0]!
    expect(JSON.parse(String(hydrate.binds[1]))).toHaveLength(100)
    expect(hydrate.sql).toContain('t.name = ?')
    expect(hits!.map((hit) => hit.id)).toEqual(tagged)
  })

  it('falls back to the D1 cosine path when the index returns no matches', async () => {
    const stub = vectorizeStub({ matches: [] })
    const db = new FakeDb([ENABLED, NO_SHARED, VERSION(30), VECTORS, HYDRATE_ABC])

    const hits = await searchSemanticNotes(
      { AI: fakeAi(0), VECTORIZE: stub } as never,
      db as unknown as D1Database,
      USER,
      'hello',
      {},
    )

    expect(hits!.map((hit) => hit.id).sort()).toEqual(['a', 'b', 'c'])
    expect(db.queriesFor(/SELECT e\.note_id, e\.vector/)).toHaveLength(1)
  })

  it('falls back to the D1 cosine path when Vectorize throws', async () => {
    const stub = vectorizeStub({ throwOnQuery: true })
    const db = new FakeDb([ENABLED, NO_SHARED, VERSION(30), VECTORS, HYDRATE_ABC])

    const hits = await searchSemanticNotes(
      { AI: fakeAi(0), VECTORIZE: stub } as never,
      db as unknown as D1Database,
      USER,
      'hello',
      {},
    )

    expect(hits!.map((hit) => hit.id).sort()).toEqual(['a', 'b', 'c'])
    expect(db.queriesFor(/SELECT e\.note_id, e\.vector/)).toHaveLength(1)
  })

  it('uses the D1 cosine path when no Vectorize binding is configured', async () => {
    const db = new FakeDb([ENABLED, NO_SHARED, VERSION(30), VECTORS, HYDRATE_ABC])

    const hits = await searchSemanticNotes(
      { AI: fakeAi(0) } as never,
      db as unknown as D1Database,
      USER,
      'hello',
      {},
    )

    expect(hits!.map((hit) => hit.id).sort()).toEqual(['a', 'b', 'c'])
    expect(db.queriesFor(/SELECT e\.note_id, e\.vector/)).toHaveLength(1)
  })
})

describe('findRelatedNotes Vectorize path', () => {
  const SOURCE = { id: 'src', title: 'Source', content: 'Source body', tags: [] }
  const SOURCE_VECTOR = { match: /SELECT e\.vector FROM ai_note_embeddings e/, rows: [{ vector: vector(0, 1) }] }
  const D1_CANDIDATES = {
    match: /SELECT e\.note_id, e\.vector, e\.indexed_at/,
    rows: VECTORS.rows,
  }
  const HYDRATE_RELATED = {
    match: /FROM notes n/,
    rows: [noteRow('r1', 300), noteRow('r2', 200), noteRow('r3', 100)],
  }

  it('scores neighbors from one ANN query and skips the D1 candidate scan', async () => {
    const stub = vectorizeStub({
      matches: [{ id: 'src', score: 0.999 }, { id: 'r2', score: 0.8 }, { id: 'r1', score: 0.95 }],
    })
    const db = new FakeDb([ENABLED, NO_SHARED, SOURCE_VECTOR, HYDRATE_RELATED])

    const res = await findRelatedNotes(
      { AI: fakeAi(0), VECTORIZE: stub } as never,
      db as unknown as D1Database,
      USER,
      SOURCE,
    )

    expect(res.mode).toBe('semantic')
    expect(res.related.map((n) => n.id)).toEqual(['r1', 'r2'])
    const [, options] = stub.query.mock.calls[0]!
    // topK = limit * 3 + 1 (the +1 covers the source note itself being indexed).
    expect(options).toEqual({
      topK: 10,
      filter: { user_id: { $in: [USER] } },
      returnMetadata: 'none',
    })
    expect(db.queriesFor(/SELECT e\.note_id, e\.vector/)).toHaveLength(0)
  })

  it('falls back to the D1 cosine scan when Vectorize throws', async () => {
    const stub = vectorizeStub({ throwOnQuery: true })
    const db = new FakeDb([ENABLED, NO_SHARED, SOURCE_VECTOR, VERSION(30), D1_CANDIDATES, HYDRATE_ABC])

    const res = await findRelatedNotes(
      { AI: fakeAi(0), VECTORIZE: stub } as never,
      db as unknown as D1Database,
      USER,
      SOURCE,
    )

    expect(res.mode).toBe('semantic')
    // Equal cosine scores tiebreak on updatedAt DESC in the final sort.
    expect(res.related.map((n) => n.id)).toEqual(['c', 'b', 'a'])
  })

  it('falls back to the D1 cosine scan when no Vectorize binding is configured', async () => {
    const db = new FakeDb([ENABLED, NO_SHARED, SOURCE_VECTOR, VERSION(30), D1_CANDIDATES, HYDRATE_ABC])

    const res = await findRelatedNotes(
      { AI: fakeAi(0) } as never,
      db as unknown as D1Database,
      USER,
      SOURCE,
    )

    expect(res.mode).toBe('semantic')
    expect(res.related.map((n) => n.id)).toEqual(['c', 'b', 'a'])
  })
})

describe('suggestSemanticTags Vectorize path', () => {
  const TAG_ROWS = {
    match: /FROM note_tags nt/,
    rows: [{ note_id: 'r1', name: 'Cloudflare' }, { note_id: 'r2', name: 'Vectorize' }],
  }
  const D1_CANDIDATES = {
    match: /SELECT e\.note_id, e\.vector, e\.indexed_at/,
    rows: [
      { note_id: 'r1', vector: vector(0, 1), indexed_at: 20 },
      { note_id: 'r2', vector: vector(0, 0.9), indexed_at: 10 },
    ],
  }

  it('collects similar-note tags from one ANN query and skips the D1 candidate scan', async () => {
    const stub = vectorizeStub({
      matches: [{ id: 'src', score: 0.99 }, { id: 'r1', score: 0.9 }, { id: 'r2', score: 0.3 }],
    })
    const db = new FakeDb([
      { match: /SELECT name FROM tags WHERE user_id/, rows: [] },
      ENABLED,
      TAG_ROWS,
    ])

    const res = await suggestSemanticTags(
      { AI: fakeAi(0), VECTORIZE: stub } as never,
      db as unknown as D1Database,
      USER,
      { noteId: 'src', title: 'Semantic Indexing', content: 'Building search', limit: 5 },
    )

    expect(res.mode).toBe('semantic')
    expect(res.tags.map((t) => t.name)).toContain('Cloudflare')
    const [, options] = stub.query.mock.calls[0]!
    // topK = 8 + 1 (the +1 covers the note being edited when already indexed).
    expect(options).toEqual({
      topK: 9,
      filter: { user_id: { $in: [USER] } },
      returnMetadata: 'none',
    })
    expect(db.queriesFor(/SELECT e\.note_id, e\.vector/)).toHaveLength(0)
  })

  it('falls back to the D1 cosine scan when Vectorize throws', async () => {
    const stub = vectorizeStub({ throwOnQuery: true })
    const db = new FakeDb([
      { match: /SELECT name FROM tags WHERE user_id/, rows: [] },
      ENABLED,
      VERSION(20),
      D1_CANDIDATES,
      TAG_ROWS,
    ])

    const res = await suggestSemanticTags(
      { AI: fakeAi(0), VECTORIZE: stub } as never,
      db as unknown as D1Database,
      USER,
      { noteId: 'src', title: 'Semantic Indexing', content: 'Building search', limit: 5 },
    )

    expect(res.mode).toBe('semantic')
    expect(res.tags.map((t) => t.name)).toContain('Cloudflare')
  })

  it('falls back to the D1 cosine scan when no Vectorize binding is configured', async () => {
    const db = new FakeDb([
      { match: /SELECT name FROM tags WHERE user_id/, rows: [] },
      ENABLED,
      VERSION(20),
      D1_CANDIDATES,
      TAG_ROWS,
    ])

    const res = await suggestSemanticTags(
      { AI: fakeAi(0) } as never,
      db as unknown as D1Database,
      USER,
      { noteId: 'src', title: 'Semantic Indexing', content: 'Building search', limit: 5 },
    )

    expect(res.mode).toBe('semantic')
    expect(res.tags.map((t) => t.name)).toContain('Cloudflare')
  })
})

describe('Vectorize write sync (queue drain)', () => {
  const CURSOR_META = { match: /FROM app_meta WHERE key/, binds: (b: unknown[]) => b[0] === 'ai-index-drain-user-v1', rows: [] }
  const QUEUE_USERS = { match: /SELECT DISTINCT user_id FROM ai_index_queue/, rows: [{ user_id: USER }] }
  const QUEUE_ROWS = (kind: 'embed' | 'delete') => ({
    match: /SELECT note_id, kind, created_at FROM ai_index_queue/,
    rows: [{ note_id: 'n1', kind, created_at: 1 }],
  })
  const NOTE_FOUND = { match: /SELECT title, content FROM notes/, rows: [{ title: 'T', content: 'C' }] }

  it('upserts the fresh vector with user_id metadata after the D1 write', async () => {
    const order: string[] = []
    const stub = vectorizeStub({ order })
    const db = new FakeDb([CURSOR_META, QUEUE_USERS, ENABLED, QUEUE_ROWS('embed'), NOTE_FOUND])
    db.order = order

    const { processed } = await drainAiIndexQueue(
      { DB: db as unknown as D1Database, AI: fakeAi(0), VECTORIZE: stub } as never,
      5,
    )

    expect(processed).toBe(1)
    expect(stub.upsert).toHaveBeenCalledTimes(1)
    const [vectors] = stub.upsert.mock.calls[0]!
    expect(vectors).toEqual([{ id: 'n1', values: expect.any(Float32Array), metadata: { user_id: USER } }])
    expect((vectors[0] as { values: Float32Array }).values.length).toBe(DIMS)
    expect(stub.deleteByIds).not.toHaveBeenCalled()
    // D1 (the reseed source) is written before the best-effort index upsert.
    expect(order).toEqual(['d1:batch', 'vectorize:upsert'])
  })

  it('deletes the vector after the D1 rows on a delete queue item', async () => {
    const stub = vectorizeStub()
    const db = new FakeDb([CURSOR_META, QUEUE_USERS, ENABLED, QUEUE_ROWS('delete')])

    await drainAiIndexQueue(
      { DB: db as unknown as D1Database, AI: fakeAi(0), VECTORIZE: stub } as never,
      5,
    )

    expect(stub.upsert).not.toHaveBeenCalled()
    expect(stub.deleteByIds).toHaveBeenCalledWith(['n1'])
    expect(db.batches[0]).toHaveLength(2)
    expect(db.batches[0]!.every((sql) => sql.includes('DELETE'))).toBe(true)
  })

  it('deletes the vector when the note is already gone (embed item, no note row)', async () => {
    const stub = vectorizeStub()
    const db = new FakeDb([CURSOR_META, QUEUE_USERS, ENABLED, QUEUE_ROWS('embed'), { match: /SELECT title, content FROM notes/, rows: [] }])

    await drainAiIndexQueue(
      { DB: db as unknown as D1Database, AI: fakeAi(0), VECTORIZE: stub } as never,
      5,
    )

    expect(stub.upsert).not.toHaveBeenCalled()
    expect(stub.deleteByIds).toHaveBeenCalledWith(['n1'])
  })

  it('never touches Vectorize when no binding is configured, keeping the D1 write', async () => {
    const db = new FakeDb([CURSOR_META, QUEUE_USERS, ENABLED, QUEUE_ROWS('embed'), NOTE_FOUND])

    const { processed } = await drainAiIndexQueue(
      { DB: db as unknown as D1Database, AI: fakeAi(0) } as never,
      5,
    )

    expect(processed).toBe(1)
    expect(db.batches).toHaveLength(1)
  })

  it('swallows Vectorize upsert failures so the queue drain never blocks', async () => {
    const order: string[] = []
    const stub = vectorizeStub({ order })
    stub.upsert.mockImplementation(async (vectors: unknown[]) => {
      order.push('vectorize:upsert')
      void vectors
      throw new Error('Vectorize outage')
    })
    const db = new FakeDb([CURSOR_META, QUEUE_USERS, ENABLED, QUEUE_ROWS('embed'), NOTE_FOUND])
    db.order = order

    const { processed } = await drainAiIndexQueue(
      { DB: db as unknown as D1Database, AI: fakeAi(0), VECTORIZE: stub } as never,
      5,
    )

    expect(processed).toBe(1)
    expect(order).toEqual(['d1:batch', 'vectorize:upsert'])
  })
})

describe('clearAiIndex Vectorize sync', () => {
  function pageRows(from: number, count: number) {
    return Array.from({ length: count }, (_v, i) => ({ note_id: `n${String(from + i).padStart(4, '0')}` }))
  }
  const PAGES = [
    {
      match: /SELECT note_id FROM ai_note_embeddings/,
      binds: (b: unknown[]) => b[1] === '',
      rows: pageRows(0, 1_000),
    },
    {
      match: /SELECT note_id FROM ai_note_embeddings/,
      binds: (b: unknown[]) => b[1] === 'n0999',
      rows: pageRows(1_000, 250),
    },
  ]

  it('collects ids first, deletes from the index in 1,000-id batches, then clears D1', async () => {
    const order: string[] = []
    const stub = vectorizeStub({ order })
    const db = new FakeDb(PAGES)
    db.order = order

    const removed = await clearAiIndex({ VECTORIZE: stub } as never, db as unknown as D1Database, USER)

    expect(removed).toBe(1_250)
    expect(stub.deleteByIds).toHaveBeenCalledTimes(2)
    expect(stub.deleteByIds.mock.calls[0]![0]).toHaveLength(1_000)
    expect(stub.deleteByIds.mock.calls[1]![0]).toEqual(pageRows(1_000, 250).map((row) => row.note_id))
    expect(db.batches).toEqual([[
      'DELETE FROM ai_note_embeddings WHERE user_id = ?1',
      'DELETE FROM ai_index_queue WHERE user_id = ?1',
    ]])
    // The D1 id list is read before either delete: it is the only record of
    // which vectors to remove.
    expect(order).toEqual(['vectorize:delete', 'vectorize:delete', 'd1:batch'])
  })

  it('still clears D1 when no Vectorize binding is configured', async () => {
    const db = new FakeDb(PAGES)

    const removed = await clearAiIndex({} as never, db as unknown as D1Database, USER)

    expect(removed).toBe(1_250)
    expect(db.batches).toHaveLength(1)
  })
})
