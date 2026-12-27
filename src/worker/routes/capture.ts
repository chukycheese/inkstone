import { Hono } from 'hono'
import { LIMITS } from '@shared/constants'
import type { AppBindings } from '../env'
import { ApiError } from '../lib/errors'
import { newId } from '../lib/id'
import { JSON_BODY_LIMITS, readJson } from '../lib/request'
import {
  deriveCaptureTitle,
  enrichPdfContent,
  enrichUrlContent,
  extractCaptureUrl,
  isAudioUrl,
  isPdfUrl,
  normalizeUrlKey,
  transcribeAudioUrl,
  withSourceFooter,
} from '../lib/capture-enrich'
import { verifyMcpApiKey } from '../mcp/api-keys'
import { getMcpPreferences, MCP_SCOPES } from '../mcp/settings'
import { createMcpNote } from '../mcp/writes'
import { predictFolderShadow } from '../lib/folder-classifier'

export const captureRoutes = new Hono<AppBindings>()

// Dedicated shortcut-friendly endpoint: no X-Inkstone-Client header required,
// accepts either session cookie (via loadSession) or Bearer ink_ token.
captureRoutes.post('/', async (c) => {
  const userId = await resolveCaptureUserId(c)
  if (!userId) throw ApiError.unauthenticated()

  const db = c.env.DB
  const preferences = await getMcpPreferences(db, userId)
  // Reuse MCP write gate: user must have enabled writes
  // If token scopes are present, verify write scope separately in resolveCaptureUserId
  if (!preferences.writeEnabled) throw ApiError.forbidden('MCP writes are disabled in Inkstone settings')

  // Handle multipart audio upload (e.g., podcast file shared from iPhone)
  const contentType = c.req.header('Content-Type') || ''
  if (contentType.includes('multipart/form-data') && c.env.AI) {
    try {
      const form = await c.req.raw?.formData()
      const file = form?.get('file') as File | null
      const titleFromForm = form?.get('title') as string | null
      const folderFromForm = (form?.get('folderId') as string | null) ?? (form?.get('folder_id') as string | null)
      if (file && file.size > 0 && file.size < 25 * 1024 * 1024) {
        const buf = await file.arrayBuffer()
        const audioArray = [...new Uint8Array(buf)]
        const whisper = await c.env.AI.run('@cf/openai/whisper', { audio: audioArray } as never) as { vtt?: string; text?: string }
        const transcript = (whisper?.vtt || whisper?.text || '').trim()
        if (transcript.length > 20) {
          const title = (titleFromForm || file.name || 'Transcript').slice(0, LIMITS.titleMaxLength)
          const content = `# Transcript: ${title}\n\n${transcript.slice(0, LIMITS.contentMaxBytes - 1024)}\n\n> 오디오 파일: ${file.name} (${Math.round(file.size/1024)}KB)`
          const { ftsEnabled } = c.get('database')
          const note = await createMcpNote(
            { env: c.env, userId, ftsEnabled, executionCtx: c.executionCtx as ExecutionContext },
            { operationId: newId(), title, content, folderId: folderFromForm ?? null },
          )
          c.executionCtx.waitUntil(predictFolderShadow(c.env, userId, { noteId: note.id, title: note.title, content }))
          const origin = new URL(c.req.url).origin
          return c.json({ ok: true, note: { id: note.id, title: note.title, url: `${origin}/n/${note.id}`, rev: note.rev, folder_id: note.folderId } }, 201)
        }
      }
    } catch (e) {
      console.warn('[capture] multipart audio failed', e)
    }
  }

  const body = await readJson<{
    title?: string
    content?: string
    url?: string
    folderId?: string | null
    folder_id?: string | null
    audio?: string // base64
  }>(c, JSON_BODY_LIMITS.note)

  // Normalize inputs: Shortcut sends {title, content, url, audio}
  let title = typeof body.title === 'string' ? body.title.trim().slice(0, LIMITS.titleMaxLength) : undefined
  let content = typeof body.content === 'string' ? body.content : ''
  const url = typeof body.url === 'string' ? body.url.trim() : ''

  // Skip a second capture for a URL that is already saved (CKCZ-17). The
  // lookup mirrors the Inbox cron: compare normalized URL keys rather than
  // hashing the raw URL, since notes store the URL inside their body.
  if (url) {
    const key = normalizeUrlKey(url)
    const needle = key.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').replace(/\/$/, '')
    if (needle) {
      const { results: candidates } = await c.env.DB.prepare(
        `SELECT id, title, rev, content FROM notes
          WHERE user_id = ?1 AND deleted_at IS NULL AND instr(content, ?2) > 0 LIMIT 20`,
      ).bind(userId, needle).all<{ id: string; title: string; rev: number; content: string }>()
      const existing = candidates.find((row) => {
        const candidate = extractCaptureUrl(row.content)
        return candidate !== null && normalizeUrlKey(candidate) === key
      })
      if (existing) {
        console.log(`[capture] duplicate URL for ${url} -> note ${existing.id}`)
        let origin = ''
        try { origin = new URL(key).origin } catch { origin = '' }
        return c.json({
          ok: true,
          duplicate: true,
          note: { id: existing.id, title: existing.title, url: `${origin}/n/${existing.id}`, rev: existing.rev, folder_id: null },
        }, 200)
      }
    }
  }
  const folderId = (body.folderId ?? body.folder_id ?? null) as string | null

  // Handle base64 audio in JSON (e.g., {"audio":"<base64>", "title":"..."})
  if (!content && typeof body.audio === 'string' && body.audio.length > 100 && c.env.AI) {
    try {
      const bin = Uint8Array.from(atob(body.audio), (ch) => ch.charCodeAt(0))
      if (bin.length > 0 && bin.length < 25 * 1024 * 1024) {
        const audioArray = [...bin]
        const whisper = await c.env.AI.run('@cf/openai/whisper', { audio: audioArray } as never) as { vtt?: string; text?: string }
        const transcript = (whisper?.vtt || whisper?.text || '').trim()
        if (transcript.length > 20) {
          content = `# Transcript: ${title || 'Audio'}\n\n${transcript.slice(0, LIMITS.contentMaxBytes - 1024)}`
        }
      }
    } catch (e) {
      console.warn('[capture] base64 audio transcribe failed', e)
    }
  }

  // PDF handling: arXiv PDFs -> try HTML version via jina, other PDFs try jina with longer timeout
  if (!content && url && isPdfUrl(url)) {
    try {
      content = (await enrichPdfContent(url, { apiKey: c.env.JINA_API_KEY })).content
    } catch {
      content = `> PDF 원문: ${url}\n\n${url}`
    }
  }

  // Audio handling: if url is an audio file, transcribe via Workers AI Whisper
  if (!content && url && isAudioUrl(url) && c.env.AI) {
    content = (await transcribeAudioUrl(url, c.env.AI, title)).content
  }

  if (!content && url) {
    // Server-side fetch via r.jina.ai so shortcut only needs to send URL (for articles/show notes)
    content = (await enrichUrlContent(url, { apiKey: c.env.JINA_API_KEY })).content
  }
  if (!content) throw ApiError.badRequest('content or url is required')
  if (!title) {
    // Derive title from first line or url (after jina fetch, first line is often the title)
    title = deriveCaptureTitle(content, url)
  }

  // Wrap url into content if not already present (template friendly)
  content = withSourceFooter(content, url)

  const { ftsEnabled } = c.get('database')
  const operationId = newId()

  const note = await createMcpNote(
    { env: c.env, userId, ftsEnabled, executionCtx: c.executionCtx as ExecutionContext },
    {
      operationId,
      title,
      content,
      folderId,
    },
  )
  c.executionCtx.waitUntil(predictFolderShadow(c.env, userId, { noteId: note.id, title: note.title, content }))

  const origin = new URL(c.req.url).origin
  return c.json(
    {
      ok: true,
      note: {
        id: note.id,
        title: note.title,
        url: `${origin}/n/${note.id}`,
        rev: note.rev,
        folder_id: note.folderId,
      },
    },
    201,
  )
})

export async function resolveCaptureUserId(c: {
  req: { header: (name: string) => string | undefined }
  get: (key: 'userId') => string | undefined
  env: AppBindings['Bindings']
}): Promise<string | null> {
  const auth = c.req.header('Authorization') ?? c.req.header('authorization')
  if (auth?.toLowerCase().startsWith('bearer ')) {
    const token = auth.slice(7).trim()
    const verified = await verifyMcpApiKey(c.env.DB, token)
    if (!verified) throw ApiError.unauthenticated('Invalid API key')
    if (!verified.scopes.includes(MCP_SCOPES.write) && !verified.scopes.includes(MCP_SCOPES.read)) {
      // At minimum need write scope to create notes
      // verifyMcpApiKey returns scopes granted at key creation time
      if (!verified.scopes.includes(MCP_SCOPES.write)) {
        throw ApiError.forbidden(`OAuth scope required: ${MCP_SCOPES.write}`)
      }
    }
    return verified.userId
  }
  const sessionUserId = c.get('userId')
  if (sessionUserId) return sessionUserId
  return null
}
