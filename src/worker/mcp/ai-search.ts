
import { segmentCJK, toPlainText } from '@shared/markdown-utils'
import { truncateText } from '@shared/text-utils'
import type { RelatedNote, SuggestedTag } from '@shared/types'
import { getMeta, selectQueueUsersRoundRobin, setMeta } from '../db/metadata'
import { noteAccessSql } from '../db/shared'
import type { Env } from '../env'
import { tryConsumeAiBudgetCall } from '../lib/ai-budget'
import {
  collectExcludedTags,
  escapeLikePattern,
  extractContentKeywords,
  normalizeTagCandidate,
} from './semantic-tags'

export const AI_EMBEDDING_MODEL = '@cf/baai/bge-m3'
const AI_EMBEDDING_DIMS = 1024
const EMBED_TEXT_MAX_CHARS = 4_000

export const MAX_SEMANTIC_VECTORS = 2_000
const SEMANTIC_TOP_K = 40
const DRAIN_USERS_PER_RUN = 10
const DRAIN_PER_USER = 25
const AI_DRAIN_CURSOR_META_KEY = 'ai-index-drain-user-v1'
const ENQUEUE_CHUNK = 200
export const RRF_K = 60

// Vectorize reads drop the 2,000-row D1 BLOB scan for one ANN query. topK is
// pushed to the 100 cap with `returnMetadata: "none"` because only `user_id`
// is pre-filtered in the index: tags/folder/starred/archived are re-checked
// during D1 hydration, and a narrow tag filter would otherwise lose every hit
// inside a small topK slice (issue #39 review, "topK headroom").
export const VECTORIZE_TOP_K = 100
const VECTORIZE_DELETE_BATCH = 1_000

interface VectorizeCandidateMatch {
  id: string
  score: number
}

export type AiIndexKind = 'embed' | 'delete'

export interface AiSearchStatus {
  available: boolean
  enabled: boolean
  model: string
  indexedCount: number
  pendingCount: number
  reason: 'no_ai_binding' | null
}

export interface SemanticSearchHit {
  id: string
  title: string
  excerpt: string
  rev: number
  updatedAt: number
  score: number
}

interface QueueRow {
  note_id: string
  kind: AiIndexKind
  created_at: number
}

export interface SemanticFilters {
  tags?: string[]
  folder?: string
  starred?: boolean
  archived?: boolean
}

export function isAiSearchAvailable(env: Env): boolean {
  return Boolean(env.AI)
}

export async function getAiSearchStatus(
  db: D1Database,
  env: Env,
  userId: string,
): Promise<AiSearchStatus> {
  const [enabled, indexed, pending] = await Promise.all([
    isAiSearchEnabled(db, userId),
    db.prepare(`SELECT COUNT(*) AS n FROM ai_note_embeddings WHERE user_id = ?1`)
      .bind(userId).first<{ n: number }>(),
    db.prepare(`SELECT COUNT(*) AS n FROM ai_index_queue WHERE user_id = ?1`)
      .bind(userId).first<{ n: number }>(),
  ])
  return {
    available: isAiSearchAvailable(env),
    enabled,
    model: AI_EMBEDDING_MODEL,
    indexedCount: indexed?.n ?? 0,
    pendingCount: pending?.n ?? 0,
    reason: isAiSearchAvailable(env) ? null : 'no_ai_binding',
  }
}

export async function setAiSearchEnabled(
  db: D1Database,
  userId: string,
  enabled: boolean,
): Promise<void> {
  await setMeta(db, aiSearchPrefKey(userId), enabled ? '1' : '0')
}

export async function isAiSearchEnabled(db: D1Database, userId: string): Promise<boolean> {
  return await getMeta(db, aiSearchPrefKey(userId)) === '1'
}




function aiSearchPrefKey(userId: string): string {
  return `ai-search-enabled:${userId}`
}


export async function enqueueNoteIndex(
  db: D1Database,
  userId: string,
  noteId: string,
  kind: AiIndexKind,
  now = Date.now(),
): Promise<void> {
  await noteIndexQueueStatement(db, userId, noteId, kind, now).run()
}

export function noteIndexQueueStatement(
  db: D1Database,
  userId: string,
  noteId: string,
  kind: AiIndexKind,
  now = Date.now(),
): D1PreparedStatement {
  const guard = kind === 'embed'
    ? ` WHERE EXISTS (SELECT 1 FROM app_meta WHERE key = ?5 AND value = '1')`
    : ` WHERE ${aiDeleteNeededSql('?1', '?2')}`
  const statement = db.prepare(
    `INSERT OR REPLACE INTO ai_index_queue (user_id, note_id, kind, created_at)
     SELECT ?1, ?2, ?3,
       MAX(?4, COALESCE((SELECT created_at + 1 FROM ai_index_queue
         WHERE user_id = ?1 AND note_id = ?2), ?4))${guard}`,
  )
  return kind === 'embed'
    ? statement.bind(userId, noteId, kind, now, aiSearchPrefKey(userId))
    : statement.bind(userId, noteId, kind, now)
}


export function embedTextUnchanged(
  previous: { title: string; content: string },
  next: { title: string; content: string },
): boolean {
  const key = (note: { title: string; content: string }) =>
    `${note.title}\n${note.content}`.slice(0, EMBED_TEXT_MAX_CHARS)
  return key(previous) === key(next)
}

export function aiDeleteNeededSql(userId: string, noteId: string): string {
  return `(EXISTS (SELECT 1 FROM ai_note_embeddings
    WHERE user_id = ${userId} AND note_id = ${noteId})
    OR EXISTS (SELECT 1 FROM ai_index_queue
      WHERE user_id = ${userId} AND note_id = ${noteId}))`
}

export async function enqueueAllNotesForIndex(
  db: D1Database,
  userId: string,
  now = Date.now(),
): Promise<number> {
  const boundary = await db.prepare(
    `SELECT MAX(id) AS id FROM notes WHERE user_id = ?1 AND deleted_at IS NULL`,
  ).bind(userId).first<{ id: string | null }>()
  const lastId = boundary?.id
  if (!lastId) return 0

  let cursor = ''
  let enqueued = 0
  while (cursor < lastId) {
    const { results } = await db.prepare(
      `SELECT id FROM notes
        WHERE user_id = ?1 AND deleted_at IS NULL AND id > ?2 AND id <= ?3
        ORDER BY id ASC LIMIT ?4`,
    ).bind(userId, cursor, lastId, ENQUEUE_CHUNK).all<{ id: string }>()
    if (!results.length) break

    const statements = results.map(({ id }) => db.prepare(
      `INSERT OR REPLACE INTO ai_index_queue (user_id, note_id, kind, created_at)
       SELECT ?1, ?2, 'embed',
         MAX(?3, COALESCE((SELECT created_at + 1 FROM ai_index_queue
           WHERE user_id = ?1 AND note_id = ?2), ?3))`,
    ).bind(userId, id, now))
    await db.batch(statements)
    enqueued += results.length
    cursor = results[results.length - 1]!.id
  }
  return enqueued
}

