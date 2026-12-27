/**
 * Lightweight parsers for the wiki trust/freshness markers defined in
 * `docs/llm-wiki-schema.md` (`> trust:` / `> verified_at:`). Pure string logic
 * shared by distill (writes the default marker) and lint (aggregates grades),
 * so the two never drift apart. No LLM, no DB.
 */

export type WikiTrust = 'unverified' | 'machine-confirmed' | 'human-reviewed'

export const WIKI_TRUST_LEVELS: readonly WikiTrust[] = [
  'unverified',
  'machine-confirmed',
  'human-reviewed',
]

/** Marker written by distill; notes without any trust marker read as unverified. */
export const DEFAULT_TRUST_MARKER = '> trust: unverified'

export interface WikiMarkers {
  trust: WikiTrust
  /** Raw `YYYY-MM-DD` or `YYYY-MM-DDTHH:MM:SSZ` value; null when absent/malformed. */
  verifiedAt: string | null
}

const DEFAULT_WIKI_MARKERS: WikiMarkers = { trust: 'unverified', verifiedAt: null }

// Markers live in the note head (the `## Wiki` block or the first few lines),
// so anything below this window is not a marker by definition.
const MARKER_WINDOW_LINES = 15

// Line-anchored on purpose: table rows like `| `> trust: unverified` |` or
// nested quotes (`> > trust: ...`) start with other characters and never match.
const TRUST_MARKER_RE = /^> trust: (\S+)\s*$/
const VERIFIED_AT_MARKER_RE = /^> verified_at: (\S+)\s*$/
const FENCE_RE = /^\s{0,3}(```|~~~)/
const VERIFIED_AT_VALUE_RE = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}Z)?$/

/**
 * Parses `> trust:` / `> verified_at:` from the top of a note body. Only the
 * first 15 lines are considered, and lines inside fenced code blocks are
 * skipped, so notes that merely document or quote the marker format are never
 * misread as carrying markers. Unknown trust values are ignored, falling back
 * to `unverified` — a marker the parser does not fully understand must never
 * overstate trust.
 */
export function parseWikiMarkers(content: string | null | undefined): WikiMarkers {
  const result: WikiMarkers = { ...DEFAULT_WIKI_MARKERS }
  if (!content) return result
  const lines = content.split('\n', MARKER_WINDOW_LINES)
  let inFence = false
  let trustSeen = false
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
    }
  }
  return result
}

function isWikiTrust(value: string): value is WikiTrust {
  return (WIKI_TRUST_LEVELS as readonly string[]).includes(value)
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
