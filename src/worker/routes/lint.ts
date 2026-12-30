import { Hono } from 'hono'
import type { AppBindings, Env } from '../env'
import { ApiError } from '../lib/errors'
import { JSON_BODY_LIMITS, readJson } from '../lib/request'
import { getMcpPreferences } from '../mcp/settings'
import { createMcpNote, ensureFolderPath, type McpWriteContext } from '../mcp/writes'
import { FTS_NOTE_MATCH_SQL } from '../db/fts'
import { getMeta, setMeta } from '../db/metadata'
import { LINK_TARGET_SUBQUERY } from '../db/writes'
import { aiBudgetDayUTC, getAiBudgetCap, getAiBudgetUsage } from '../lib/ai-budget'
import { getSearchBudgetCap, getSearchBudgetUsage, getSyncPollUsage } from '../lib/search-budget'
import { DATABASE_STATE_KEY } from '../db/schema'
import { extractWikiLinks, normalizeLinkKey } from '@shared/markdown-utils'
import { isStaleVerification, parseWikiMarkers, type WikiTrust } from '../lib/wiki-markers'
import { resolveCaptureUserId } from './capture'
import { notifyLintComplete } from './push'
import { getPushTriggers } from '../lib/push-trigger-settings'
import { toKstDayAndMinutes } from '../lib/kst-time'

export const lintRoutes = new Hono<AppBindings>()

export const DISTILL_MARKER = '> status: distilled'
export const DISTILL_SOURCE_MARKER = 'Markdown Content:'
const DEPRECATED_MARKER = '> status: deprecated'
const LINT_BROKEN_MIN_CAPTURE_CHARS = 800
const LINT_DAILY_META_KEY = 'lint:last_cron_day'
const LINT_REPORT_TITLE_PREFIX = 'LLM Wiki Lint Report'
const LINT_REPORT_TITLE_LIKE = `${LINT_REPORT_TITLE_PREFIX}%`
const LINT_LOGS_FOLDER_NAME = '98 Logs'
// Markers live in the note head (see wiki-markers.ts), so a short head slice is
// all the trust scan ever reads — giant notes are never pulled in full.
const TRUST_HEAD_CHARS = 700
const TRUST_STALE_SAMPLE = 15
// Retention for daily lint reports (they are snapshots, not knowledge): only
// the exact `LLM Wiki Lint Report — YYYY-MM-DD` titles inside the last 7 KST
// calendar days (today included) stay. The title decides, never the folder —
// a report moved out of 98 Logs is still a report, and a non-lint note inside
// 98 Logs is never touched.
const LINT_REPORT_RETENTION_DAYS = 7
const LINT_REPORT_TITLE_PATTERN = /^LLM Wiki Lint Report — (\d{4}-\d{2}-\d{2})$/
// LIKE prefilter for the prune scan; the `_` wildcards match any character,
// so the regex above stays the authority on what actually gets pruned.
const LINT_REPORT_PRUNE_TITLE_LIKE = 'LLM Wiki Lint Report — ____-__-__'
// One small soft-delete batch per cron run keeps the maintenance tick far
// below the D1 write/subrequest limits; steady state only prunes the 1-2
// reports a day that fall out of the window.
const LINT_REPORT_PRUNE_BATCH = 20
const LINT_REPORT_PRUNE_SCAN_LIMIT = 200

export interface TrustSummary {
  human_reviewed: number
  machine_confirmed: number
  unverified: number
  reports_excluded: number
}

export interface StaleVerification {
  note_id: string
  title: string
  verified_at: string
  updated_at: number
}

/** One deprecated note whose `superseded_by` points somewhere problematic. */
export interface DeprecatedLinkIssue {
  note_id: string
  title: string
  /** Raw `superseded_by` target title as written in the marker. */
  target: string
}

/** A replacement cycle, e.g. A → B → A; `nodes` are the titles in the loop. */
export interface DeprecatedCycle {
  nodes: string[]
}

/** A multi-hop replacement chain, e.g. A → B → C; the last node is current. */
export interface DeprecatedChain {
  note_id: string
  title: string
  path: string[]
}

export interface DeprecatedSummary {
  total: number
  broken: DeprecatedLinkIssue[]
  self_loops: DeprecatedLinkIssue[]
  cycles: DeprecatedCycle[]
  chains: DeprecatedChain[]
}

/** One `> edge:` relation whose target title matches no note (issue #32). */
export interface BrokenEdgeIssue {
  note_id: string
  title: string
  type: string
  target: string
}

export interface EdgeSummary {
  total: number
  broken: BrokenEdgeIssue[]
}

