import { Hono } from 'hono'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AppBindings, Env } from '../src/worker/env'
import { SCHEMA_STATEMENTS } from '../src/worker/db/schema'
import { errorResponse } from '../src/worker/lib/errors'
import {
  enrichPdfContent,
  enrichUrlContent,
  extractCaptureUrl,
  isBareUrlCapture,
  isPdfUrl,
  normalizeUrlKey,
} from '../src/worker/lib/capture-enrich'
import { captureRoutes } from '../src/worker/routes/capture'
import { SqliteD1 } from './helpers/sqlite-d1'

const USER = 'capture-user'
const ARTICLE = `# A Useful Article\n\n${'body text '.repeat(60)}`

let db: SqliteD1

function makeEnv(overrides: Partial<Env> = {}): Env {
  return { DB: db, ...overrides } as Env
}

function makeApp(env: Env): Hono<AppBindings> {
  const app = new Hono<AppBindings>()
  app.use('*', async (c, next) => {
    c.set('userId', USER)
    c.set('database', { ftsEnabled: false })
    c.env = env
    await next()
  })
  app.onError((err, c) => errorResponse(c, err))
  app.route('/api/capture', captureRoutes)
  return app
}

async function capture(env: Env, body: unknown): Promise<{ status: number; json: any }> {
  const app = makeApp(env)
  const res = await app.request(
    '/api/capture',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    },
    undefined,
    { waitUntil() {}, passThroughOnException() {} },
  )
  const text = await res.text()
  return { status: res.status, json: text ? JSON.parse(text) : null }
}

function noteById(id: string): { title: string; content: string; deleted_at: number | null } {
  return db.db.prepare(`SELECT title, content, deleted_at FROM notes WHERE id = ?`).get(id) as {
    title: string
    content: string
    deleted_at: number | null
  }
}

beforeEach(() => {
  db = new SqliteD1()
  for (const statement of SCHEMA_STATEMENTS) db.exec(statement)
  db.db.prepare(
    `INSERT INTO users (id, username, password_hash, login, name, created_at, last_seen_at)
     VALUES (?, ?, 'x', ?, ?, 0, 0)`,
  ).run(USER, USER, USER, 'Capture User')
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('capture-enrich helpers', () => {
  it('detects PDF URLs including arXiv paths without a .pdf suffix', () => {
    expect(isPdfUrl('https://example.com/paper.pdf')).toBe(true)
    expect(isPdfUrl('https://arxiv.org/pdf/2608.25720')).toBe(true)
    expect(isPdfUrl('https://example.com/article')).toBe(false)
  })

  it('fetches an article through r.jina.ai and keeps a long body', async () => {
    const fetchMock = vi.fn(async () => new Response(ARTICLE, { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)

    const result = await enrichUrlContent('https://example.com/post')

    expect(result.enriched).toBe(true)
    expect(result.content).toContain('# A Useful Article')
    expect(fetchMock).toHaveBeenCalledWith(
      'https://r.jina.ai/http://example.com/post',
      expect.objectContaining({ headers: expect.objectContaining({ Accept: 'text/markdown' }) }),
    )
  })

  it('falls back to a URL stub when jina returns a short body', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('nope', { status: 200 })))

    const result = await enrichUrlContent('https://example.com/post')

    expect(result.enriched).toBe(false)
    expect(result.content).toBe('https://example.com/post')
  })

  it('retries broken arXiv HTML through ar5iv', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('ar5iv.labs.arxiv.org')) return new Response(ARTICLE, { status: 200 })
      return new Response('Report GitHub Issue\nshort', { status: 200 })
    })
    vi.stubGlobal('fetch', fetchMock)

    const result = await enrichUrlContent('https://arxiv.org/html/2608.25720v2')

    expect(result.enriched).toBe(true)
    expect(result.content).toContain('# A Useful Article')
    expect(fetchMock.mock.calls.map(([input]) => String(input))).toEqual([
      'https://r.jina.ai/http://arxiv.org/html/2608.25720v2',
      'https://r.jina.ai/http://ar5iv.labs.arxiv.org/html/2608.25720',
    ])
  })

  it('rewrites an arXiv PDF link to its HTML version before fetching', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/html/2608.25720')) return new Response(ARTICLE, { status: 200 })
      return new Response('not used', { status: 500 })
    })
    vi.stubGlobal('fetch', fetchMock)

    const result = await enrichPdfContent('https://arxiv.org/pdf/2608.25720')

    expect(result.enriched).toBe(true)
    expect(result.content).toContain('# A Useful Article')
    expect(fetchMock.mock.calls[0]?.[0]).toBe('https://r.jina.ai/http://arxiv.org/html/2608.25720')
  })

  it('stores a helpful fallback when every PDF attempt fails', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('missing', { status: 404 })))

    const result = await enrichPdfContent('https://example.com/paper.pdf')

    expect(result.enriched).toBe(false)
    expect(result.content).toContain('> PDF 원문: https://example.com/paper.pdf')
    expect(result.content).toContain('https://example.com/paper.pdf')
  })

  it('recognises URL-only captures and their source URL', () => {
    expect(isBareUrlCapture('https://example.com/a')).toBe(true)
    expect(isBareUrlCapture('https://example.com/a\n\n> 출처: https://example.com/a\n> 수집: 2026-11-27')).toBe(true)
    expect(isBareUrlCapture(`# Title\n\n${ARTICLE}`)).toBe(false)
    expect(extractCaptureUrl(`# Title\n\nbody\n\n> 출처: https://example.com/a\n> 수집: 2026-11-27`))
      .toBe('https://example.com/a')
    expect(extractCaptureUrl('A note that mentions https://example.com/a in prose.')).toBeNull()
  })

  it('normalizes duplicate URL keys', () => {
    expect(normalizeUrlKey('https://Example.com/Post/#section')).toBe('https://example.com/Post')
    expect(normalizeUrlKey('https://example.com/Post')).toBe('https://example.com/Post')
  })
})