export async function clearAiIndex(env: Env, db: D1Database, userId: string): Promise<number> {
  // Collect the note_ids BEFORE any D1 delete: the embedding rows are the only
  // record of which vectors to remove from the index.
  const noteIds: string[] = []
  let cursor = ''
  for (;;) {
    const { results } = await db.prepare(
      `SELECT note_id FROM ai_note_embeddings
        WHERE user_id = ?1 AND note_id > ?2
        ORDER BY note_id ASC LIMIT ?3`,
    ).bind(userId, cursor, VECTORIZE_DELETE_BATCH).all<{ note_id: string }>()
    if (!results.length) break
    for (const row of results) noteIds.push(row.note_id)
    if (results.length < VECTORIZE_DELETE_BATCH) break
    cursor = results[results.length - 1]!.note_id
  }
  await deleteVectorsFromVectorize(env, noteIds)
  await db.batch([
    db.prepare(`DELETE FROM ai_note_embeddings WHERE user_id = ?1`).bind(userId),
    db.prepare(`DELETE FROM ai_index_queue WHERE user_id = ?1`).bind(userId),
  ])
  clearAdhocNoteVectorsForUser(userId)
  return noteIds.length
}


export async function drainAiIndexQueue(env: Env, max: number): Promise<{ processed: number }> {
  if (!env.AI) return { processed: 0 }
  const budget = Math.max(0, Math.trunc(max))
  if (!Number.isFinite(budget) || budget === 0) return { processed: 0 }
  let processed = 0
  const users = await selectQueueUsersRoundRobin(
    env.DB,
    'ai_index_queue',
    AI_DRAIN_CURSOR_META_KEY,
    Math.min(DRAIN_USERS_PER_RUN, Math.ceil(budget / DRAIN_PER_USER)),
  )
  for (const user_id of users) {
    if (processed >= budget) break
    if (!await isAiSearchEnabled(env.DB, user_id)) {

      await env.DB.prepare(`DELETE FROM ai_index_queue WHERE user_id = ?1`).bind(user_id).run()
      continue
    }
    processed += await drainUserQueue(env, user_id, Math.min(budget - processed, DRAIN_PER_USER))
  }
  return { processed }
}

async function drainUserQueue(env: Env, userId: string, max: number): Promise<number> {
  const { results } = await env.DB.prepare(
    `SELECT note_id, kind, created_at FROM ai_index_queue
      WHERE user_id = ?1 ORDER BY created_at ASC LIMIT ?2`,
  ).bind(userId, max).all<QueueRow>()
  let done = 0
  for (const item of results) {
    try {
      await processQueueItem(env, userId, item)
      done++
    } catch (error) {
      console.warn('[inkstone] AI index drain paused:', error instanceof Error ? error.message : error)
      break
    }
  }
  return done
}

async function processQueueItem(env: Env, userId: string, item: QueueRow): Promise<void> {
  const db = env.DB
  const ai = env.AI
  if (!ai) return
  const queueGuard = `EXISTS (SELECT 1 FROM ai_index_queue
    WHERE user_id = ?3 AND note_id = ?4 AND kind = ?5 AND created_at = ?6)`
  const insertQueueGuard = `EXISTS (SELECT 1 FROM ai_index_queue
    WHERE user_id = ?6 AND note_id = ?7 AND kind = ?8 AND created_at = ?9)`
  if (item.kind === 'delete') {
    await db.batch([
      db.prepare(
        `DELETE FROM ai_note_embeddings
          WHERE user_id = ?1 AND note_id = ?2 AND ${queueGuard}`,
      ).bind(userId, item.note_id, userId, item.note_id, item.kind, item.created_at),
      db.prepare(
        `DELETE FROM ai_index_queue
          WHERE user_id = ?1 AND note_id = ?2 AND kind = ?3 AND created_at = ?4`,
      ).bind(userId, item.note_id, item.kind, item.created_at),
    ])
    await deleteVectorsFromVectorize(env, [item.note_id])
    return
  }
  const note = await db.prepare(
    `SELECT title, content FROM notes
      WHERE id = ?1 AND user_id = ?2 AND deleted_at IS NULL`,
  ).bind(item.note_id, userId).first<{ title: string; content: string }>()
  if (!note) {
    await db.batch([
      db.prepare(
        `DELETE FROM ai_note_embeddings
          WHERE user_id = ?1 AND note_id = ?2 AND ${queueGuard}`,
      ).bind(userId, item.note_id, userId, item.note_id, item.kind, item.created_at),
      db.prepare(
        `DELETE FROM ai_index_queue
          WHERE user_id = ?1 AND note_id = ?2 AND kind = ?3 AND created_at = ?4`,
      ).bind(userId, item.note_id, item.kind, item.created_at),
    ])
    await deleteVectorsFromVectorize(env, [item.note_id])
    return
  }
  const text = `${note.title}\n${note.content}`.slice(0, EMBED_TEXT_MAX_CHARS)
  const vector = await embedText(ai, text)
  await db.batch([
    db.prepare(
      `INSERT INTO ai_note_embeddings (user_id, note_id, model, vector, indexed_at)
       SELECT ?1, ?2, ?3, ?4, ?5 WHERE ${insertQueueGuard}
       ON CONFLICT(user_id, note_id) DO UPDATE SET
         vector = excluded.vector, indexed_at = excluded.indexed_at`,
    ).bind(
      userId,
      item.note_id,
      AI_EMBEDDING_MODEL,
      encodeVector(vector),
      Date.now(),
      userId,
      item.note_id,
      item.kind,
      item.created_at,
    ),
    db.prepare(
      `DELETE FROM ai_index_queue
        WHERE user_id = ?1 AND note_id = ?2 AND kind = ?3 AND created_at = ?4`,
    ).bind(userId, item.note_id, item.kind, item.created_at),
  ])
  await syncNoteVectorToVectorize(env, userId, item.note_id, vector)
}


const SEMANTIC_HYDRATE_CANDIDATES = SEMANTIC_TOP_K * 2


export const SEMANTIC_CACHE_IDLE_TTL_MS = 5 * 60_000
export const SEMANTIC_CACHE_MAX_ENTRIES = 4
export const SEMANTIC_CACHE_MAX_BYTES = 24 * 1024 * 1024

export const SEMANTIC_CACHE_DELTA_ROWS = 200

interface SemanticCandidate {
  id: string
  vector: Float32Array
  indexedAt: number
}

interface SemanticCandidateEntry {
  candidates: SemanticCandidate[]
  version: number
  usedAt: number
  bytes: number
}

interface SemanticVectorRow {
  note_id: string
  vector: ArrayBuffer
  indexed_at: number
}

interface SemanticNoteRow {
  id: string
  title: string
  excerpt: string
  rev: number
  updated_at: number
}

const semanticCandidateCache = new Map<string, SemanticCandidateEntry>()

const ADHOC_VECTOR_CACHE_MAX_ENTRIES = 32

interface AdhocNoteVectorEntry {
  text: string
  vector: Float32Array
  cachedAt: number
}

const adhocNoteVectorCache = new Map<string, AdhocNoteVectorEntry>()

function adhocVectorCacheKey(userId: string, noteId: string): string {
  return `${userId}\u0000${noteId}`
}

function readAdhocNoteVectorCache(
  userId: string,
  noteId: string,
  text: string,
  now = Date.now(),
): Float32Array | null {
  const key = adhocVectorCacheKey(userId, noteId)
  const cached = adhocNoteVectorCache.get(key)
  if (!cached) return null
  if (now - cached.cachedAt > SEMANTIC_CACHE_IDLE_TTL_MS || cached.text !== text) {
    adhocNoteVectorCache.delete(key)
    return null
  }
  adhocNoteVectorCache.delete(key)
  adhocNoteVectorCache.set(key, cached)
  return cached.vector
}

