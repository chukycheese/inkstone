import { Hono } from 'hono'
import { classifyJournalEntry } from '@shared/journal-sync'
import { deriveTitle } from '@shared/markdown-utils'
import { LIMITS } from '@shared/constants'
import { truncateText } from '@shared/text-utils'
import type { AppBindings } from '../env'
import { ApiError } from '../lib/errors'
import { sha256Hex } from '../lib/encoding'
import { deterministicId, newId } from '../lib/id'
import { JSON_BODY_LIMITS, readJson } from '../lib/request'
import { getMcpPreferences } from '../mcp/settings'
import { upsertMcpNote } from '../mcp/writes'
import { resolveCaptureUserId } from './capture'

export const journalSyncRoutes = new Hono<AppBindings>()

const MAX_BATCH_ENTRIES = 50

interface JournalSyncEntryInput {
  relative_path?: string
  path?: string
  sync_key?: string
  folder_path?: string
  title?: string
  content?: string
  operation_id?: string
}

interface JournalSyncResultItem {
  relative_path?: string
  sync_key: string
  folder_path: string | null
  title: string
  note_id: string
  action: 'created' | 'updated' | 'unchanged'
  rev?: number
  dry_run: boolean
}

journalSyncRoutes.post('/', async (c) => {
  const userId = await resolveCaptureUserId(c)
  if (!userId) throw ApiError.unauthenticated()

  const db = c.env.DB
  const preferences = await getMcpPreferences(db, userId)
  if (!preferences.writeEnabled) throw ApiError.forbidden('MCP writes are disabled in Inkstone settings')

  const body = await readJson<{
    dry_run?: boolean
    entries?: JournalSyncEntryInput[]
  } & JournalSyncEntryInput>(c, JSON_BODY_LIMITS.note)

  const dryRun = Boolean(body.dry_run)
  const rawEntries = Array.isArray(body.entries) ? body.entries : [body]
  if (!rawEntries.length) throw ApiError.badRequest('At least one entry is required')
  if (rawEntries.length > MAX_BATCH_ENTRIES) {
    throw ApiError.badRequest(`At most ${MAX_BATCH_ENTRIES} entries can be synced per request`)
  }

  const { ftsEnabled } = c.get('database')
  const writeCtx = {
    env: c.env,
    userId,
    ftsEnabled,
    executionCtx: c.executionCtx as ExecutionContext,
  }

  const results: JournalSyncResultItem[] = []
  for (const entry of rawEntries) {
    if (typeof entry.content !== 'string') {
      throw ApiError.badRequest('content is required for each entry')
    }
    const relativePath = (entry.relative_path ?? entry.path ?? '').trim()
    const classified = relativePath ? await classifyJournalEntry(relativePath, entry.content) : null
    const folderPath = (entry.folder_path ?? classified?.folder ?? null)?.trim() || null
    const syncKey = (entry.sync_key ?? classified?.syncKey ?? '').trim() || undefined
    const title = truncateText((entry.title ?? classified?.title ?? deriveTitle(entry.content)).trim(), LIMITS.titleMaxLength)

    if (dryRun) {
      results.push(await previewJournalSync(db, userId, {
        relativePath: relativePath || undefined,
        folderPath,
        syncKey,
        title,
        content: entry.content,
      }))
      continue
    }

    const res = await upsertMcpNote(writeCtx, {
      operationId: entry.operation_id?.trim() || newId(),
      syncKey,
      title,
      content: entry.content,
      folderPath,
    })
    results.push({
      ...(relativePath ? { relative_path: relativePath } : {}),
      sync_key: syncKey ?? res.note.id,
      folder_path: folderPath,
      title: res.note.title,
      note_id: res.note.id,
      action: res.action,
      rev: res.note.rev,
      dry_run: false,
    })
  }

  const counts = {
    created: results.filter((item) => item.action === 'created').length,
    updated: results.filter((item) => item.action === 'updated').length,
    unchanged: results.filter((item) => item.action === 'unchanged').length,
  }

  return c.json({
    ok: true,
    dry_run: dryRun,
    ...counts,
    results,
  })
})

async function previewJournalSync(
  db: D1Database,
  userId: string,
  input: {
    relativePath?: string
    folderPath: string | null
    syncKey?: string
    title: string
    content: string
  },
): Promise<JournalSyncResultItem> {
  let folderId: string | null = null
  let folderMissing = false
  if (input.folderPath) {
    const segments = input.folderPath.split('/').map((s) => s.trim()).filter(Boolean)
    let parentId: string | null = null
    for (const name of segments) {
      const row: { id: string } | null = await db.prepare(
        `SELECT id FROM folders
          WHERE user_id = ?1 AND parent_id IS ?2 AND lower(name) = lower(?3) AND deleted_at IS NULL
          LIMIT 1`,
      ).bind(userId, parentId, name).first<{ id: string }>()
      if (!row) {
        folderMissing = true
        break
      }
      parentId = row.id
    }
    if (!folderMissing) folderId = parentId
  }

  const targetId = input.syncKey
    ? await deterministicId(`note:${userId}:${input.syncKey.trim().toLowerCase()}`)
    : await deterministicId(`note:${userId}:${folderId ?? 'root'}:${input.title.toLowerCase()}`)

  const hash = await sha256Hex(input.content)
  const byId = await db.prepare(
    `SELECT id, title, folder_id, content_hash, rev, deleted_at FROM notes
      WHERE id = ?1 AND user_id = ?2`,
  ).bind(targetId, userId).first<{
    id: string
    title: string
    folder_id: string | null
    content_hash: string
    rev: number
    deleted_at: number | null
  }>()

  let existing = byId && byId.deleted_at === null ? byId : null
  if (!existing && !folderMissing) {
    existing = await db.prepare(
      `SELECT id, title, folder_id, content_hash, rev, deleted_at FROM notes
        WHERE user_id = ?1 AND folder_id IS ?2 AND lower(title) = lower(?3) AND deleted_at IS NULL
        ORDER BY updated_at DESC LIMIT 1`,
    ).bind(userId, folderId, input.title).first<{
      id: string
      title: string
      folder_id: string | null
      content_hash: string
      rev: number
      deleted_at: number | null
    }>()
  }

  const unchanged = Boolean(
    existing
    && !folderMissing
    && existing.content_hash === hash
    && existing.title === input.title
    && existing.folder_id === folderId,
  )

  return {
    ...(input.relativePath ? { relative_path: input.relativePath } : {}),
    sync_key: input.syncKey ?? targetId,
    folder_path: input.folderPath,
    title: input.title,
    note_id: existing?.id ?? targetId,
    action: existing ? (unchanged ? 'unchanged' : 'updated') : 'created',
    ...(existing ? { rev: existing.rev } : {}),
    dry_run: true,
  }
}