export interface LintReport {
  generated_at: number
  total_notes: number
  total_words: number
  uncategorized: number
  by_folder: Array<{ folder_id: string; folder_name: string; note_count: number }>
  pending_distill: Array<{ note_id: string; title: string; length: number }>
  broken_notes: Array<{ note_id: string; title: string; excerpt: string }>
  orphan_notes: Array<{ note_id: string; title: string; updated_at: number }>
  unresolved_links: number
  unresolved_top: Array<{ title: string; count: number }>
  trust: TrustSummary
  trust_stale: StaleVerification[]
  trust_stale_total: number
  deprecated: DeprecatedSummary
  edges: EdgeSummary
  ai_budget: { day: string; used: number; cap: number; remaining: number }
  search_budget: { day: string; used: number; cap: number; remaining: number }
  sync_polls: { day: string; count: number }
}

// SQL-driven health check for the wiki (no LLM calls). The manual route and
// the daily cron both compute the same report; saving it as a note is opt-in.
export async function lintWiki(db: D1Database, userId: string): Promise<LintReport> {
  const day = aiBudgetDayUTC()
  // Report notes are derived snapshots of the same gaps, so orphan and
  // unresolved counts skip them; including them would count yesterday's
  // findings again and make the backlog look like it is growing.
  const [counts, folderRows, pending, broken, orphans, unresolved, unresolvedTop] = await Promise.all([
    db.prepare(
      `SELECT COUNT(*) AS n, COALESCE(SUM(word_count), 0) AS words FROM notes
        WHERE user_id = ?1 AND deleted_at IS NULL`,
    ).bind(userId).first<{ n: number; words: number }>(),
    db.prepare(
      `SELECT f.id, f.name, COUNT(n.id) AS note_count
         FROM folders f LEFT JOIN notes n
           ON n.folder_id = f.id AND n.user_id = f.user_id AND n.deleted_at IS NULL
        WHERE f.user_id = ?1 AND f.deleted_at IS NULL
        GROUP BY f.id ORDER BY f.position ASC, f.name COLLATE NOCASE ASC`,
    ).bind(userId).all<{ id: string; name: string; note_count: number }>(),
    db.prepare(
      `SELECT id, title, length(content) AS len, instr(content, ?4) AS pos FROM notes
        WHERE user_id = ?1 AND deleted_at IS NULL
          AND length(content) > ?2 AND instr(content, ?3) = 0
          AND instr(content, ?4) > 0
        ORDER BY created_at ASC LIMIT 25`,
    ).bind(userId, LINT_BROKEN_MIN_CAPTURE_CHARS, DISTILL_MARKER, DISTILL_SOURCE_MARKER)
      .all<{ id: string; title: string; len: number; pos: number }>(),
    db.prepare(
      `SELECT id, title, excerpt FROM notes
        WHERE user_id = ?1 AND deleted_at IS NULL AND is_archived = 0
          AND (content LIKE 'Report GitHub Issue%'
            OR content LIKE 'Error:%'
            OR content LIKE 'Application error%'
            OR (length(content) < ?2 AND instr(content, ?3) > 0))
        ORDER BY updated_at DESC LIMIT 25`,
    ).bind(userId, LINT_BROKEN_MIN_CAPTURE_CHARS, DISTILL_SOURCE_MARKER)
      .all<{ id: string; title: string; excerpt: string }>(),
    db.prepare(
      `SELECT n.id, n.title, n.updated_at FROM notes n
        WHERE n.user_id = ?1 AND n.deleted_at IS NULL AND n.is_archived = 0
          AND n.title NOT LIKE ?2
          AND NOT EXISTS (
            SELECT 1 FROM links l WHERE l.user_id = n.user_id
              AND (l.source_note_id = n.id OR l.target_note_id = n.id))
        ORDER BY n.updated_at DESC LIMIT 50`,
    ).bind(userId, LINT_REPORT_TITLE_LIKE).all<{ id: string; title: string; updated_at: number }>(),
    db.prepare(
      `SELECT COUNT(*) AS n FROM links l JOIN notes s ON s.id = l.source_note_id
        WHERE l.user_id = ?1 AND l.target_note_id IS NULL AND s.title NOT LIKE ?2`,
    ).bind(userId, LINT_REPORT_TITLE_LIKE).first<{ n: number }>(),
    db.prepare(
      `SELECT l.target_title AS title, COUNT(*) AS n FROM links l JOIN notes s ON s.id = l.source_note_id
        WHERE l.user_id = ?1 AND l.target_note_id IS NULL AND s.title NOT LIKE ?2
        GROUP BY l.target_key ORDER BY n DESC, l.target_title COLLATE NOCASE ASC LIMIT 20`,
    ).bind(userId, LINT_REPORT_TITLE_LIKE).all<{ title: string; n: number }>(),
  ])

  const [budgetUsed, budgetCap, searchUsed, searchCap, syncPolls, trust, deprecated, edges] = await Promise.all([
    getAiBudgetUsage(db, userId, day),
    getAiBudgetCap(db),
    getSearchBudgetUsage(db, userId, day),
    getSearchBudgetCap(db),
    getSyncPollUsage(db, userId, day),
    scanTrust(db, userId),
    scanDeprecated(db, userId),
    scanEdges(db, userId),
  ])

  return {
    generated_at: Date.now(),
    total_notes: counts?.n ?? 0,
    total_words: counts?.words ?? 0,
    uncategorized: await db.prepare(
      `SELECT COUNT(*) AS n FROM notes WHERE user_id = ?1 AND deleted_at IS NULL AND folder_id IS NULL`,
    ).bind(userId).first<{ n: number }>().then((row) => row?.n ?? 0),
    by_folder: folderRows.results.map((row) => ({
      folder_id: row.id,
      folder_name: row.name,
      note_count: row.note_count,
    })),
    pending_distill: pending.results.map((row) => ({
      note_id: row.id,
      title: row.title,
      length: pendingDistillLength(row.len, row.pos),
    })),
    broken_notes: broken.results.map((row) => ({
      note_id: row.id,
      title: row.title,
      excerpt: row.excerpt?.slice(0, 140) ?? '',
    })),
    orphan_notes: orphans.results.map((row) => ({
      note_id: row.id,
      title: row.title,
      updated_at: row.updated_at,
    })),
    unresolved_links: unresolved?.n ?? 0,
    unresolved_top: unresolvedTop.results.map((row) => ({ title: row.title, count: row.n })),
    trust: trust.summary,
    trust_stale: trust.stale,
    trust_stale_total: trust.staleTotal,
    deprecated,
    edges,
    ai_budget: {
      day,
      used: budgetUsed,
      cap: budgetCap,
      remaining: Math.max(0, budgetCap - budgetUsed),
    },
    search_budget: {
      day,
      used: searchUsed,
      cap: searchCap,
      remaining: Math.max(0, searchCap - searchUsed),
    },
    sync_polls: { day, count: syncPolls },
  }
}