describe('POST /api/capture enrichment', () => {
  it('creates a note with the full jina body for a URL-only share', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(ARTICLE, { status: 200 })))

    const result = await capture(makeEnv(), { url: 'https://example.com/post' })

    expect(result.status).toBe(201)
    const note = noteById(result.json.note.id)
    expect(note.content).toContain('# A Useful Article')
    expect(note.content).toContain('> 출처: https://example.com/post')
    expect(note.title).toBe('A Useful Article')
  })

  it('enriches an arXiv PDF share through its HTML version', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/html/2608.25720')) return new Response(ARTICLE, { status: 200 })
      return new Response('not used', { status: 500 })
    })
    vi.stubGlobal('fetch', fetchMock)

    const result = await capture(makeEnv(), { url: 'https://arxiv.org/pdf/2608.25720' })

    expect(result.status).toBe(201)
    expect(fetchMock.mock.calls[0]?.[0]).toBe('https://r.jina.ai/http://arxiv.org/html/2608.25720')
    const note = noteById(result.json.note.id)
    expect(note.content).toContain('# A Useful Article')
    expect(note.content).not.toContain('자동 추출 실패')
  })

  it('transcribes an audio URL with Workers AI Whisper', async () => {
    const transcript = 'This is a podcast transcript that is comfortably long enough to keep.'
    const ai = {
      run: vi.fn(async () => ({ text: transcript })),
    }
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 })))

    const result = await capture(makeEnv({ AI: ai }), { url: 'https://example.com/episode.mp3' })

    expect(result.status).toBe(201)
    expect(ai.run).toHaveBeenCalledWith('@cf/openai/whisper', expect.anything())
    const note = noteById(result.json.note.id)
    expect(note.content).toContain(transcript)
    expect(note.content).toContain('> 오디오 출처: https://example.com/episode.mp3')
  })
})
