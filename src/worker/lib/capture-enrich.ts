import { LIMITS } from '@shared/constants'
import type { Env } from '../env'

/**
 * Shared URL/PDF/audio enrichment used by both the capture route and the
 * Inbox cron backfill (CKCZ-17). Keeping the jina + arXiv fallback rules in
 * one place means a capture made by hand and a capture repaired by the cron
 * end up with the same content.
 */

export const JINA_MIN_BODY_CHARS = 200
export const PDF_MIN_BODY_CHARS = 500
const AUDIO_MAX_BYTES = 25 * 1024 * 1024

export interface JinaOptions {
  apiKey?: string
  timeoutMs?: number
}

export interface EnrichedCapture {
  content: string
  /** True when a real body was fetched; false when the URL fallback was used. */
  enriched: boolean
}

export function isPdfUrl(url: string): boolean {
  // arXiv links usually omit the `.pdf` suffix (`arxiv.org/pdf/2608.25720`),
  // so match that path shape as well or the HTML rewrite never runs.
  return /\.pdf(\?|$)/i.test(url) || /arxiv\.org\/pdf\//i.test(url)
}

export function isArxivPdfUrl(url: string): boolean {
  return /arxiv\.org\/pdf\//i.test(url)
}

export function isAudioUrl(url: string): boolean {
  return /\.(mp3|m4a|mp4|wav|ogg|flac|aac|wma)(\?|$)/i.test(url)
}

/** r.jina.ai Reader URL for any http(s) URL. */
export function jinaReaderUrl(url: string): string {
  return `https://r.jina.ai/http://${url.replace(/^https?:\/\//, '')}`
}

export function jinaHeaders(apiKey?: string, timeoutSeconds = 20): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: 'text/markdown',
    'X-Return-Format': 'markdown',
    'X-Timeout': String(timeoutSeconds),
  }
  // Optional jina API key avoids 429 rate limits on Worker egress IPs.
  if (apiKey) headers['Authorization'] = `Bearer ${apiKey}`
  return headers
}

export function looksLikeBrokenArxiv(body: string): boolean {
  if (!body) return true
  if (body.length < 500) return true
  const firstLine = body.split('\n').find((l) => l.trim())?.trim() ?? ''
  if (firstLine.endsWith('.svg')) return true
  // arXiv's JS-only HTML reader renders as a "Report GitHub Issue" panel
  // (Content selection saved...) when the article fails to hydrate.
  if (/Report GitHub Issue|Content selection saved/i.test(firstLine)) return true
  return false
}