function writeAdhocNoteVectorCache(
  userId: string,
  noteId: string,
  text: string,
  vector: Float32Array,
  now = Date.now(),
): void {
  const key = adhocVectorCacheKey(userId, noteId)
  adhocNoteVectorCache.delete(key)
  adhocNoteVectorCache.set(key, { text, vector, cachedAt: now })
  for (const [entryKey, entry] of adhocNoteVectorCache) {
    if (entryKey !== key && now - entry.cachedAt > SEMANTIC_CACHE_IDLE_TTL_MS) {
      adhocNoteVectorCache.delete(entryKey)
    }
  }
  while (adhocNoteVectorCache.size > ADHOC_VECTOR_CACHE_MAX_ENTRIES) {
    const oldest = adhocNoteVectorCache.keys().next().value
    if (oldest === undefined) break
    adhocNoteVectorCache.delete(oldest)
  }
}

function clearAdhocNoteVectorsForUser(userId: string): void {
  const prefix = `${userId}\u0000`
  for (const key of [...adhocNoteVectorCache.keys()]) {
    if (key.startsWith(prefix)) adhocNoteVectorCache.delete(key)
  }
}


export function clearSemanticCandidateCache(): void {
  semanticCandidateCache.clear()
  adhocNoteVectorCache.clear()
}


export function semanticCacheKey(userId: string, filters: SemanticFilters): string {
  const tags = [...new Set((filters.tags ?? []).map((tag) => tag.toLowerCase()))].sort()
  const shape = [tags, filters.folder ?? null, filters.starred ?? null, filters.archived ?? null]
  return `${userId}\u0000${JSON.stringify(shape)}`
}


// ---------------------------------------------------------------------------
// Vectorize bridge (issue #39). D1 `ai_note_embeddings` stays the source of
// truth: reads hydrate through D1 and fall back to it on any Vectorize
// failure, writes keep the D1 row as the reseed source, and clears delete the
// Vectorize copies from that D1 id list.
// ---------------------------------------------------------------------------

/**
 * Every `user_id` whose vectors the caller may see: their own embeddings plus
 * the owners of folders shared with them, the same access domain the D1
 * vector query and `noteAccessSql` hydration enforce.
 */
export async function semanticVectorizeUserIds(db: D1Database, userId: string): Promise<string[]> {
  const { results } = await db
    .prepare(
      `SELECT fs.owner_user_id AS owner_user_id FROM folder_shares fs
        JOIN folders sf ON sf.id = fs.folder_id AND sf.deleted_at IS NULL AND sf.user_id = fs.owner_user_id
       WHERE fs.grantee_user_id = ?1`,
    )
    .bind(userId)
    .all<{ owner_user_id: string }>()
  return [userId, ...new Set(results.map((row) => row.owner_user_id))]
}

/**
 * One ANN query for the caller's candidate shortlist. Returns null when no
 * Vectorize binding is configured (callers then use the D1 cosine path) and
 * throws on Vectorize errors (callers catch and fall back). Metadata is not
 * returned: only ids and cosine scores are needed for hydration.
 */
async function queryVectorizeCandidates(
  env: Env,
  db: D1Database,
  userId: string,
  queryVector: Float32Array,
  topK: number,
): Promise<VectorizeCandidateMatch[] | null> {
  const vectorize = env.VECTORIZE
  if (!vectorize) return null
  const allowedUserIds = await semanticVectorizeUserIds(db, userId)
  const { matches } = await vectorize.query(queryVector, {
    topK,
    filter: { user_id: { $in: allowedUserIds } },
    returnMetadata: 'none',
  })
  return matches.map((match) => ({ id: match.id, score: match.score }))
}

/**
 * Best-effort Vectorize upsert for one freshly embedded note. Never throws:
 * the D1 embedding row was already written and stays the reseed source, so a
 * failed upsert must not fail (and re-block) the queue drain. Returns whether
 * the upsert reached the index.
 */
export async function syncNoteVectorToVectorize(
  env: Env,
  userId: string,
  noteId: string,
  vector: Float32Array,
): Promise<boolean> {
  const vectorize = env.VECTORIZE
  if (!vectorize) return false
  try {
    await vectorize.upsert([{ id: noteId, values: vector, metadata: { user_id: userId } }])
    return true
  } catch (error) {
    console.warn('[inkstone] Vectorize upsert failed; keeping D1 embedding for reseed:', error instanceof Error ? error.message : error)
    return false
  }
}

/**
 * Best-effort Vectorize deleteByIds in batches of at most 1,000 ids (the
 * Workers API upsert/delete cap). Never throws: a failed batch leaves stale
 * vectors that D1 hydration filters out, and the documented
 * `delete-vectors-by-metadata-filter` repair removes them.
 */
export async function deleteVectorsFromVectorize(
  env: Env,
  noteIds: readonly string[],
): Promise<number> {
  const vectorize = env.VECTORIZE
  if (!vectorize || !noteIds.length) return 0
  let deleted = 0
  for (let offset = 0; offset < noteIds.length; offset += VECTORIZE_DELETE_BATCH) {
    const batch = [...noteIds.slice(offset, offset + VECTORIZE_DELETE_BATCH)]
    try {
      await vectorize.deleteByIds(batch)
      deleted += batch.length
    } catch (error) {
      console.warn('[inkstone] Vectorize delete failed; D1 rows stay the source of truth:', error instanceof Error ? error.message : error)
    }
  }
  return deleted
}


export async function searchSemanticNotes(
  env: Env,
  db: D1Database,
  userId: string,
  query: string,
  filters: SemanticFilters,
): Promise<SemanticSearchHit[] | null> {
  if (!env.AI || !await isAiSearchEnabled(db, userId)) return null
  const queryVector = await embedText(env.AI, query)
  const vectorizeHits = await searchSemanticNotesVectorize(env, db, userId, queryVector, filters)
  if (vectorizeHits) return vectorizeHits
  return searchSemanticNotesD1(db, userId, queryVector, filters)
}

/**
 * Vectorize read path. Returns null — never throws — when the D1 cosine path
 * must run instead: no binding, an empty candidate slice (a zero-hit index
 * means vectors are missing for this access domain, e.g. before the one-time
 * backfill or while a queue drain is still catching up), or a Vectorize
 * error, which is warned about here so callers keep one code shape.
 */
async function searchSemanticNotesVectorize(
  env: Env,
  db: D1Database,
  userId: string,
  queryVector: Float32Array,
  filters: SemanticFilters,
): Promise<SemanticSearchHit[] | null> {
  let matches: VectorizeCandidateMatch[]
  try {
    const candidates = await queryVectorizeCandidates(env, db, userId, queryVector, VECTORIZE_TOP_K)
    if (!candidates?.length) return null
    matches = candidates
  } catch (error) {
    console.warn('[inkstone] Vectorize semantic search failed; falling back to D1:', error instanceof Error ? error.message : error)
    return null
  }

  // Hydrate every match, not just the first 80: tags/folder/starred/archived
  // are re-checked per note here, so the D1 hydration itself is the filter.
  const notes = await hydrateSemanticNotes(db, userId, matches.map((match) => match.id), filters)
  const byId = new Map(notes.map((note) => [note.id, note]))

  const hits: SemanticSearchHit[] = []
  for (const match of matches) {
    if (hits.length >= SEMANTIC_TOP_K) break
    const note = byId.get(match.id)
    if (!note) continue
    hits.push({
      id: note.id,
      title: note.title,
      excerpt: note.excerpt,
      rev: note.rev,
      updatedAt: note.updated_at,
      score: match.score,
    })
  }

  return hits.sort((a, b) =>
    b.score - a.score ||
    b.updatedAt - a.updatedAt ||
    a.id.localeCompare(b.id),
  )
}

