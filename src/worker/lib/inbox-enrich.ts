import type { Env } from '../env'
import { getMeta, setMeta } from '../db/metadata'
import { DATABASE_STATE_KEY } from '../db/schema'
import { editMcpNote, trashMcpNote, type McpWriteContext } from '../mcp/writes'
import {
  bareUrlCapture,
  deriveCaptureTitle,
  enrichPdfContent,
  enrichUrlContent,
  extractCaptureUrl,
  isBareUrlCapture,
  isPdfUrl,
  normalizeUrlKey,
  withSourceFooter,
} from './capture-enrich'

/**
 * CKCZ-17: backfill URL-only captures that landed in `00 Inbox` before the
 * capture route enriched server-side. The cron is deliberately tiny: one
 * small daily batch, a hard daily cap, and no audio fetches (Whisper is left
 * to the manual capture path). Deduplication runs first and costs only D1
 * reads, so a pile of duplicate links is cleaned up without extra jina calls.
 */

export const INBOX_ENRICH_DAILY_META_KEY = 'inbox-enrich:last_cron_day'
export const INBOX_ENRICH_DAILY_LIMIT = 5

const INBOX_FOLDER_NAME = '00 inbox'
const INBOX_CANDIDATE_SCAN_LIMIT = 50
const INBOX_CANDIDATE_MAX_CHARS = 4096

export interface InboxEnrichSummary {
  /** Notes whose body was replaced with a real jina body. */
  processed: number
  /** Duplicate notes moved to the trash. */
  trashed: number
  /** Candidates whose fetch or write failed. */
  failed: number
  /** True when the daily run already happened. */
  limited: boolean
}

interface InboxCandidateRow {
  id: string
  title: string
  content: string
  rev: number
  created_at: number
}

interface CaptureDuplicateRow {
  id: string
  title: string
  content: string
  rev: number
  created_at: number
  folder_id: string | null
}

const EMPTY_SUMMARY: InboxEnrichSummary = { processed: 0, trashed: 0, failed: 0, limited: false }

/**
 * Cron entry. Runs once per UTC day, enriching at most `max` (capped by the
 * daily limit) URL-only notes per account. The manual capture route is not
 * affected by this cap.
 */
export async function runInboxEnrich(
  env: Env,
  executionCtx: ExecutionContext,
  max: number = INBOX_ENRICH_DAILY_LIMIT,
): Promise<InboxEnrichSummary> {
  const requested = Math.trunc(max)
  const budget = Math.min(INBOX_ENRICH_DAILY_LIMIT, Math.max(0, Number.isFinite(requested) ? requested : 0))
  if (budget === 0) return EMPTY_SUMMARY

  const today = new Date().toISOString().slice(0, 10)
  if ((await getMeta(env.DB, INBOX_ENRICH_DAILY_META_KEY)) === today) {
    return { ...EMPTY_SUMMARY, limited: true }
  }

  let ftsEnabled = false
  try {
    const raw = await getMeta(env.DB, DATABASE_STATE_KEY)
    if (raw) ftsEnabled = (JSON.parse(raw) as { ftsEnabled?: boolean })?.ftsEnabled === true
  } catch {
    ftsEnabled = false
  }

  const { results: users } = await env.DB.prepare(
    `SELECT DISTINCT user_id FROM folders
      WHERE deleted_at IS NULL AND lower(name) = ?1`,
  ).bind(INBOX_FOLDER_NAME).all<{ user_id: string }>()

  const total: InboxEnrichSummary = { ...EMPTY_SUMMARY }
  for (const { user_id } of users) {
    const remaining = budget - total.processed
    if (remaining <= 0) break
    const context: McpWriteContext = { env, userId: user_id, ftsEnabled, executionCtx }
    const summary = await enrichUserInbox(context, remaining)
    total.processed += summary.processed
    total.trashed += summary.trashed
    total.failed += summary.failed
  }

  // Set the marker even when nothing matched, so a quiet day costs one D1
  // read per scheduler tick instead of rescanning every Inbox.
  await setMeta(env.DB, INBOX_ENRICH_DAILY_META_KEY, today)
  return total
}

