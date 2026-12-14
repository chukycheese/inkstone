import { LIMITS } from '@shared/constants'
import { extractTags, toPlainText } from '@shared/markdown-utils'

const STOPWORDS = new Set([
  'the', 'and', 'for', 'are', 'but', 'not', 'you', 'all', 'can', 'had', 'her', 'was', 'one',
  'our', 'out', 'has', 'have', 'been', 'were', 'they', 'their', 'this', 'that', 'with', 'from',
  'will', 'would', 'there', 'what', 'when', 'which', 'who', 'how', 'why', 'where', 'into',
  'about', 'than', 'then', 'them', 'these', 'those', 'some', 'such', 'only', 'also', 'more',
  'most', 'other', 'over', 'very', 'just', 'like', 'make', 'made', 'much', 'many', 'well',
  'back', 'even', 'here', 'each', 'both', 'after', 'before', 'could', 'should', 'being',
  'http', 'https', 'www', 'com', 'org', 'net', 'html', 'note', 'notes', 'todo', 'done',
])

const CODE_BLOCK_RE = /```[\s\S]*?```/g
const URL_RE = /https?:\/\/\S+/gi
const TAG_RE = /(?:^|[\s(])#[^\s#]+/g
const TOKEN_RE = /[\p{L}\p{N}][\p{L}\p{N}_-]*/gu

export interface ExtractedKeyword {
  name: string
  score: number
}

export function normalizeTagCandidate(raw: string): string | null {
  const cleaned = raw
    .trim()
    .replace(/^#+/, '')
    .replace(/[\s#]+/g, '-')
    .replace(/^-+|-+$/g, '')
  if (!cleaned || cleaned.length < 2 || cleaned.length > LIMITS.tagNameMaxLength) return null
  if (/^\d+$/.test(cleaned)) return null
  return cleaned
}

export function extractContentKeywords(
  title: string,
  content: string,
  excludedTags: ReadonlySet<string> = new Set(),
  limit = 12,
): ExtractedKeyword[] {
  const scores = new Map<string, { name: string; score: number }>()

  const addTokens = (text: string, weight: number) => {
    const plain = toPlainText(
      text.replace(CODE_BLOCK_RE, ' ').replace(URL_RE, ' ').replace(TAG_RE, ' '),
    )
    const matches = plain.match(TOKEN_RE) ?? []
    for (const token of matches) {
      const normalized = normalizeTagCandidate(token)
      if (!normalized) continue
      const lower = normalized.toLowerCase()
      if (STOPWORDS.has(lower) || excludedTags.has(lower)) continue
      const existing = scores.get(lower)
      if (existing) {
        existing.score += weight
      } else {
        scores.set(lower, { name: lower, score: weight })
      }
    }
  }

  addTokens(title, 3)
  addTokens(content, 1)

  return [...scores.values()]
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name))
    .slice(0, limit)
}

export function collectExcludedTags(
  content: string,
  existingTags: readonly string[] = [],
): Set<string> {
  const excluded = new Set<string>()
  for (const tag of existingTags) {
    const lower = tag.trim().replace(/^#+/, '').toLowerCase()
    if (lower) excluded.add(lower)
  }
  for (const tag of extractTags(content)) {
    const lower = tag.trim().replace(/^#+/, '').toLowerCase()
    if (lower) excluded.add(lower)
  }
  return excluded
}

export function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, '\\$&')
}
