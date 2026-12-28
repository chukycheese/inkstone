/**
 * Root-index generator for the LLM wiki (issue #32): one ~500-token (~2000
 * chars) markdown snapshot an agent reads before anything else, in the
 * Progressive Disclosure spirit — structure and entry points first, details
 * on demand. SQL + the shared head parser only, no LLM calls.
 */

import { extractWikiLinks, normalizeLinkKey } from '@shared/markdown-utils'
import { parseWikiMarkers, type WikiTrust } from './wiki-markers'

// Hard character budget for the rendered index (~500 tokens of headroom for
// CJK); everything past it is cut at the last full line.
export const WIKI_INDEX_MAX_CHARS = 2000

// Markers live in the note head (see wiki-markers.ts), so a short head slice
// is all the scan ever reads — giant notes are never pulled in full.
const HEAD_CHARS = 700

// Lint reports are derived snapshots, not knowledge; the index skips them the
// same way the lint trust scan does.
const REPORT_TITLE_LIKE = 'LLM Wiki Lint Report%'

// Daily lint reports pile up in this folder, so its count is noise for a map
// of knowledge; it renders compressed as `99 Logs N (lint)`.
const LOGS_FOLDER_NAME = '99 Logs'

// Raw captures that were distilled carry this marker in their head; matching
// it raw mirrors the SQL `instr` prefilter lint uses for the same purpose.
const DISTILL_MARKER = '> status: distilled'

const HUB_LIMIT = 5
const RECENT_LIMIT = 5
const EMPTY_FOLDER_NAMES_LIMIT = 3

export interface WikiIndexHub {
  note_id: string
  title: string
  links: number
}

export interface WikiIndexResult {
  index: string
  generated_at: number
  total_notes: number
  truncated: boolean
}

interface HeadRow {
  id: string
  title: string
  updated_at: number
  head: string
}

/**
 * Builds the ~500-token root index: total note count, trust split, per-folder
 * counts (empty folders listed separately, the logs folder compressed), hub
 * notes ranked by link degree, and the most recently distilled / verified
 * notes as entry points. Everything is derived from counts, a bounded head
 * scan, and link aggregates — never from note bodies or model calls.
 */