async function searchSemanticNotesD1(
  db: D1Database,
  userId: string,
  queryVector: Float32Array,
  filters: SemanticFilters,
): Promise<SemanticSearchHit[]> {
  const entry = await loadSemanticCandidates(db, userId, filters)
  if (!entry.candidates.length) return []

  const scored = entry.candidates.map((candidate) => ({
    candidate,
    score: cosineSimilarity(queryVector, candidate.vector),
  }))
  scored.sort((a, b) =>
    b.score - a.score ||
    a.candidate.id.localeCompare(b.candidate.id),
  )

  const shortlist = scored
    .slice(0, SEMANTIC_HYDRATE_CANDIDATES)
    .map(({ candidate }) => candidate.id)
  const notes = await hydrateSemanticNotes(db, userId, shortlist, filters)
  const byId = new Map(notes.map((note) => [note.id, note]))

  const hits: SemanticSearchHit[] = []
  for (const { candidate, score } of scored) {
    if (hits.length >= SEMANTIC_TOP_K) break
    const note = byId.get(candidate.id)
    if (!note) continue
    hits.push({
      id: note.id,
      title: note.title,
      excerpt: note.excerpt,
      rev: note.rev,
      updatedAt: note.updated_at,
      score,
    })
  }

  return hits.sort((a, b) =>
    b.score - a.score ||
    b.updatedAt - a.updatedAt ||
    a.id.localeCompare(b.id),
  )
}


async function loadSemanticCandidates(
  db: D1Database,
  userId: string,
  filters: SemanticFilters,
): Promise<SemanticCandidateEntry> {
  const key = semanticCacheKey(userId, filters)
  const now = Date.now()
  const version = await readSemanticVersion(db, userId)
  const cached = semanticCandidateCache.get(key)
  if (cached) {
    if (cached.version === version) {
      cached.usedAt = now
      touchSemanticCache(key, cached)
      return cached
    }
    if (version > cached.version) {
      const delta = await readSemanticVectorRows(
        db, userId, filters, cached.version, SEMANTIC_CACHE_DELTA_ROWS + 1,
      )
      if (delta.length <= SEMANTIC_CACHE_DELTA_ROWS) {
        const merged = mergeSemanticCandidates(cached, delta, version, now)
        storeSemanticCache(key, merged)
        return merged
      }
    }
  }
  const rows = await readSemanticVectorRows(db, userId, filters, null, MAX_SEMANTIC_VECTORS)
  const entry = buildSemanticCandidateEntry(rows, version, now)
  storeSemanticCache(key, entry)
  return entry
}

async function readSemanticVersion(db: D1Database, userId: string): Promise<number> {
  const row = await db
    .prepare(
      `SELECT MAX(version) AS version FROM (
         SELECT MAX(indexed_at) AS version FROM ai_note_embeddings
          WHERE user_id = ?1
         UNION ALL
         SELECT (
           SELECT MAX(indexed_at) AS version FROM ai_note_embeddings
            WHERE user_id = fs.owner_user_id
         ) AS version
           FROM folder_shares fs
           JOIN folders sf ON sf.id = fs.folder_id AND sf.deleted_at IS NULL AND sf.user_id = fs.owner_user_id
          WHERE fs.grantee_user_id = ?1
       )`,
    )
    .bind(userId)
    .first<{ version: number | null }>()
  return row?.version ?? 0
}


async function readSemanticVectorRows(
  db: D1Database,
  userId: string,
  filters: SemanticFilters,
  since: number | null,
  limit: number,
): Promise<SemanticVectorRow[]> {
  const binds: unknown[] = [userId]


  let where = `(e.user_id = ?1 OR e.user_id IN (
    SELECT fs.owner_user_id FROM folder_shares fs
    JOIN folders sf ON sf.id = fs.folder_id AND sf.deleted_at IS NULL AND sf.user_id = fs.owner_user_id
    WHERE fs.grantee_user_id = ?1))`


  const clause = noteFilterClause('n', filters, 2)
  where += ` AND EXISTS (SELECT 1 FROM notes n
    WHERE n.id = e.note_id AND n.user_id = e.user_id
      AND n.deleted_at IS NULL AND ${noteAccessSql('n', '?1')}${clause.sql})`
  binds.push(...clause.binds)
  if (since !== null) {
    binds.push(since)
    where += ` AND e.indexed_at >= ?${binds.length}`
  }
  binds.push(limit)
  const { results } = await db
    .prepare(
      `SELECT e.note_id, e.vector, e.indexed_at FROM ai_note_embeddings e
        WHERE ${where}
        ORDER BY e.indexed_at DESC
        LIMIT ?${binds.length}`,
    )
    .bind(...binds)
    .all<SemanticVectorRow>()
  return results
}


async function hydrateSemanticNotes(
  db: D1Database,
  userId: string,
  ids: readonly string[],
  filters: SemanticFilters,
): Promise<SemanticNoteRow[]> {
  if (!ids.length) return []

  const clause = noteFilterClause('n', filters, 3)
  const { results } = await db
    .prepare(
      `SELECT n.id, n.title, n.excerpt, n.rev, n.updated_at FROM notes n
        WHERE ${noteAccessSql('n', '?1')} AND n.deleted_at IS NULL
          AND n.id IN (SELECT value FROM json_each(?2))${clause.sql}`,
    )
    .bind(userId, JSON.stringify(ids), ...clause.binds)
    .all<SemanticNoteRow>()
  return results
}

function buildSemanticCandidateEntry(
  rows: readonly SemanticVectorRow[],
  version: number,
  usedAt: number,
): SemanticCandidateEntry {
  const candidates: SemanticCandidate[] = []
  for (const row of rows) {
    candidates.push({
      id: row.note_id,
      vector: decodeVector(row.vector),
      indexedAt: row.indexed_at,
    })
  }
  return { candidates, version, usedAt, bytes: semanticCandidatesBytes(candidates) }
}


function mergeSemanticCandidates(
  cached: SemanticCandidateEntry,
  rows: readonly SemanticVectorRow[],
  version: number,
  usedAt: number,
): SemanticCandidateEntry {
  const byId = new Map(cached.candidates.map((candidate) => [candidate.id, candidate]))
  for (const row of rows) {
    byId.set(row.note_id, {
      id: row.note_id,
      vector: decodeVector(row.vector),
      indexedAt: row.indexed_at,
    })
  }
  const candidates = [...byId.values()]
  candidates.sort((a, b) => b.indexedAt - a.indexedAt || a.id.localeCompare(b.id))
  if (candidates.length > MAX_SEMANTIC_VECTORS) candidates.length = MAX_SEMANTIC_VECTORS
  return {
    candidates,
    version,
    usedAt,
    bytes: semanticCandidatesBytes(candidates),
  }
}

