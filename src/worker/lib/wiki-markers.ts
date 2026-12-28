/**
 * Lightweight parsers for the wiki trust/freshness/deprecation/edge markers
 * defined in `docs/llm-wiki-schema.md` (`> trust:` / `> verified_at:` /
 * `> status: deprecated` / `> superseded_by:` / `> edge: TYPE [[대상]]`).
 * Pure string logic shared by distill (writes the default marker) and lint
 * (aggregates grades), so the two never drift apart. No LLM, no DB.
 */

export type WikiTrust = 'unverified' | 'machine-confirmed' | 'human-reviewed'

export const WIKI_TRUST_LEVELS: readonly WikiTrust[] = [
  'unverified',
  'machine-confirmed',
  'human-reviewed',
]

/** Marker written by distill; notes without any trust marker read as unverified. */
export const DEFAULT_TRUST_MARKER = '> trust: unverified'

/** The five epistemic relations a note may declare toward another note (issue #32). */
export type EpistemicEdgeType = 'CORROBORATES' | 'COMPLEMENTS' | 'EXTENDS' | 'CONTRADICTS' | 'SUPERSEDES'

export const EPISTEMIC_EDGE_TYPES: readonly EpistemicEdgeType[] = [
  'CORROBORATES',
  'COMPLEMENTS',
  'EXTENDS',
  'CONTRADICTS',
  'SUPERSEDES',
]

/** One declared relation: `> edge: <TYPE> [[대상 노트]]` (or derived from `superseded_by`). */
export interface EpistemicEdge {
  type: EpistemicEdgeType
  /** Target note title as written (alias and section anchors stripped). */
  target: string
}

export interface WikiMarkers {
  trust: WikiTrust
  /** Raw `YYYY-MM-DD` or `YYYY-MM-DDTHH:MM:SSZ` value; null when absent/malformed. */
  verifiedAt: string | null
  /** True when the head carries `> status: deprecated` (issue #31). */
  deprecated: boolean
  /**
   * Replacement target title from `> superseded_by: [[대상]]` — the note title
   * the wikilink points at (alias and section anchors stripped). Null when the
   * marker is absent or carries no parseable wikilink.
   */
  supersededBy: string | null
  /**
   * Epistemic edges declared in the head (issue #32), document order, deduped
   * by (type, normalized target). `superseded_by` maps to a SUPERSEDES edge
   * unless an explicit one already covers the same target.
   */
  edges: EpistemicEdge[]
}

const DEFAULT_WIKI_MARKERS: WikiMarkers = {
  trust: 'unverified',
  verifiedAt: null,
  deprecated: false,
  supersededBy: null,
  edges: [],
}

// Markers live in the note head (the `## Wiki` block or the first few lines),
// so anything below this window is not a marker by definition.
const MARKER_WINDOW_LINES = 15