export async function buildWikiIndex(
  db: D1Database,
  userId: string,
  maxChars = WIKI_INDEX_MAX_CHARS,
): Promise<WikiIndexResult> {
  const [counts, folders, heads, hubs] = await Promise.all([
    db.prepare(
      `SELECT COUNT(*) AS n FROM notes WHERE user_id = ?1 AND deleted_at IS NULL`,
    ).bind(userId).first<{ n: number }>(),
    db.prepare(
      `SELECT f.name, COUNT(n.id) AS note_count
         FROM folders f LEFT JOIN notes n
           ON n.folder_id = f.id AND n.user_id = f.user_id AND n.deleted_at IS NULL
        WHERE f.user_id = ?1 AND f.deleted_at IS NULL
        GROUP BY f.id ORDER BY f.position ASC, f.name COLLATE NOCASE ASC`,
    ).bind(userId).all<{ name: string; note_count: number }>(),
    db.prepare(
      `SELECT id, title, updated_at, substr(content, 1, ?2) AS head FROM notes
        WHERE user_id = ?1 AND deleted_at IS NULL AND is_archived = 0
          AND title NOT LIKE ?3
        ORDER BY updated_at DESC`,
    ).bind(userId, HEAD_CHARS, REPORT_TITLE_LIKE).all<HeadRow>(),
    db.prepare(
      `SELECT n.id, n.title,
          (SELECT COUNT(*) FROM links l
            WHERE l.user_id = n.user_id AND l.source_note_id = n.id
              AND l.target_note_id IS NOT NULL) AS out_links,
          (SELECT COUNT(*) FROM links l
            WHERE l.user_id = n.user_id AND l.target_note_id = n.id) AS in_links
         FROM notes n
        WHERE n.user_id = ?1 AND n.deleted_at IS NULL AND n.is_archived = 0
          AND n.title NOT LIKE ?2
        ORDER BY out_links + in_links DESC, n.title COLLATE NOCASE ASC LIMIT ?3`,
    ).bind(userId, REPORT_TITLE_LIKE, HUB_LIMIT).all<{
      id: string
      title: string
      out_links: number
      in_links: number
    }>(),
  ])

  const trust: Record<WikiTrust, number> = { 'human-reviewed': 0, 'machine-confirmed': 0, unverified: 0 }
  const recentDistilled: HeadRow[] = []
  const recentVerified: HeadRow[] = []
  for (const row of heads.results) {
    const markers = parseWikiMarkers(row.head)
    trust[markers.trust]++
    if (row.head.includes(DISTILL_MARKER) && recentDistilled.length < RECENT_LIMIT) {
      recentDistilled.push(row)
    }
    if (markers.verifiedAt && markers.trust !== 'unverified' && recentVerified.length < RECENT_LIMIT) {
      recentVerified.push(row)
    }
  }

  const lines = [
    '# 위키 인덱스',
    '',
    `- 총 노트: ${counts?.n ?? 0}`,
    `- 신뢰: human-reviewed ${trust['human-reviewed']} / machine-confirmed ${trust['machine-confirmed']} / unverified ${trust.unverified}`,
  ]

  const parts: string[] = []
  const emptyFolders: string[] = []
  for (const folder of folders.results) {
    if (folder.note_count === 0) emptyFolders.push(folder.name)
    else if (folder.name === LOGS_FOLDER_NAME) parts.push(`${folder.name} ${folder.note_count} (lint)`)
    else parts.push(`${folder.name} ${folder.note_count}`)
  }
  if (parts.length) lines.push(`- 폴더: ${parts.join(' · ')}`)
  if (emptyFolders.length) {
    lines.push(`- 빈 폴더 ${emptyFolders.length}: ${emptyFolders.slice(0, EMPTY_FOLDER_NAMES_LIMIT).map(oneLine).join(', ')}`)
  }

  const hubNotes = hubs.results
    .map((row) => ({ note_id: row.id, title: row.title, links: row.out_links + row.in_links }))
    .filter((hub) => hub.links > 0)
  if (hubNotes.length) {
    lines.push(`- 허브 노트: ${hubNotes.map((hub) => `${indexLink(hub.title)} ×${hub.links}`).join(' · ')}`)
  }

  if (recentDistilled.length) {
    lines.push(`- 최근 정리: ${recentDistilled.map((row) => `${indexLink(row.title)} ${dayLabel(row.updated_at)}`).join(' · ')}`)
  }
  if (recentVerified.length) {
    lines.push(`- 최근 검증: ${recentVerified.map((row) => `${indexLink(row.title)} ${dayLabel(row.updated_at)}`).join(' · ')}`)
  }

  const clamped = clampIndex(lines.join('\n'), maxChars)
  return {
    index: clamped.index,
    generated_at: Date.now(),
    total_notes: counts?.n ?? 0,
    truncated: clamped.truncated,
  }
}

// Cuts whole lines only: an index that stops mid-line would end on a broken
// wikilink, so the budget trims back to the last newline that fits.
function clampIndex(index: string, maxChars: number): { index: string; truncated: boolean } {
  const budget = Math.max(1, maxChars)
  if (index.length <= budget) return { index, truncated: false }
  const marker = '\n…(truncated)'
  const cut = index.lastIndexOf('\n', budget - marker.length)
  const body = cut > 0 ? index.slice(0, cut) : index.slice(0, Math.max(1, budget - marker.length))
  return { index: `${body}${marker}`, truncated: true }
}

// CKCZ-49: a title containing `|` or a newline cannot survive the wikilink
// parser, so linking it would create an unresolved link and a broken index
// line. Only titles that round-trip become links; the rest are flattened.
function indexLink(title: string): string {
  const value = title.trim()
  if (!value) return '_(제목 없음)_'
  const links = extractWikiLinks(`[[${value}]]`)
  return links.length === 1 && links[0]!.key === normalizeLinkKey(value) ? `[[${value}]]` : oneLine(value)
}

function oneLine(text: string): string {
  return text.replace(/\s*\n+\s*/g, ' ').trim()
}

function dayLabel(updatedAt: number): string {
  return new Date(updatedAt).toISOString().slice(5, 10)
}