function semanticCandidatesBytes(candidates: readonly SemanticCandidate[]): number {
  let bytes = 0
  for (const candidate of candidates) bytes += candidate.vector.byteLength + candidate.id.length * 2
  return bytes
}

function touchSemanticCache(key: string, entry: SemanticCandidateEntry): void {
  semanticCandidateCache.delete(key)
  semanticCandidateCache.set(key, entry)
}

function storeSemanticCache(key: string, entry: SemanticCandidateEntry): void {
  touchSemanticCache(key, entry)
  pruneSemanticCache(key, entry.usedAt)
}


function pruneSemanticCache(keepKey: string, now: number): void {
  let total = 0
  for (const [key, entry] of semanticCandidateCache) {
    if (now - entry.usedAt > SEMANTIC_CACHE_IDLE_TTL_MS && key !== keepKey) {
      semanticCandidateCache.delete(key)
      continue
    }
    total += entry.bytes
  }
  for (const key of [...semanticCandidateCache.keys()]) {
    if (key === keepKey) continue
    if (semanticCandidateCache.size <= SEMANTIC_CACHE_MAX_ENTRIES && total <= SEMANTIC_CACHE_MAX_BYTES) return
    const entry = semanticCandidateCache.get(key)
    if (!entry) continue
    semanticCandidateCache.delete(key)
    total -= entry.bytes
  }
}

export function semanticCacheStats(): { entries: number; bytes: number } {
  let bytes = 0
  for (const entry of semanticCandidateCache.values()) bytes += entry.bytes
  return { entries: semanticCandidateCache.size, bytes }
}


function noteFilterClause(
  alias: string,
  filters: SemanticFilters,
  start: number,
): { sql: string; binds: unknown[] } {
  const binds: unknown[] = []
  let sql = ''
  if (filters.starred === true) sql += ` AND ${alias}.is_starred = 1`
  if (filters.archived === true) sql += ` AND ${alias}.is_archived = 1`
  else if (filters.archived === false) sql += ` AND ${alias}.is_archived = 0`
  for (const tag of filters.tags ?? []) {
    binds.push(tag)
    sql += ` AND EXISTS (SELECT 1 FROM note_tags nt JOIN tags t ON t.id = nt.tag_id
        WHERE nt.note_id = ${alias}.id AND t.user_id = ${alias}.user_id
          AND t.name = ?${start + binds.length - 1} COLLATE NOCASE)`
  }
  if (filters.folder) {
    binds.push(filters.folder)
    sql += ` AND EXISTS (SELECT 1 FROM folders f WHERE f.id = ${alias}.folder_id
        AND f.name = ?${start + binds.length - 1} COLLATE NOCASE AND f.user_id = ${alias}.user_id)`
  }
  return { sql, binds }
}


export interface FusedHit<T> {
  item: T
  rrf: number
  sources: Set<'lexical' | 'semantic'>
}

export function fuseByRrf<T extends { id: string }>(
  lexical: readonly T[],
  semantic: readonly T[],
  k = RRF_K,
): FusedHit<T>[] {
  const combined = new Map<string, FusedHit<T>>()
  const push = (list: readonly T[], source: 'lexical' | 'semantic') => {
    for (let index = 0; index < list.length; index++) {
      const item = list[index]!
      const key = item.id
      const existing = combined.get(key)
      if (existing) {
        existing.rrf += 1 / (k + index + 1)
        existing.sources.add(source)
      } else {
        combined.set(key, { item, rrf: 1 / (k + index + 1), sources: new Set([source]) })
      }
    }
  }
  push(lexical, 'lexical')
  push(semantic, 'semantic')
  return [...combined.values()].sort((a, b) =>
    b.rrf - a.rrf ||
    b.sources.size - a.sources.size ||
    a.item.id.localeCompare(b.item.id),
  )
}


export async function embedText(ai: NonNullable<Env['AI']>, text: string): Promise<Float32Array> {
  const result = await ai.run(AI_EMBEDDING_MODEL, { text: [text] })
  return extractEmbedding(result)
}


export function extractEmbedding(result: unknown): Float32Array {
  const data = (result as { data?: unknown } | null)?.data
  if (Array.isArray(data)) {
    const first = data[0] as { embedding?: unknown } | unknown[] | undefined
    if (first && typeof first === 'object' && !Array.isArray(first)) {
      const embedding = (first as { embedding?: unknown }).embedding
      if (Array.isArray(embedding)) return Float32Array.from(embedding as number[])
    } else if (Array.isArray(first)) {
      return Float32Array.from(first as number[])
    }
  }
  throw new Error('Unexpected embedding response shape')
}

export function encodeVector(vector: Float32Array): ArrayBuffer {
  return new Float32Array(vector).buffer
}

export function decodeVector(buffer: ArrayBuffer): Float32Array {
  const view = new Float32Array(buffer)
  return view.length === AI_EMBEDDING_DIMS ? view : view.slice(0, AI_EMBEDDING_DIMS)
}

export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  const length = Math.min(a.length, b.length)
  let dot = 0
  let normA = 0
  let normB = 0
  for (let index = 0; index < length; index++) {
    dot += a[index]! * b[index]!
    normA += a[index]! * a[index]!
    normB += b[index]! * b[index]!
  }
  const denominator = Math.sqrt(normA) * Math.sqrt(normB)
  return denominator === 0 ? 0 : dot / denominator
}

export function semanticSnippet(excerpt: string, radius = 90): string {
  const plain = toPlainText(excerpt).replace(/\s+/g, ' ').trim()
  if (!plain) return ''
  return truncateText(plain, radius * 2) + (plain.length > radius * 2 ? '…' : '')
}

export const RELATED_NOTES_DEFAULT_LIMIT = 3
export const RELATED_NOTES_MAX_LIMIT = 10
export const SUGGEST_TAGS_DEFAULT_LIMIT = 5
export const SUGGEST_TAGS_MAX_LIMIT = 10
const RELATED_HYDRATE_MULTIPLIER = 3
const RELATED_FALLBACK_CANDIDATE_LIMIT = 40
const RELATED_FALLBACK_RECENT_LIMIT = 100
const RELATED_FALLBACK_PENDING_LIMIT = 40
const SUGGEST_TAG_SIMILAR_NOTES_LIMIT = 8
const SUGGEST_TAG_MIN_SIMILARITY = 0.2
const USER_TAG_LOOKUP_LIMIT = 100

export interface RelatedNoteInput {
  id: string
  title: string
  content: string
  tags?: readonly string[]
}

export interface SuggestTagsInput {
  noteId?: string
  title: string
  content: string
  existingTags?: readonly string[]
  limit?: number
}