export function ar5ivRewrite(url: string): string | null {
  const id = url.match(/arxiv\.org\/html\/([^/?#]+)/i)?.[1]
  if (!id) return null
  return `https://ar5iv.labs.arxiv.org/html/${id.replace(/v\d+$/i, '')}`
}

function timeoutSignal(ms: number): AbortSignal | undefined {
  return typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
    ? AbortSignal.timeout(ms)
    : undefined
}

function clipCapture(body: string): string {
  return body.slice(0, LIMITS.contentMaxBytes - 1024)
}

/** Fetch a URL through r.jina.ai. Returns null on any failure. */
export async function fetchJinaMarkdown(url: string, options: JinaOptions = {}): Promise<string | null> {
  const timeoutMs = options.timeoutMs ?? 25000
  try {
    const resp = await fetch(jinaReaderUrl(url), {
      headers: jinaHeaders(options.apiKey, Math.max(1, Math.ceil(timeoutMs / 1000))),
      signal: timeoutSignal(timeoutMs),
    })
    if (!resp.ok) {
      console.warn(`[capture-enrich] jina ${resp.status} for ${url}`)
      return null
    }
    return (await resp.text()).trim() || null
  } catch (error) {
    console.warn(`[capture-enrich] jina fetch error for ${url}: ${(error as Error).message}`)
    return null
  }
}

/** Fetch an article, retrying broken arXiv HTML through ar5iv. */
async function fetchArticleMarkdown(url: string, options: JinaOptions): Promise<string | null> {
  let body = await fetchJinaMarkdown(url, options)
  if (body && looksLikeBrokenArxiv(body)) {
    const ar5iv = ar5ivRewrite(url)
    const alt = ar5iv ? await fetchJinaMarkdown(ar5iv, options) : null
    body = alt && !looksLikeBrokenArxiv(alt) ? alt : null
  }
  return body
}

/**
 * Enrich a normal article URL. A body shorter than JINA_MIN_BODY_CHARS is
 * treated as a failed capture so callers store the URL rather than a stub.
 */
export async function enrichUrlContent(url: string, options: JinaOptions = {}): Promise<EnrichedCapture> {
  const body = await fetchArticleMarkdown(url, options)
  if (body && body.length > JINA_MIN_BODY_CHARS) {
    return { content: clipCapture(body), enriched: true }
  }
  if (body) console.warn(`[capture-enrich] jina short body (${body.length} chars) for ${url}`)
  return { content: url, enriched: false }
}

/**
 * Enrich a PDF URL. arXiv PDFs are rewritten to their HTML version first,
 * then ar5iv, and only then the original PDF is attempted through jina.
 */
export async function enrichPdfContent(url: string, options: JinaOptions = {}): Promise<EnrichedCapture> {
  let pdfContent: string | null = null
  if (isArxivPdfUrl(url)) {
    const htmlUrl = url.replace('/pdf/', '/html/').replace(/\.pdf$/i, '')
    const htmlBody = await fetchJinaMarkdown(htmlUrl, { ...options, timeoutMs: options.timeoutMs ?? 10000 })
    if (htmlBody && !looksLikeBrokenArxiv(htmlBody)) pdfContent = htmlBody
    if (!pdfContent) {
      const ar5iv = ar5ivRewrite(htmlUrl)
      if (ar5iv) {
        const alt = await fetchJinaMarkdown(ar5iv, { ...options, timeoutMs: options.timeoutMs ?? 12000 })
        if (alt && !looksLikeBrokenArxiv(alt)) pdfContent = alt
      }
    }
  }
  if (!pdfContent) {
    // Fallback: try jina on the original PDF URL (may be slow).
    const body = await fetchJinaMarkdown(url, { ...options, timeoutMs: options.timeoutMs ?? 12000 })
    if (body && body.length > PDF_MIN_BODY_CHARS) pdfContent = body
  }
  if (pdfContent) return { content: clipCapture(pdfContent), enriched: true }
  return {
    content: `> PDF 원문: ${url}\n> (PDF 본문은 HTML 버전이 없어 자동 추출 실패 — HTML 링크로 다시 공유하면 전문이 들어와)\n\n${url}`,
    enriched: false,
  }
}

/** Transcribe a remote audio URL with Workers AI Whisper. */
export async function transcribeAudioUrl(
  url: string,
  ai: NonNullable<Env['AI']>,
  title: string | undefined,
): Promise<EnrichedCapture> {
  try {
    const audioResp = await fetch(url, { signal: timeoutSignal(15000) })
    // Keep the pre-existing capture behaviour: an unreadable audio URL falls
    // through to the normal jina article branch instead of storing a stub.
    if (!audioResp.ok) return { content: '', enriched: false }
    const audioBuf = await audioResp.arrayBuffer()
    if (!(audioBuf.byteLength > 0 && audioBuf.byteLength < AUDIO_MAX_BYTES)) {
      return { content: '', enriched: false }
    }
    const audioArray = [...new Uint8Array(audioBuf)]
    const whisper = await ai.run('@cf/openai/whisper', { audio: audioArray } as never) as {
      vtt?: string
      text?: string
      word_count?: number
    }
    const transcript = (whisper?.vtt || whisper?.text || '').trim()
    if (transcript.length > 50) {
      return {
        content: `# Transcript: ${title || url}\n\n${transcript.slice(0, LIMITS.contentMaxBytes - 1024)}\n\n> 오디오 출처: ${url}`,
        enriched: true,
      }
    }
    return { content: url, enriched: false }
  } catch (error) {
    console.warn('[capture-enrich] audio fetch/transcribe failed', error)
    return { content: url, enriched: false }
  }
}

/** Append the standard source footer unless the body already carries the URL. */
export function withSourceFooter(content: string, url: string, date = new Date()): string {
  const trimmed = content.trim()
  if (!url || trimmed.includes(url)) return trimmed
  return `${trimmed}\n\n> 출처: ${url}\n> 수집: ${date.toISOString().slice(0, 10)}`
}

/** Title derivation shared by capture and the Inbox cron. */
export function deriveCaptureTitle(content: string, url: string): string {
  const firstLine = content.split('\n').find((line) => line.trim())?.trim() ?? ''
  const title = firstLine.slice(0, 80) || url.slice(0, 80) || 'Inbox'
  return title.replace(/^#+\s*/, '').replace(/^Title:\s*/i, '')
}

const FOOTER_LINE = /^>\s*(출처|수집|PDF 원문|오디오 출처|audio source)\s*[:\uFF1A]/i
const FAILED_PDF_LINE = /PDF 본문|HTML 링크로 다시 공유/i

/**
 * True when a note body is still just the shared URL (optionally with the
 * source/collection footer capture adds). These are the notes the Inbox cron
 * backfills; an enriched body has many more meaningful lines.
 */
export function isBareUrlCapture(content: string): boolean {
  return bareUrlCapture(content) !== null
}

export function bareUrlCapture(content: string): string | null {
  const meaningful = content
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .filter((line) => !FOOTER_LINE.test(line) && !FAILED_PDF_LINE.test(line))
  if (meaningful.length !== 1) return null
  return /^https?:\/\/\S+$/i.test(meaningful[0]!) ? meaningful[0]! : null
}

/**
 * URL a captured note points at. Enriched notes carry `> 출처: <url>`; bare
 * URL-only notes are the URL itself. Returns null for ordinary notes that
 * merely mention a link in their prose.
 */
export function extractCaptureUrl(content: string): string | null {
  const marker = content.match(/^>\s*(?:출처|PDF 원문|오디오 출처)\s*[:\uFF1A]\s*(https?:\/\/\S+)/im)
  if (marker) return marker[1]!.replace(/[)>.,;]+$/, '')
  return bareUrlCapture(content)
}

/** Stable key for duplicate detection (ignores hash and trailing slash). */
export function normalizeUrlKey(url: string): string {
  const trimmed = url.trim()
  try {
    const parsed = new URL(trimmed)
    const path = parsed.pathname.replace(/\/+$/, '') || '/'
    return `${parsed.protocol}//${parsed.host.toLowerCase()}${path}${parsed.search}`
  } catch {
    return trimmed.replace(/#.*$/, '').replace(/\/+$/, '')
  }
}