// Line-anchored on purpose: table rows like `| `> trust: unverified` |` or
// nested quotes (`> > trust: ...`) start with other characters and never match.
const TRUST_MARKER_RE = /^> trust: (\S+)\s*$/
const VERIFIED_AT_MARKER_RE = /^> verified_at: (\S+)\s*$/
const DEPRECATED_MARKER_RE = /^> status: deprecated\s*$/
const SUPERSEDED_BY_MARKER_RE = /^> superseded_by: (.+)\s*$/
// One edge per line, `> edge: TYPE [[target]]`; the type is case-insensitive
// (`extends` normalizes to EXTENDS) and unknown types never become edges.
const EDGE_MARKER_RE = /^> edge: (\S+)[ \t]+(.+?)\s*$/
const FENCE_RE = /^\s{0,3}(```|~~~)/
const VERIFIED_AT_VALUE_RE = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}Z)?$/
// Same wikilink shape `@shared/markdown-utils` uses for note links: the target
// before the `|` alias, no nested brackets, no newlines. Only the FIRST match
// in a `superseded_by` (or `edge`) value is honoured — a replacement or a
// relation points at one note.
const SUPERSEDED_TARGET_RE = /\[\[([^[\]|\n]{1,400})(?:\|([^[\]\n]{0,200}))?\]\]/

/**
 * Parses `> trust:` / `> verified_at:` / `> status: deprecated` /
 * `> superseded_by:` / `> edge:` from the top of a note body. Only the first
 * 15 lines are considered, and lines inside fenced code blocks are skipped, so
 * notes that merely document or quote the marker format are never misread as
 * carrying markers. Unknown trust values are ignored, falling back to
 * `unverified` — a marker the parser does not fully understand must never
 * overstate trust.
 *
 * `deprecated` is additive on purpose: a note may keep `> status: distilled`
 * alongside it, so every status line is checked instead of first-wins.
 * `superseded_by` resolves through the first `[[wikilink]]` in its value
 * (alias after `|` and `#section` anchors stripped) and is null when nothing
 * link-shaped is there — prose without brackets must not become a title.
 *
 * Edges (issue #32) come from `> edge: TYPE [[대상]]` lines, one per line, in
 * document order, deduped by type + normalized target. The type is
 * case-insensitive and unknown types are dropped like unknown trust values.
 * A `superseded_by` line additionally yields a SUPERSEDES edge at its own
 * position in document order, so an explicit SUPERSEDES edge toward the same
 * target on a later line reads as a duplicate and is dropped.
 */
export function parseWikiMarkers(content: string | null | undefined): WikiMarkers {
  const result: WikiMarkers = { ...DEFAULT_WIKI_MARKERS, edges: [] }
  if (!content) return result
  const lines = content.split('\n', MARKER_WINDOW_LINES)
  let inFence = false
  let trustSeen = false
  const seenEdges = new Set<string>()
  for (const raw of lines) {
    const line = raw.replace(/\r$/, '')
    if (FENCE_RE.test(line)) {
      inFence = !inFence
      continue
    }
    if (inFence) continue
    // First valid marker wins: the line next to `> status:` is the authoritative one.
    const trust = TRUST_MARKER_RE.exec(line)
    if (trust && isWikiTrust(trust[1])) {
      if (!trustSeen) {
        result.trust = trust[1]
        trustSeen = true
      }
      continue
    }
    const verifiedAt = VERIFIED_AT_MARKER_RE.exec(line)
    if (
      !result.verifiedAt &&
      verifiedAt &&
      VERIFIED_AT_VALUE_RE.test(verifiedAt[1]) &&
      !Number.isNaN(Date.parse(verifiedAt[1]))
    ) {
      result.verifiedAt = verifiedAt[1]
      continue
    }
    if (!result.deprecated && DEPRECATED_MARKER_RE.test(line)) {
      result.deprecated = true
      continue
    }
    if (!result.supersededBy) {
      const supersededBy = SUPERSEDED_BY_MARKER_RE.exec(line)
      const target = supersededBy ? supersededTarget(supersededBy[1]) : null
      if (target) {
        result.supersededBy = target
        if (!seenEdges.has(edgeKey('SUPERSEDES', target))) {
          seenEdges.add(edgeKey('SUPERSEDES', target))
          result.edges.push({ type: 'SUPERSEDES', target })
        }
      }
    }
    const edge = EDGE_MARKER_RE.exec(line)
    if (edge) {
      const type = normalizeEdgeType(edge[1])
      const target = type ? supersededTarget(edge[2]) : null
      if (type && target && !seenEdges.has(edgeKey(type, target))) {
        seenEdges.add(edgeKey(type, target))
        result.edges.push({ type, target })
      }
    }
  }
  return result
}

/**
 * Extracts the note title a `superseded_by` value points at, mirroring the
 * `[[wikilink]]` interpretation rules (`wikiNoteTarget` + alias handling):
 * first wikilink wins, target sits before the `|` alias, `#section`/`^block`
 * anchors are stripped, and pure anchors are not note references.
 */
export function supersededTarget(value: string): string | null {
  const match = SUPERSEDED_TARGET_RE.exec(value)
  if (!match) return null
  const target = match[1]!.trim()
  if (!target || target.startsWith('#') || target.startsWith('^')) return null
  const note = (target.includes('#') ? target.slice(0, target.indexOf('#')) : target).trim()
  return note || null
}

function isWikiTrust(value: string): value is WikiTrust {
  return (WIKI_TRUST_LEVELS as readonly string[]).includes(value)
}

/** `extends` → EXTENDS; anything outside the five types is not an edge. */
function normalizeEdgeType(value: string): EpistemicEdgeType | null {
  const upper = value.toUpperCase()
  return (EPISTEMIC_EDGE_TYPES as readonly string[]).includes(upper) ? upper as EpistemicEdgeType : null
}

// Same normalization `normalizeLinkKey` applies to wikilink targets, so a
// repeated edge (`[[A]]` then `[[ a ]]`) counts once. Local on purpose: this
// module stays dependency-free and the key is only used for its own dedup.
function edgeKey(type: EpistemicEdgeType, target: string): string {
  return `${type}\n${target.trim().toLowerCase().replace(/\s+/g, ' ')}`
}

/**
 * Freshness rule from `docs/llm-wiki-schema.md`: a verification is stale when
 * `verified_at` falls strictly before the note's last-edit day. Comparison is
 * date-only (UTC calendar days). An edit made on the same day as the
 * verification is NOT stale, on purpose: `verified_at` carries at most day
 * precision, so same-day edits cannot be ordered against it and flagging them
 * would over-report staleness. Missing, malformed, or unparseable input never
 * counts as stale either — only a clearly older verification day is flagged.
 */
export function isStaleVerification(
  verifiedAt: string | null | undefined,
  updatedAt: number | null | undefined,
): boolean {
  if (!verifiedAt || !VERIFIED_AT_VALUE_RE.test(verifiedAt)) return false
  if (typeof updatedAt !== 'number' || !Number.isFinite(updatedAt) || updatedAt <= 0) return false
  const verifiedDay = verifiedAt.slice(0, 10)
  const editedDay = new Date(updatedAt).toISOString().slice(0, 10)
  return verifiedDay < editedDay
}