export async function findRelatedNotes(
  env: Env,
  db: D1Database,
  userId: string,
  note: RelatedNoteInput,
  requestedLimit = RELATED_NOTES_DEFAULT_LIMIT,
): Promise<{ related: RelatedNote[]; mode: 'semantic' | 'fallback' }> {
  const limit = Math.max(1, Math.min(RELATED_NOTES_MAX_LIMIT, Math.trunc(requestedLimit) || RELATED_NOTES_DEFAULT_LIMIT))

  if (env.AI && await isAiSearchEnabled(db, userId)) {
    try {
      const sourceVector = await loadOrEmbedNoteVector(env.AI, db, userId, note)
      if (sourceVector) {
        let scored: Array<{ id: string; score: number }>
        try {
          scored = await relatedNotesVectorizeScores(env, db, userId, sourceVector, note.id, limit)
        } catch (error) {
          console.warn('[inkstone] Vectorize related-notes lookup failed; falling back to D1:', error instanceof Error ? error.message : error)
          scored = []
        }
        if (!scored.length) {
          scored = await relatedScoresD1(db, userId, sourceVector, note.id)
        }

        if (scored.length > 0) {
          const shortlist = scored.slice(0, limit * RELATED_HYDRATE_MULTIPLIER).map((item) => item.id)
          const hydrated = await hydrateSemanticNotes(db, userId, shortlist, {})
          const byId = new Map(hydrated.map((row) => [row.id, row]))
          const related: RelatedNote[] = []
          for (const item of scored) {
            if (related.length >= limit) break
            const row = byId.get(item.id)
            if (!row || row.id === note.id) continue
            related.push({
              id: row.id,
              title: row.title,
              excerpt: row.excerpt,
              updatedAt: row.updated_at,
              score: Number(item.score.toFixed(4)),
            })
          }
          if (related.length > 0) {
            related.sort((a, b) => b.score - a.score || b.updatedAt - a.updatedAt || a.id.localeCompare(b.id))
            return { related, mode: 'semantic' }
          }
        }
      }
    } catch (error) {
      console.warn('[inkstone] Related notes semantic lookup failed; falling back:', error instanceof Error ? error.message : error)
    }
  }

  return {
    related: await findRelatedNotesFallback(db, userId, note, limit),
    mode: 'fallback',
  }
}

/**
 * Vectorize scoring for related notes: one ANN query for `limit * 3 + 1`
 * neighbors (the +1 covers the source note itself being indexed and filtered
 * out). Returns null — never throws — when there is no binding or the index
 * holds nothing for this access domain (callers then run the D1 cosine scan);
 * Vectorize errors propagate to the caller's catch, which warns and falls
 * back the same way.
 */
async function relatedNotesVectorizeScores(
  env: Env,
  db: D1Database,
  userId: string,
  sourceVector: Float32Array,
  sourceNoteId: string,
  limit: number,
): Promise<Array<{ id: string; score: number }>> {
  const matches = await queryVectorizeCandidates(
    env, db, userId, sourceVector, limit * RELATED_HYDRATE_MULTIPLIER + 1,
  )
  if (!matches?.length) return []
  return matches
    .filter((match) => match.id !== sourceNoteId && match.score > 0)
    .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
}

/** D1 cosine scoring the Vectorize path mirrors; unchanged behavior. */
async function relatedScoresD1(
  db: D1Database,
  userId: string,
  sourceVector: Float32Array,
  sourceNoteId: string,
): Promise<Array<{ id: string; score: number }>> {
  const entry = await loadSemanticCandidates(db, userId, {})
  return entry.candidates
    .filter((candidate) => candidate.id !== sourceNoteId)
    .map((candidate) => ({
      id: candidate.id,
      score: cosineSimilarity(sourceVector, candidate.vector),
    }))
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
}

async function loadOrEmbedNoteVector(
  ai: NonNullable<Env['AI']>,
  db: D1Database,
  userId: string,
  note: RelatedNoteInput,
): Promise<Float32Array | null> {
  const existing = await db.prepare(
    `SELECT e.vector FROM ai_note_embeddings e
      WHERE e.user_id = ?2 AND e.note_id = ?1
     UNION ALL
     SELECT e.vector FROM folder_shares fs
       JOIN folders sf ON sf.id = fs.folder_id AND sf.deleted_at IS NULL AND sf.user_id = fs.owner_user_id
       JOIN ai_note_embeddings e ON e.user_id = fs.owner_user_id AND e.note_id = ?1
       JOIN notes n ON n.id = e.note_id AND n.user_id = e.user_id
         AND n.folder_id = fs.folder_id AND n.deleted_at IS NULL
      WHERE fs.grantee_user_id = ?2
     LIMIT 1`,
  ).bind(note.id, userId).first<{ vector: ArrayBuffer }>()
  if (existing?.vector) return decodeVector(existing.vector)
  const text = `${note.title}\n${note.content}`.slice(0, EMBED_TEXT_MAX_CHARS)
  if (!text.trim()) return null
  const cached = readAdhocNoteVectorCache(userId, note.id, text)
  if (cached) return cached
  const budget = await tryConsumeAiBudgetCall(db, userId, 'related-notes')
  if (!budget.allowed) return null
  const vector = await embedText(ai, text)
  writeAdhocNoteVectorCache(userId, note.id, text, vector)
  return vector
}

interface RelatedFallbackRow {
  id: string
  title: string
  excerpt: string
  updated_at: number
  shared_tags: number
}