async function enrichUserInbox(
  context: McpWriteContext,
  max: number,
): Promise<InboxEnrichSummary> {
  const summary: InboxEnrichSummary = { ...EMPTY_SUMMARY }
  const folderId = await findInboxFolderId(context.env.DB, context.userId)
  if (!folderId) return summary

  const { results } = await context.env.DB.prepare(
    `SELECT id, title, content, rev, created_at FROM notes
      WHERE user_id = ?1 AND folder_id = ?2 AND deleted_at IS NULL AND is_archived = 0
        AND instr(content, 'Markdown Content:') = 0
        AND length(content) <= ?3
      ORDER BY created_at ASC, id ASC LIMIT ?4`,
  ).bind(context.userId, folderId, INBOX_CANDIDATE_MAX_CHARS, INBOX_CANDIDATE_SCAN_LIMIT)
    .all<InboxCandidateRow>()

  // Group URL-only notes by normalized URL. Inside the Inbox we keep the
  // oldest copy and trash the rest before spending any jina calls.
  const groups = new Map<string, Array<{ row: InboxCandidateRow; url: string }>>()
  for (const row of results) {
    const url = bareUrlCapture(row.content)
    if (!url) continue
    const key = normalizeUrlKey(url)
    const group = groups.get(key)
    if (group) group.push({ row, url })
    else groups.set(key, [{ row, url }])
  }

  const toEnrich: Array<{ row: InboxCandidateRow; url: string }> = []
  for (const group of groups.values()) {
    group.sort((a, b) => a.row.created_at - b.row.created_at || a.row.id.localeCompare(b.row.id))
    const [keeper, ...duplicates] = group
    if (!keeper) continue
    for (const duplicate of duplicates) {
      if (await trashDuplicate(context, duplicate.row)) summary.trashed++
    }
    toEnrich.push(keeper)
  }

  for (const { row, url } of toEnrich) {
    if (summary.processed >= max) break
    // A richer copy of the same URL already lives elsewhere (usually a note
    // moved to 02 Papers / 05 Resources): keep that one, trash this inbox stub.
    const duplicates = await findCaptureDuplicates(context, url, row.id)
    if (duplicates.some((duplicate) => isRicherCapture(duplicate))) {
      if (await trashDuplicate(context, row)) summary.trashed++
      continue
    }

    const enriched = isPdfUrl(url)
      ? await enrichPdfContent(url, { apiKey: context.env.JINA_API_KEY })
      : await enrichUrlContent(url, { apiKey: context.env.JINA_API_KEY })
    if (!enriched.enriched) {
      summary.failed++
      continue
    }

    const nextContent = withSourceFooter(enriched.content, url)
    if (nextContent.trim().length <= row.content.trim().length) {
      summary.failed++
      continue
    }
    const nextTitle = shouldReplaceTitle(row.title, url)
      ? deriveCaptureTitle(enriched.content, url)
      : row.title

    try {
      await editMcpNote(context, {
        operationId: `inbox-enrich-${row.id}-${Date.now()}`,
        noteId: row.id,
        expectedRev: row.rev,
        operation: 'replace_all',
        text: nextContent,
        title: nextTitle,
      })
      summary.processed++
    } catch (error) {
      summary.failed++
      console.warn(`[inbox-enrich] write failed for ${row.id}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  return summary
}

export async function findInboxFolderId(db: D1Database, userId: string): Promise<string | null> {
  const row = await db.prepare(
    `SELECT id FROM folders
      WHERE user_id = ?1 AND deleted_at IS NULL AND lower(name) = ?2
      ORDER BY position ASC LIMIT 1`,
  ).bind(userId, INBOX_FOLDER_NAME).first<{ id: string }>()
  return row?.id ?? null
}

async function findCaptureDuplicates(
  context: McpWriteContext,
  url: string,
  excludeId: string,
): Promise<CaptureDuplicateRow[]> {
  const { results } = await context.env.DB.prepare(
    `SELECT id, title, content, rev, created_at, folder_id FROM notes
      WHERE user_id = ?1 AND id <> ?2 AND deleted_at IS NULL AND instr(content, ?3) > 0`,
  ).bind(context.userId, excludeId, url).all<CaptureDuplicateRow>()
  const key = normalizeUrlKey(url)
  return results.filter((row) => {
    const candidate = extractCaptureUrl(row.content)
    return candidate !== null && normalizeUrlKey(candidate) === key
  })
}

function isRicherCapture(duplicate: CaptureDuplicateRow): boolean {
  // Any copy that is no longer a bare URL carries a body (or at least a
  // deliberate annotation), so it wins over the Inbox stub.
  return !isBareUrlCapture(duplicate.content)
}

async function trashDuplicate(context: McpWriteContext, row: InboxCandidateRow): Promise<boolean> {
  try {
    await trashMcpNote(context, {
      operationId: `inbox-dedup-${row.id}-${Date.now()}`,
      noteId: row.id,
      expectedRev: row.rev,
    })
    return true
  } catch (error) {
    console.warn(`[inbox-enrich] dedup trash failed for ${row.id}: ${error instanceof Error ? error.message : String(error)}`)
    return false
  }
}

function shouldReplaceTitle(title: string, url: string): boolean {
  const trimmed = title.trim()
  if (!trimmed) return true
  if (/^https?:\/\//i.test(trimmed)) return true
  // Old URL-only captures derived the title from the first 80 URL chars.
  return trimmed.length >= 20 && url.startsWith(trimmed)
}
