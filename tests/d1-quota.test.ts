import { Hono } from 'hono'
import { describe, expect, it } from 'vitest'
import {
  d1ReadQuotaResponse,
  d1ReadQuotaRetryAfter,
  retryAfterSecondsUntilUtcMidnight,
} from '../src/worker/lib/d1-quota'
import { errorResponse } from '../src/worker/lib/errors'

const QUOTA_ERROR =
  "D1_ERROR: Your account has exceeded D1's free tier daily row read limit. " +
  'Upgrade to a paid plan or wait until tomorrow (midnight UTC) to continue.'

function appThrowing(error: unknown): Hono {
  const app = new Hono()
  app.get('/boom', () => {
    throw error
  })
  app.onError((err, c) => errorResponse(c, err))
  return app
}

describe('D1 read quota errors', () => {
  it('detects the exact D1 daily row-read quota message through a cause chain', () => {
    const wrapped = new Error('request failed', { cause: new Error(QUOTA_ERROR) })

    expect(d1ReadQuotaRetryAfter(wrapped)).toBeGreaterThan(0)
    expect(d1ReadQuotaRetryAfter(new Error('D1_ERROR: no such table: notes'))).toBeNull()
  })

  it('maps quota failures to a retryable 503 instead of an unhandled 500', async () => {
    const res = await appThrowing(new Error(QUOTA_ERROR)).request('/boom')

    expect(res.status).toBe(503)
    expect(Number(res.headers.get('Retry-After'))).toBeGreaterThan(0)
    expect(await res.json()).toMatchObject({
      error: {
        code: 'storage_unavailable',
        message: expect.stringContaining('daily read quota'),
      },
    })
  })

  it('keeps unrelated failures as 500', async () => {
    const res = await appThrowing(new Error('boom')).request('/boom')

    expect(res.status).toBe(500)
    expect(await res.json()).toMatchObject({ error: { code: 'internal' } })
  })

  it('computes Retry-After until the next UTC midnight', () => {
    const now = Date.UTC(2026, 11, 5, 13, 0, 0)

    expect(retryAfterSecondsUntilUtcMidnight(now)).toBe(11 * 60 * 60)
  })

  it('returns a standard 503 response for the MCP entrypoint', async () => {
    const res = d1ReadQuotaResponse(120)

    expect(res.status).toBe(503)
    expect(res.headers.get('Retry-After')).toBe('120')
    expect(res.headers.get('Cache-Control')).toBe('no-store')
    expect(await res.json()).toMatchObject({ error: { code: 'storage_unavailable' } })
  })
})