// Upper bound on deprecated notes analysed per lint run. A curated wiki keeps
// a handful; the cap just stops one pathological account from turning the
// report (and the cycle walk) into an unbounded job. `total` counts only the
// scanned rows, so beyond it the number reads low — same bounded-scan
// compromise the trust sample makes.
const DEPRECATED_SCAN_LIMIT = 200

// Same bounded-scan compromise as the deprecated scan, for `> edge:` relations.
const EDGE_SCAN_LIMIT = 200
// Broken edge targets are a sample: the count line stays honest, the list stops.
const BROKEN_EDGE_SAMPLE = 25

interface DeprecatedScanRow {
  id: string
  title: string
  head: string
}

interface ChainNode {
  id: string
  title: string
  deprecated: boolean
  /** `normalizeLinkKey` of the superseded_by target; null when none/parseable-failed. */
  targetKey: string | null
  /** Raw target title as written, for report display. */
  target: string | null
}

/**
 * Deprecation-chain audit for the lint report (issue #31): counts
 * `> status: deprecated` notes and checks every `> superseded_by` target with
 * plain SQL + the shared wiki-markers parser — no LLM. Finds broken targets
 * (no note carries that title), self-replacements, cycles (A → B → A) and
 * multi-hop chains (A → B → C, reported from the chain head with the final
 * note as the current-node hint). The SQL `instr` prefilter keeps the common
 * zero-deprecated wiki at one cheap title scan; the parser still confirms each
 * row so fenced marker examples never count.
 */
export async function scanDeprecated(db: D1Database, userId: string): Promise<DeprecatedSummary> {
  const [titles, candidates] = await Promise.all([
    db.prepare(
      `SELECT id, title FROM notes WHERE user_id = ?1 AND deleted_at IS NULL`,
    ).bind(userId).all<{ id: string; title: string }>(),
    db.prepare(
      `SELECT id, title, substr(content, 1, ?2) AS head FROM notes
        WHERE user_id = ?1 AND deleted_at IS NULL
          AND title NOT LIKE ?3
          AND instr(substr(content, 1, ?2), ?4) > 0
        ORDER BY updated_at DESC LIMIT ?5`,
    ).bind(userId, TRUST_HEAD_CHARS, LINT_REPORT_TITLE_LIKE, DEPRECATED_MARKER, DEPRECATED_SCAN_LIMIT)
      .all<DeprecatedScanRow>(),
  ])

  // Every note becomes a potential chain node keyed by its normalized title;
  // deprecated candidates are overlaid with their superseded_by edge below.
  const nodes = new Map<string, ChainNode>()
  for (const row of titles.results) {
    const key = normalizeLinkKey(row.title)
    if (key && !nodes.has(key)) nodes.set(key, { id: row.id, title: row.title, deprecated: false, targetKey: null, target: null })
  }

  const summary: DeprecatedSummary = { total: 0, broken: [], self_loops: [], cycles: [], chains: [] }
  for (const row of candidates.results) {
    const markers = parseWikiMarkers(row.head)
    if (!markers.deprecated) continue
    summary.total++
    const selfKey = normalizeLinkKey(row.title)
    const node = nodes.get(selfKey)
    const target = markers.supersededBy
    if (!target) continue
    if (node) {
      node.deprecated = true
      node.target = target
      node.targetKey = normalizeLinkKey(target)
    }
    if (!selfKey || normalizeLinkKey(target) === selfKey) {
      summary.self_loops.push({ note_id: row.id, title: row.title, target })
      continue
    }
    if (!nodes.has(normalizeLinkKey(target))) {
      summary.broken.push({ note_id: row.id, title: row.title, target })
    }
  }

  walkChains(nodes, summary)
  return summary
}