async function findRelatedNotesFallback(
  db: D1Database,
  userId: string,
  note: RelatedNoteInput,
  limit: number,
): Promise<RelatedNote[]> {
  const noteTags = [...new Set((note.tags ?? []).map((tag) => tag.trim().replace(/^#+/, '').toLowerCase()).filter(Boolean))]
  const keywords = extractContentKeywords(note.title, note.content, new Set(), 5).map((kw) => kw.name)
  if (noteTags.length === 0 && keywords.length === 0) return []

  const rowsById = new Map<string, RelatedFallbackRow>()
  const collect = (rows: readonly RelatedFallbackRow[]) => {
    for (const row of rows) {
      if (!rowsById.has(row.id)) rowsById.set(row.id, row)
    }
  }

  if (noteTags.length > 0) {
    collect(await collectTagRelatedCandidates(db, userId, noteTags, note.id))
  }
  if (keywords.length > 0) {
    collect(await collectKeywordRelatedCandidates(db, userId, keywords, note.id))
  }

  const scored: RelatedNote[] = [...rowsById.values()].map((row) => {
    const titleLower = row.title.toLowerCase()
    const excerptLower = row.excerpt.toLowerCase()
    let keywordScore = 0
    for (const keyword of keywords) {
      if (titleLower.includes(keyword)) keywordScore += 2
      else if (excerptLower.includes(keyword)) keywordScore += 1
    }
    const rawScore = (row.shared_tags ?? 0) * 3 + keywordScore
    const maxPossible = Math.max(1, noteTags.length * 3 + keywords.length * 2)
    return {
      id: row.id,
      title: row.title,
      excerpt: row.excerpt,
      updatedAt: row.updated_at,
      score: Number(Math.min(1, rawScore / maxPossible).toFixed(4)),
    }
  })

  return scored
    .sort((a, b) => b.score - a.score || b.updatedAt - a.updatedAt || a.id.localeCompare(b.id))
    .slice(0, limit)
}

async function collectTagRelatedCandidates(
  db: D1Database,
  userId: string,
  noteTags: readonly string[],
  excludeNoteId: string,
): Promise<RelatedFallbackRow[]> {
  const { results } = await db
    .prepare(
      `WITH matched_tags(id, user_id) AS (
         SELECT t.id, t.user_id FROM tags t
          WHERE t.user_id = ?1 AND t.name COLLATE NOCASE IN (SELECT value FROM json_each(?2))
         UNION
         SELECT t.id, t.user_id FROM folder_shares fs
           JOIN folders sf ON sf.id = fs.folder_id AND sf.deleted_at IS NULL AND sf.user_id = fs.owner_user_id
           JOIN tags t ON t.user_id = fs.owner_user_id AND t.name COLLATE NOCASE IN (SELECT value FROM json_each(?2))
          WHERE fs.grantee_user_id = ?1
       )
       SELECT n.id, n.title, n.excerpt, n.updated_at, COUNT(*) AS shared_tags
       FROM matched_tags mt
       CROSS JOIN note_tags nt
       CROSS JOIN notes n
       WHERE nt.tag_id = mt.id
         AND n.id = nt.note_id
         AND n.user_id = mt.user_id
         AND n.deleted_at IS NULL
         AND n.id != ?3
       GROUP BY n.id
       ORDER BY shared_tags DESC, n.updated_at DESC
       LIMIT ?4`,
    )
    .bind(userId, JSON.stringify(noteTags), excludeNoteId, RELATED_FALLBACK_CANDIDATE_LIMIT)
    .all<RelatedFallbackRow>()
  return results
}

function buildRelatedFtsQuery(keywords: readonly string[]): string {
  const terms: string[] = []
  for (const keyword of keywords) {
    const seg = segmentCJK(keyword).trim().replace(/"/g, '')
    if (!seg) continue
    terms.push(seg.includes(' ') ? `"${seg}"` : `"${seg}"*`)
  }
  return terms.length ? `{title body} : (${terms.join(' OR ')})` : ''
}

async function collectKeywordRelatedCandidates(
  db: D1Database,
  userId: string,
  keywords: readonly string[],
  excludeNoteId: string,
): Promise<RelatedFallbackRow[]> {
  const match = buildRelatedFtsQuery(keywords)
  let indexed: RelatedFallbackRow[] = []
  if (match) {
    try {
      const { results } = await db
        .prepare(
          `SELECT n.id, n.title, n.excerpt, n.updated_at, 0 AS shared_tags
             FROM (SELECT note_id, user_id FROM notes_fts
                    WHERE notes_fts MATCH ?1
                    ORDER BY bm25(notes_fts, 0.0, 0.0, 10.0, 1.0)
                    LIMIT ?2) f
             JOIN notes n ON n.id = f.note_id AND n.user_id = f.user_id
            WHERE n.deleted_at IS NULL
              AND n.id != ?3
              AND ${noteAccessSql('n', '?4')}
            ORDER BY n.updated_at DESC
            LIMIT ?2`,
        )
        .bind(match, RELATED_FALLBACK_CANDIDATE_LIMIT, excludeNoteId, userId)
        .all<RelatedFallbackRow>()
      indexed = results
    } catch (error) {
      console.warn('[inkstone] Related notes FTS lookup failed; using bounded recent scan:', error instanceof Error ? error.message : error)
      indexed = await collectRecentLikeRelatedCandidates(db, userId, keywords, excludeNoteId)
    }
  } else {
    indexed = await collectRecentLikeRelatedCandidates(db, userId, keywords, excludeNoteId)
  }
  const pending = await collectPendingKeywordCandidates(db, userId, keywords, excludeNoteId)
  const seen = new Set(indexed.map((row) => row.id))
  return [...indexed, ...pending.filter((row) => !seen.has(row.id))]
}

async function collectPendingKeywordCandidates(
  db: D1Database,
  userId: string,
  keywords: readonly string[],
  excludeNoteId: string,
): Promise<RelatedFallbackRow[]> {
  const binds: unknown[] = [userId, excludeNoteId, RELATED_FALLBACK_PENDING_LIMIT]
  const conditions: string[] = []
  for (const keyword of keywords) {
    binds.push(`%${escapeLikePattern(keyword)}%`)
    const kwBind = `?${binds.length}`
    conditions.push(`(n.title LIKE ${kwBind} ESCAPE '\\' OR n.excerpt LIKE ${kwBind} ESCAPE '\\')`)
  }
  binds.push(RELATED_FALLBACK_CANDIDATE_LIMIT)
  const limitBind = `?${binds.length}`
  const { results } = await db
    .prepare(
      `SELECT n.id, n.title, n.excerpt, n.updated_at, 0 AS shared_tags
         FROM (SELECT q.note_id AS note_id
                 FROM fts_index_queue q
                WHERE q.user_id = ?1 AND q.kind = 'upsert'
                ORDER BY q.created_at DESC
                LIMIT ?3) pending
         JOIN notes n ON n.id = pending.note_id
        WHERE n.deleted_at IS NULL
          AND n.id != ?2
          AND ${noteAccessSql('n', '?1')}
          AND (${conditions.join(' OR ')})
        ORDER BY n.updated_at DESC
        LIMIT ${limitBind}`,
    )
    .bind(...binds)
    .all<RelatedFallbackRow>()
  return results
}

async function collectRecentLikeRelatedCandidates(
  db: D1Database,
  userId: string,
  keywords: readonly string[],
  excludeNoteId: string,
): Promise<RelatedFallbackRow[]> {
  const binds: unknown[] = [userId, excludeNoteId, RELATED_FALLBACK_RECENT_LIMIT]
  const conditions: string[] = []
  for (const keyword of keywords) {
    binds.push(`%${escapeLikePattern(keyword)}%`)
    const kwBind = `?${binds.length}`
    conditions.push(`(recent.title LIKE ${kwBind} ESCAPE '\\' OR recent.excerpt LIKE ${kwBind} ESCAPE '\\')`)
  }
  binds.push(RELATED_FALLBACK_CANDIDATE_LIMIT)
  const recentLimitBind = `?${binds.length}`
  const recentLike = db
    .prepare(
      `SELECT recent.id, recent.title, recent.excerpt, recent.updated_at, 0 AS shared_tags FROM (
         SELECT n.id, n.title, n.excerpt, n.updated_at
           FROM notes n
          WHERE n.user_id = ?1 AND n.deleted_at IS NULL AND n.id != ?2
          ORDER BY n.is_archived ASC, n.updated_at DESC
          LIMIT ?3
       ) recent
       WHERE ${conditions.join(' OR ')}
       ORDER BY recent.updated_at DESC
       LIMIT ${recentLimitBind}`,
    )
    .bind(...binds)
    .all<RelatedFallbackRow>()

  const sharedBinds: unknown[] = [userId, excludeNoteId]
  const sharedConditions: string[] = []
  for (const keyword of keywords) {
    sharedBinds.push(`%${escapeLikePattern(keyword)}%`)
    const kwBind = `?${sharedBinds.length}`
    sharedConditions.push(`(n.title LIKE ${kwBind} ESCAPE '\\' OR n.excerpt LIKE ${kwBind} ESCAPE '\\')`)
  }
  sharedBinds.push(RELATED_FALLBACK_CANDIDATE_LIMIT)
  const sharedLimitBind = `?${sharedBinds.length}`
  const sharedLike = db
    .prepare(
      `SELECT n.id, n.title, n.excerpt, n.updated_at, 0 AS shared_tags
         FROM folder_shares fs
         JOIN folders sf ON sf.id = fs.folder_id AND sf.deleted_at IS NULL AND sf.user_id = fs.owner_user_id
         JOIN notes n ON n.folder_id = fs.folder_id AND n.user_id = fs.owner_user_id
        WHERE fs.grantee_user_id = ?1 AND n.deleted_at IS NULL AND n.id != ?2
          AND (${sharedConditions.join(' OR ')})
        ORDER BY n.updated_at DESC
        LIMIT ${sharedLimitBind}`,
    )
    .bind(...sharedBinds)
    .all<RelatedFallbackRow>()

  const [recent, shared] = await Promise.all([recentLike, sharedLike])
  return [...recent.results, ...shared.results]
}

/**
 * Vectorize scoring for tag suggestions: one ANN query for
 * `SUGGEST_TAG_SIMILAR_NOTES_LIMIT + 1` neighbors (the +1 covers the note
 * being edited itself when it is already indexed). Returns null — never
 * throws — when there is no binding or the index holds nothing for this
 * access domain (callers then run the D1 cosine scan); Vectorize errors
 * propagate to the caller's catch, which warns and falls back the same way.
 */
async function suggestTagsVectorizeScores(
  env: Env,
  db: D1Database,
  userId: string,
  queryVector: Float32Array,
  excludeNoteId: string | undefined,
): Promise<Array<{ id: string; score: number }>> {
  const matches = await queryVectorizeCandidates(
    env, db, userId, queryVector, SUGGEST_TAG_SIMILAR_NOTES_LIMIT + 1,
  )
  if (!matches?.length) return []
  return matches
    .filter((match) => match.id !== excludeNoteId && match.score >= SUGGEST_TAG_MIN_SIMILARITY)
    .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
    .slice(0, SUGGEST_TAG_SIMILAR_NOTES_LIMIT)
}

/** D1 cosine scoring the Vectorize path mirrors; unchanged behavior. */
async function suggestTagsScoresD1(
  db: D1Database,
  userId: string,
  queryVector: Float32Array,
  excludeNoteId: string | undefined,
): Promise<Array<{ id: string; score: number }>> {
  const entry = await loadSemanticCandidates(db, userId, {})
  return entry.candidates
    .filter((candidate) => candidate.id !== excludeNoteId)
    .map((candidate) => ({
      id: candidate.id,
      score: cosineSimilarity(queryVector, candidate.vector),
    }))
    .filter((item) => item.score >= SUGGEST_TAG_MIN_SIMILARITY)
    .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
    .slice(0, SUGGEST_TAG_SIMILAR_NOTES_LIMIT)
}

export async function suggestSemanticTags(
  env: Env,
  db: D1Database,
  userId: string,
  input: SuggestTagsInput,
): Promise<{ tags: SuggestedTag[]; mode: 'semantic' | 'fallback' }> {
  const limit = Math.max(
    1,
    Math.min(SUGGEST_TAGS_MAX_LIMIT, Math.trunc(input.limit ?? SUGGEST_TAGS_DEFAULT_LIMIT) || SUGGEST_TAGS_DEFAULT_LIMIT),
  )
  const excluded = collectExcludedTags(input.content, input.existingTags)

  const { results: userTagRows } = await db.prepare(
    `SELECT name FROM tags WHERE user_id = ?1 ORDER BY created_at DESC LIMIT ?2`,
  ).bind(userId, USER_TAG_LOOKUP_LIMIT).all<{ name: string }>()
  const canonicalByLower = new Map<string, string>()
  for (const row of userTagRows) {
    const lower = row.name.toLowerCase()
    if (!canonicalByLower.has(lower)) canonicalByLower.set(lower, row.name)
  }

  const semanticScores = new Map<string, { name: string; score: number }>()
  let usedSemantic = false

  if (env.AI && await isAiSearchEnabled(db, userId)) {
    try {
      const text = `${input.title}\n${input.content}`.slice(0, EMBED_TEXT_MAX_CHARS)
      if (text.trim()) {
        const queryVector = await embedText(env.AI, text)
        usedSemantic = true
        let similar: Array<{ id: string; score: number }>
        try {
          similar = await suggestTagsVectorizeScores(env, db, userId, queryVector, input.noteId)
        } catch (error) {
          console.warn('[inkstone] Vectorize tag-suggestion lookup failed; falling back to D1:', error instanceof Error ? error.message : error)
          similar = []
        }
        if (!similar.length) {
          similar = await suggestTagsScoresD1(db, userId, queryVector, input.noteId)
        }

        if (similar.length > 0) {
          const scoreByNote = new Map(similar.map((item) => [item.id, item.score]))
          const { results: tagRows } = await db.prepare(
            `SELECT nt.note_id, t.name
              FROM note_tags nt
              JOIN tags t ON t.id = nt.tag_id
              JOIN notes n ON n.id = nt.note_id
              WHERE nt.note_id IN (SELECT value FROM json_each(?2))
                AND t.user_id = n.user_id
                AND n.deleted_at IS NULL
                AND ${noteAccessSql('n', '?1')}`,
          ).bind(userId, JSON.stringify(similar.map((item) => item.id))).all<{ note_id: string; name: string }>()

          for (const row of tagRows) {
            const normalized = normalizeTagCandidate(row.name)
            if (!normalized) continue
            const lower = normalized.toLowerCase()
            if (excluded.has(lower)) continue
            const sim = scoreByNote.get(row.note_id) ?? 0
            const prev = semanticScores.get(lower)
            const canonical = canonicalByLower.get(lower) ?? normalized
            if (prev) {
              prev.score = Math.min(1, prev.score + sim * 0.5)
            } else {
              semanticScores.set(lower, { name: canonical, score: Math.min(1, sim) })
            }
          }
        }
      }
    } catch (error) {
      console.warn('[inkstone] Semantic tag suggestion failed; falling back:', error instanceof Error ? error.message : error)
      usedSemantic = false
    }
  }

  const combined = new Map<string, SuggestedTag>()
  for (const [lower, item] of semanticScores) {
    combined.set(lower, {
      name: item.name,
      score: Number(item.score.toFixed(4)),
      source: 'semantic',
      existing: canonicalByLower.has(lower),
    })
  }

  const lexicalKeywords = extractContentKeywords(input.title, input.content, excluded, limit * 2)
  const maxLexical = Math.max(1, lexicalKeywords[0]?.score ?? 1)

  const hayLower = `${input.title}\n${input.content}`.toLowerCase()
  for (const [lower, canonical] of canonicalByLower) {
    if (excluded.has(lower) || combined.has(lower)) continue
    if (hayLower.includes(lower)) {
      combined.set(lower, {
        name: canonical,
        score: 0.75,
        source: 'lexical',
        existing: true,
      })
    }
  }

  for (const kw of lexicalKeywords) {
    const lower = kw.name.toLowerCase()
    if (combined.has(lower)) continue
    const canonical = canonicalByLower.get(lower) ?? kw.name
    combined.set(lower, {
      name: canonical,
      score: Number((0.6 * (kw.score / maxLexical)).toFixed(4)),
      source: 'lexical',
      existing: canonicalByLower.has(lower),
    })
  }

  const tags = [...combined.values()]
    .sort((a, b) =>
      (a.source === b.source ? 0 : a.source === 'semantic' ? -1 : 1) ||
      b.score - a.score ||
      a.name.localeCompare(b.name),
    )
    .slice(0, limit)

  return {
    tags,
    mode: usedSemantic && semanticScores.size > 0 ? 'semantic' : 'fallback',
  }
}

