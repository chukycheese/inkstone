const D1_READ_QUOTA_RE =
  /D1_ERROR:[\s\S]*(?:row\s*read|rows?\s*read)[\s\S]*limit|D1_ERROR:[\s\S]*exceeded[\s\S]*row\s*read/i

const QUOTA_MESSAGE =
  'The database is temporarily unavailable because its daily read quota is exhausted. Retry after UTC midnight.'

export function d1ReadQuotaRetryAfter(error: unknown): number | null {
  if (!hasD1ReadQuotaMessage(error)) return null
  return retryAfterSecondsUntilUtcMidnight()
}

export function d1ReadQuotaResponse(retryAfter = retryAfterSecondsUntilUtcMidnight()): Response {
  return Response.json(
    { error: { code: 'storage_unavailable', message: QUOTA_MESSAGE } },
    {
      status: 503,
      headers: {
        'Cache-Control': 'no-store',
        'Retry-After': String(retryAfter),
      },
    },
  )
}

export function retryAfterSecondsUntilUtcMidnight(now = Date.now()): number {
  const current = new Date(now)
  const midnight = Date.UTC(
    current.getUTCFullYear(),
    current.getUTCMonth(),
    current.getUTCDate() + 1,
  )
  return Math.max(60, Math.ceil((midnight - now) / 1000))
}

function hasD1ReadQuotaMessage(error: unknown): boolean {
  const seen = new Set<unknown>()
  let current: unknown = error
  while (current && !seen.has(current)) {
    seen.add(current)
    if (D1_READ_QUOTA_RE.test(messageOf(current))) return true
    current = current instanceof Error ? current.cause : undefined
  }
  return false
}

function messageOf(value: unknown): string {
  if (typeof value === 'string') return value
  if (value instanceof Error) return value.message
  if (value && typeof value === 'object' && 'message' in value) {
    return String((value as { message: unknown }).message)
  }
  return ''
}