const EDGE_MARKER_PREFIX = '> edge:'

/**
 * Epistemic-edge audit for the lint report (issue #32): counts the `> edge:`
 * relations the wiki declares and lists targets no note carries. Plain SQL +
 * the shared parser — no LLM. The `instr` prefilter keeps a wiki without
 * edges at one cheap head scan; totals beyond the scan cap read low, the
 * broken list is a bounded sample, mirroring the deprecated scan.
 */
export async function scanEdges(db: D1Database, userId: string): Promise<EdgeSummary> {
  const [titles, candidates] = await Promise.all([
    db.prepare(
      `SELECT title FROM notes WHERE user_id = ?1 AND deleted_at IS NULL`,
    ).bind(userId).all<{ title: string }>(),
    db.prepare(
      `SELECT id, title, substr(content, 1, ?2) AS head FROM notes
        WHERE user_id = ?1 AND deleted_at IS NULL
          AND title NOT LIKE ?3
          AND instr(substr(content, 1, ?2), ?4) > 0
        ORDER BY updated_at DESC LIMIT ?5`,
    ).bind(userId, TRUST_HEAD_CHARS, LINT_REPORT_TITLE_LIKE, EDGE_MARKER_PREFIX, EDGE_SCAN_LIMIT)
      .all<{ id: string; title: string; head: string }>(),
  ])
  const known = new Set<string>()
  for (const row of titles.results) {
    const key = normalizeLinkKey(row.title)
    if (key) known.add(key)
  }

  const summary: EdgeSummary = { total: 0, broken: [] }
  for (const row of candidates.results) {
    for (const edge of parseWikiMarkers(row.head).edges) {
      summary.total++
      const targetKey = normalizeLinkKey(edge.target)
      if (targetKey && !known.has(targetKey) && summary.broken.length < BROKEN_EDGE_SAMPLE) {
        summary.broken.push({ note_id: row.id, title: row.title, type: edge.type, target: edge.target })
      }
    }
  }
  return summary
}

/**
 * Walks the superseded_by graph of confirmed deprecated notes. Cycle walks run
 * from every node and are deduplicated by their node set; chain walks start
 * only at chain heads (nodes nobody points at) so A → B → C is reported once,
 * from A, not again as B → C. Chains are flagged from two hops up and end at
 * the first note that is either current (not deprecated) or has no further
 * target — that last node is the "final current note" hint.
 */
function walkChains(nodes: Map<string, ChainNode>, summary: DeprecatedSummary): void {
  const startKey = (node: ChainNode): string => normalizeLinkKey(node.title)
  const targeted = new Set<string>()
  for (const node of nodes.values()) {
    if (node.deprecated && node.targetKey && nodes.has(node.targetKey)) targeted.add(node.targetKey)
  }

  const cycleSeen = new Set<string>()
  for (const node of nodes.values()) {
    if (!node.deprecated || !node.targetKey) continue
    if (node.targetKey === startKey(node) || !nodes.has(node.targetKey)) continue

    const path: ChainNode[] = [node]
    const seen = new Set<string>([startKey(node)])
    let end: 'normal' | 'cycle' | 'broken' = 'normal'
    let current = node
    for (;;) {
      const next = current.targetKey ? nodes.get(current.targetKey) : undefined
      if (!next) {
        end = current.targetKey ? 'broken' : 'normal'
        break
      }
      const nextKey = startKey(next)
      if (nextKey === startKey(current) || seen.has(nextKey)) {
        end = 'cycle'
        break
      }
      path.push(next)
      seen.add(nextKey)
      if (next.deprecated && next.targetKey && next.targetKey !== nextKey) {
        current = next
        continue
      }
      break
    }

    if (end === 'cycle') {
      const signature = [...seen].sort().join('\n')
      if (!cycleSeen.has(signature)) {
        cycleSeen.add(signature)
        summary.cycles.push({ nodes: path.map((n) => n.title) })
      }
      continue
    }
    if (end === 'normal' && path.length >= 3 && !targeted.has(startKey(node))) {
      summary.chains.push({ note_id: node.id, title: node.title, path: path.map((n) => n.title) })
    }
  }
}

const TRUST_SUMMARY_KEY: Record<WikiTrust, keyof Omit<TrustSummary, 'reports_excluded'>> = {
  'human-reviewed': 'human_reviewed',
  'machine-confirmed': 'machine_confirmed',
  unverified: 'unverified',
}

interface TrustScanRow {
  id: string
  title: string
  updated_at: number
  head: string
}

/**
 * Trust/freshness aggregation for the lint report (issue #30). Reads only a
 * short head slice per note and classifies it with the shared wiki-markers
 * parser — still SQL-only, no LLM. Notes without any marker count as
 * `unverified`, and the lint report notes themselves are excluded so the
 * report never out-ranks the wiki it describes. Stale verifications
 * (`verified_at` older than the note's last edit day) are listed as a bounded
 * sample with a full count.
 */
export async function scanTrust(
  db: D1Database,
  userId: string,
): Promise<{ summary: TrustSummary; stale: StaleVerification[]; staleTotal: number }> {
  const { results } = await db.prepare(
    `SELECT id, title, updated_at, substr(content, 1, ?2) AS head FROM notes
      WHERE user_id = ?1 AND deleted_at IS NULL
      ORDER BY updated_at DESC`,
  ).bind(userId, TRUST_HEAD_CHARS).all<TrustScanRow>()

  const summary: TrustSummary = { human_reviewed: 0, machine_confirmed: 0, unverified: 0, reports_excluded: 0 }
  const stale: StaleVerification[] = []
  let staleTotal = 0
  for (const row of results) {
    if (row.title.startsWith(LINT_REPORT_TITLE_PREFIX)) {
      summary.reports_excluded++
      continue
    }
    const markers = parseWikiMarkers(row.head)
    summary[TRUST_SUMMARY_KEY[markers.trust]]++
    if (markers.verifiedAt && isStaleVerification(markers.verifiedAt, row.updated_at)) {
      staleTotal++
      if (stale.length < TRUST_STALE_SAMPLE) {
        stale.push({ note_id: row.id, title: row.title, verified_at: markers.verifiedAt, updated_at: row.updated_at })
      }
    }
  }
  return { summary, stale, staleTotal }
}

// Manual health-check endpoint: same authentication as /api/capture.
lintRoutes.post('/', async (c) => {
  const userId = await resolveCaptureUserId(c)
  if (!userId) throw ApiError.unauthenticated()

  const body = await readJson<{
    dry_run?: boolean
    save?: boolean
    folder_id?: string | null
  }>(c, JSON_BODY_LIMITS.small)

  const report = await lintWiki(c.env.DB, userId)

  let saved: { id: string; title: string; url: string } | null = null
  if (!body.dry_run && body.save) {
    const preferences = await getMcpPreferences(c.env.DB, userId)
    if (!preferences.writeEnabled) throw ApiError.forbidden('MCP writes are disabled in Inkstone settings')
    try {
      const writer: McpWriteContext = {
        env: c.env,
        userId,
        ftsEnabled: c.get('database').ftsEnabled,
        executionCtx: c.executionCtx as ExecutionContext,
      }
      const note = await createMcpNote(writer, {
        operationId: `lint-${Date.now()}-${userId}`,
        title: renderReportTitle(report),
        content: renderReportMarkdown(report),
        folderId: body.folder_id ?? await ensureLintLogsFolderId(writer),
      })
      const origin = new URL(c.req.url).origin
      saved = { id: note.id, title: note.title, url: `${origin}/n/${note.id}` }
    } catch (error) {
      console.warn(`[lint] save failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  return c.json({ report, saved, dryRun: Boolean(body.dry_run) })
})

/**
 * Cron entry: produce a daily lint report note per account (One account — One
 * note per UTC day). Cheap to run (SQL only), so it piggybacks on the hourly
 * scheduler but self-caps to once a day via app_meta.
 */
export async function runWikiLint(
  env: Env,
  executionCtx: ExecutionContext,
): Promise<{ reports: number; limited: boolean; pruned: number }> {
  const today = new Date().toISOString().slice(0, 10)
  if ((await getMeta(env.DB, LINT_DAILY_META_KEY)) === today) return { reports: 0, limited: true, pruned: 0 }

  let ftsEnabled = false
  try {
    const raw = await getMeta(env.DB, DATABASE_STATE_KEY)
    if (raw) ftsEnabled = (JSON.parse(raw) as { ftsEnabled?: boolean })?.ftsEnabled === true
  } catch {
    ftsEnabled = false
  }

  const { results: users } = await env.DB.prepare(
    `SELECT DISTINCT user_id FROM notes WHERE deleted_at IS NULL`,
  ).all<{ user_id: string }>()

  let reports = 0
  let pruned = 0
  for (const { user_id } of users) {
    const report = await lintWiki(env.DB, user_id)
    if (!report.total_notes) continue
    try {
      const context: McpWriteContext = { env, userId: user_id, ftsEnabled, executionCtx }
      const note = await createMcpNote(context, {
        operationId: `lint-${today}-${user_id}`,
        title: renderReportTitle(report),
        content: renderReportMarkdown(report),
        folderId: await ensureLintLogsFolderId(context),
      })
      reports++
      try {
        if ((await getPushTriggers(env.DB, user_id)).lint) {
          await notifyLintComplete(env.DB, env, user_id, note.id, note.title)
        }
      } catch (error) {
        console.warn(`[lint] push notify failed for ${user_id}: ${error instanceof Error ? error.message : String(error)}`)
      }
    } catch (error) {
      console.warn(`[lint] cron report failed for ${user_id}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  // Same daily pass drops reports that fell out of the 7-day window. A prune
  // failure must not fail (or un-mark) the report run, so it is warn-only.
  try {
    pruned = (await pruneExpiredLintReports(env.DB, { ftsEnabled })).pruned
  } catch (error) {
    console.warn(`[lint] report prune failed: ${error instanceof Error ? error.message : String(error)}`)
  }
  await setMeta(env.DB, LINT_DAILY_META_KEY, today)
  return { reports, limited: false, pruned }
}

/** Oldest KST calendar day retention keeps: `today_KST - 6 days`. */
export function lintReportCutoffDate(now: number): string {
  return toKstDayAndMinutes(new Date(now - (LINT_REPORT_RETENTION_DAYS - 1) * 86_400_000)).day
}

/**
 * Retention test for one note title: only exact `LLM Wiki Lint Report —
 * YYYY-MM-DD` titles older than `cutoffDate` qualify. ISO dates sort
 * lexicographically, so a plain string compare covers both ends — reports on
 * the cutoff day and future-dated titles (malformed or not) are never pruned.
 */
export function isExpiredLintReportTitle(title: string, cutoffDate: string): boolean {
  const match = LINT_REPORT_TITLE_PATTERN.exec(title)
  return match !== null && match[1]! < cutoffDate
}

/** Reports soft-deleted by one prune pass. */
export interface LintReportPruneResult {
  pruned: number
}

interface LintReportPruneCandidate {
  id: string
  user_id: string
  title: string
  rev: number
  updated_at: number
}

/**
 * 7-day retention for lint reports, run from the daily cron. One bounded
 * batch per call soft-deletes the expired titles with the exact MCP
 * trash-note write path (`trashMcpNote`): deleted_at/updated_at/rev+1 under a
 * rev guard, source links removed, inbound links re-resolved (nulling
 * target_note_id for the dead report), `notes_fts` freed when FTS is on, the
 * AI search rows (`ai_note_embeddings`, `ai_index_queue`) dropped, and a
 * `changes` row for sync. Nothing matches → one read, zero writes.
 */
export async function pruneExpiredLintReports(
  db: D1Database,
  options: { ftsEnabled?: boolean; now?: number; batch?: number } = {},
): Promise<LintReportPruneResult> {
  const now = options.now ?? Date.now()
  const cutoffDate = lintReportCutoffDate(now)
  const batch = Math.max(1, Math.min(LINT_REPORT_PRUNE_SCAN_LIMIT, Math.trunc(options.batch ?? LINT_REPORT_PRUNE_BATCH)))
  const { results } = await db.prepare(
    `SELECT id, user_id, title, rev, updated_at FROM notes
      WHERE deleted_at IS NULL AND title LIKE ?1
      ORDER BY title ASC LIMIT ?2`,
  ).bind(LINT_REPORT_PRUNE_TITLE_LIKE, LINT_REPORT_PRUNE_SCAN_LIMIT)
    .all<LintReportPruneCandidate>()

  const targets = results
    .filter((row) => isExpiredLintReportTitle(row.title, cutoffDate))
    .slice(0, batch)
  if (!targets.length) return { pruned: 0 }

  let pruned = 0
  for (const row of targets) {
    const deleted = await softDeleteLintReport(db, row, options.ftsEnabled === true, now)
    if (deleted) pruned++
  }
  return { pruned }
}

/** One soft-delete batch in the `trashMcpNote` shape; true when the note row moved to the trash. */
async function softDeleteLintReport(
  db: D1Database,
  row: LintReportPruneCandidate,
  ftsEnabled: boolean,
  now: number,
): Promise<boolean> {
  const at = Math.max(now, row.updated_at + 1)
  const nextRev = row.rev + 1
  const guard = `EXISTS (SELECT 1 FROM notes
    WHERE id = ?1 AND user_id = ?2 AND rev = ?3 AND deleted_at IS NOT NULL)`
  const statements: D1PreparedStatement[] = [
    db.prepare(
      `UPDATE notes SET deleted_at = ?1, updated_at = ?1, rev = ?2
        WHERE id = ?3 AND user_id = ?4 AND rev = ?5 AND deleted_at IS NULL`,
    ).bind(at, nextRev, row.id, row.user_id, row.rev),
    db.prepare(
      `DELETE FROM links WHERE source_note_id = ?1 AND ${shiftSqlPlaceholders(guard, 1)}`,
    ).bind(row.id, row.id, row.user_id, nextRev),
    db.prepare(
      `UPDATE links SET target_note_id = ${LINK_TARGET_SUBQUERY}
        WHERE target_note_id = ?1 AND user_id = ?2 AND ${shiftSqlPlaceholders(guard, 2)}`,
    ).bind(row.id, row.user_id, row.id, row.user_id, nextRev),
  ]
  if (ftsEnabled) {
    statements.push(
      db.prepare(
        `DELETE FROM notes_fts WHERE ${FTS_NOTE_MATCH_SQL} AND note_id = ?1 AND ${shiftSqlPlaceholders(guard, 1)}`,
      ).bind(row.id, row.id, row.user_id, nextRev),
    )
  }
  statements.push(
    db.prepare(
      `DELETE FROM ai_note_embeddings WHERE user_id = ?1 AND note_id = ?2 AND ${shiftSqlPlaceholders(guard, 2)}`,
    ).bind(row.user_id, row.id, row.id, row.user_id, nextRev),
    db.prepare(
      `DELETE FROM ai_index_queue WHERE user_id = ?1 AND note_id = ?2 AND ${shiftSqlPlaceholders(guard, 2)}`,
    ).bind(row.user_id, row.id, row.id, row.user_id, nextRev),
    db.prepare(
      `INSERT INTO changes (user_id, entity, entity_id, op, at)
       SELECT ?1, 'note', ?2, 'upsert', ?3 WHERE ${shiftSqlPlaceholders(guard, 3)}`,
    ).bind(row.user_id, row.id, at, row.id, row.user_id, nextRev),
  )
  const [updated] = await db.batch(statements)
  return Boolean(updated?.meta.changes)
}

// CKCZ-49: a title containing `|` or a newline cannot survive the wikilink
// parser, so linking it would create an unresolved link and a broken list
// line. Only titles that round-trip become links; the rest are flattened.
function reportLink(title: string): string {
  const value = title.trim()
  if (!value) return '_(제목 없음)_'
  const links = extractWikiLinks(`[[${value}]]`)
  return links.length === 1 && links[0]!.key === normalizeLinkKey(value) ? `[[${value}]]` : oneLine(value)
}

function oneLine(text: string): string {
  return text.replace(/\s*\n+\s*/g, ' ').trim()
}

export function renderReportMarkdown(report: LintReport): string {
  const date = new Date(report.generated_at).toISOString().slice(0, 10)
  const lines = [
    `# LLM Wiki Lint Report`,
    '',
    '> status: lint',
    '',
    `- 실행 날짜: ${date}`,
    `- 총 노트: ${report.total_notes} (약 ${report.total_words}단어, 미분류 ${report.uncategorized}건)`,
  ]
  if (report.by_folder.length) {
    lines.push(`- 폴더별 노트 수: ${report.by_folder.map((f) => `**${f.folder_name}** ${f.note_count}`).join(' / ')}`)
  }

  lines.push('', `## 미처리 raw 캡처 (distill 후보) — ${report.pending_distill.length}건`)
  if (report.pending_distill.length) {
    lines.push('', ...report.pending_distill.map((n) => `- ${reportLink(n.title)} (${n.length}자)`))
  }

  lines.push('', `## 의심 노트 (broken/short capture) — ${report.broken_notes.length}건`)
  if (report.broken_notes.length) {
    lines.push('', ...report.broken_notes.map((n) => `- ${reportLink(n.title)} — ${oneLine(n.excerpt)}`))
  }

  lines.push('', `## 고아 노트 (위키링크 없음) — ${report.orphan_notes.length}건`)
  if (report.orphan_notes.length) {
    lines.push('', ...report.orphan_notes.map((n) => `- ${reportLink(n.title)}`))
  }

  lines.push('', `## 미해결 위키링크 — ${report.unresolved_links}건`)
  if (report.unresolved_top.length) {
    // These targets are unresolved by definition, so they stay plain text.
    lines.push('', ...report.unresolved_top.map((l) => `- ${oneLine(l.title) || '_(제목 없음)_'} ×${l.count}`))
  }

  const trust = report.trust
  lines.push(
    '',
    `## 신뢰 등급 (trust) — human-reviewed ${trust.human_reviewed} / machine-confirmed ${trust.machine_confirmed} / unverified ${trust.unverified}`,
  )
  lines.push(`- 마커 없는 노트는 unverified로 집계하며, lint 보고서 ${trust.reports_excluded}건은 제외합니다.`)

  lines.push('', `## 오래된 검증 (verified_at < updated_at) — ${report.trust_stale_total}건`)
  if (report.trust_stale.length) {
    lines.push('', ...report.trust_stale.map((n) => `- ${reportLink(n.title)} — verified_at ${n.verified_at}`))
  }

  const dep = report.deprecated
  lines.push('', `## 폐기·대체 체인 (deprecated) — ${dep.total}건`)
  lines.push(`- deprecated 노트는 재-distill 대상에서 제외되며, 대체 노트로 안내됩니다.`)
  if (dep.broken.length) {
    // Broken targets have no note behind them, so they stay plain text like
    // the unresolved-link backlog above.
    lines.push('', `### 깨진 대체 대상 (superseded_by) — ${dep.broken.length}건`)
    lines.push('', ...dep.broken.map((n) => `- ${reportLink(n.title)} → 대상 없음: ${oneLine(n.target)}`))
  }
  if (dep.self_loops.length) {
    lines.push('', `### 자기 자신 대체 — ${dep.self_loops.length}건`)
    lines.push('', ...dep.self_loops.map((n) => `- ${reportLink(n.title)} → 자기 자신`))
  }
  if (dep.cycles.length) {
    lines.push('', `### 순환 대체 체인 — ${dep.cycles.length}건`)
    lines.push('', ...dep.cycles.map((c) => `- ${c.nodes.map((t) => reportLink(t)).join(' → ')} → ${c.nodes[0] ? reportLink(c.nodes[0]) : ''}`))
  }
  if (dep.chains.length) {
    lines.push('', `### 다단계 대체 체인 — ${dep.chains.length}건`)
    lines.push('', ...dep.chains.map((c) => `- ${c.path.map((t) => reportLink(t)).join(' → ')} (최종 현행: ${c.path.at(-1) ? reportLink(c.path.at(-1)!) : ''})`))
  }

  if (report.edges.broken.length) {
    // Broken edge targets have no note behind them, so they stay plain text
    // like the unresolved-link backlog above.
    lines.push('', `## 깨진 엣지 대상 (edge) — ${report.edges.broken.length}건 (전체 엣지 ${report.edges.total})`)
    lines.push('', ...report.edges.broken.map((n) => `- ${reportLink(n.title)} — ${n.type} → 대상 없음: ${oneLine(n.target)}`))
  }

  lines.push('', `## AI 예산 사용량 (Workers AI, ${report.ai_budget.day} UTC)`)
  lines.push('', `- 오늘 사용: ${report.ai_budget.used}/${report.ai_budget.cap}회 (잔여 ${report.ai_budget.remaining}회)`)
  lines.push('', `## 검색 호출량 (D1 읽기, ${report.search_budget.day} UTC)`)
  lines.push('', `- 오늘 사용: ${report.search_budget.used}/${report.search_budget.cap}회 (잔여 ${report.search_budget.remaining}회)`)
  lines.push('', `## 동기화 폴링 횟수 (D1 읽기, ${report.sync_polls.day} UTC)`)
  lines.push('', `- 오늘 폴링: ${report.sync_polls.count}회 (집계 중단: 폴링마다 D1 쓰기를 하지 않도록 변경, 이전 기록만 남음)`)
  return lines.join('\n')
}

function renderReportTitle(report: LintReport): string {
  return `LLM Wiki Lint Report — ${new Date(report.generated_at).toISOString().slice(0, 10)}`
}

// Lint reports are daily snapshots, so they live in their own top-level folder
// instead of piling up next to fresh captures in `00 Inbox`. Reuse the folder
// when it already exists; create it on first save through the same find-or-create
// path MCP folder writes use (case-insensitive name, position after siblings).
export async function ensureLintLogsFolderId(context: McpWriteContext): Promise<string | null> {
  return ensureFolderPath(context, LINT_LOGS_FOLDER_NAME)
}

/**
 * CKCZ-31: length of the raw-capture body after the `Markdown Content:`
 * marker, computed from SQL `length()`/`instr()` so lint never pulls full
 * note contents (giant table notes included) just to measure them. Off by
 * surrounding whitespace vs the old trimmed measure — display-only.
 */
export function pendingDistillLength(totalLen: number, markerPos: number): number {
  if (!Number.isFinite(totalLen) || totalLen <= 0) return 0
  const start = markerPos > 0 ? markerPos - 1 + DISTILL_SOURCE_MARKER.length : 0
  return Math.max(0, Math.trunc(totalLen) - start)
}

/** Re-numbers a statement's `?N` placeholders, same convention as trash writes. */
function shiftSqlPlaceholders(sql: string, offset: number): string {
  return sql.replace(/\?(\d+)/g, (_match, value: string) => `?${Number(value) + offset}`)
}
