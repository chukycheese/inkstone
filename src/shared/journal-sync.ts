export type JournalFolder = 'Logs' | 'Reports'

export interface JournalFrontMatter {
  folder?: string
  type?: string
  title?: string
  date?: string
}

export interface ClassifiedJournalEntry {
  relativePath: string
  folder: JournalFolder
  syncKey: string
  dateKey: string | null
  title: string
  contentHash: string
}

const DATE_RE = /(\d{4}-\d{2}-\d{2})/
const DAILY_BASENAME_RE = /^\d{4}-\d{2}-\d{2}(?:-(?:journal|log|daily))?$/i
const REPORT_BASENAME_RE = /(?:^|[-_])(report|research)(?:[-_]|$)/i

export function normalizeRelativePath(relativePath: string): string {
  return relativePath
    .replaceAll('\\', '/')
    .replace(/^\.?\//, '')
    .replace(/\/+/g, '/')
}

export function parseSimpleFrontMatter(content: string): JournalFrontMatter {
  const normalized = content.replace(/^\uFEFF/, '')
  const match = normalized.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)
  if (!match) return {}

  const result: JournalFrontMatter = {}
  const lines = match[1]!.split(/\r?\n/)
  for (const line of lines) {
    const kv = line.match(/^\s*(folder|type|title|date)\s*:\s*(.+?)\s*$/i)
    if (!kv) continue
    const key = kv[1]!.toLowerCase() as keyof JournalFrontMatter
    const raw = kv[2]!.trim()
    if (!raw) continue
    const unquoted =
      (raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'"))
        ? raw.slice(1, -1).trim()
        : raw
    if (unquoted) result[key] = unquoted
  }
  return result
}

export function stripFrontMatter(content: string): string {
  const normalized = content.replace(/^\uFEFF/, '')
  return normalized.replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, '')
}

export function extractFirstHeading(content: string): string | null {
  const body = stripFrontMatter(content)
  for (const line of body.split(/\r?\n/)) {
    const match = line.match(/^#\s+(.+?)\s*$/)
    if (match) {
      const heading = match[1]!.replace(/\s+#+\s*$/, '').trim()
      if (heading) return heading
    }
  }
  return null
}

export function resolveJournalFolder(relativePath: string, frontMatter: JournalFrontMatter): JournalFolder {
  const fmFolder = frontMatter.folder?.trim().replace(/\/+$/, '').toLowerCase()
  if (fmFolder === 'reports' || fmFolder === 'report') return 'Reports'
  if (fmFolder === 'logs' || fmFolder === 'log' || fmFolder === 'journal') return 'Logs'

  const fmType = frontMatter.type?.trim().toLowerCase()
  if (fmType === 'report' || fmType === 'research') return 'Reports'
  if (fmType === 'journal' || fmType === 'log' || fmType === 'daily') return 'Logs'

  const lowerPath = normalizeRelativePath(relativePath).toLowerCase()
  if (lowerPath.startsWith('reports/')) return 'Reports'
  if (lowerPath.startsWith('logs/') || lowerPath.startsWith('journal/') || lowerPath.startsWith('daily/')) {
    return 'Logs'
  }

  const fileName = lowerPath.split('/').pop() ?? lowerPath
  const baseName = fileName.replace(/\.md$/i, '')
  if (DAILY_BASENAME_RE.test(baseName)) return 'Logs'
  if (REPORT_BASENAME_RE.test(baseName)) return 'Reports'
  if (/^\d{4}-\d{2}-\d{2}-.+/.test(baseName)) return 'Reports'
  return 'Logs'
}

export function extractDateKey(relativePath: string, frontMatter: JournalFrontMatter): string | null {
  const fileName = normalizeRelativePath(relativePath).split('/').pop() ?? ''
  const fileMatch = fileName.match(DATE_RE)
  if (fileMatch) return fileMatch[1]!

  if (frontMatter.date) {
    const fmMatch = frontMatter.date.match(DATE_RE)
    if (fmMatch) return fmMatch[1]!
  }
  return null
}

export function buildJournalSyncKey(
  relativePath: string,
  folder: JournalFolder,
  dateKey: string | null,
): string {
  const normalized = normalizeRelativePath(relativePath)
  const withoutExt = normalized.replace(/\.md$/i, '')
  const strippedPrefix = withoutExt.replace(/^(?:reports|logs|journal|daily)\//i, '')
  const baseName = strippedPrefix.split('/').pop() ?? strippedPrefix

  if (folder === 'Logs' && dateKey && DAILY_BASENAME_RE.test(baseName)) {
    return `logs/${dateKey}`
  }

  const slug = strippedPrefix
    .toLowerCase()
    .replace(/[^a-z0-9/_-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
  return `${folder.toLowerCase()}/${slug || dateKey || 'untitled'}`
}

export function buildJournalTitle(
  relativePath: string,
  content: string,
  frontMatter: JournalFrontMatter,
  dateKey: string | null,
): string {
  const fileName = normalizeRelativePath(relativePath).split('/').pop() ?? 'Untitled'
  const baseName = fileName.replace(/\.md$/i, '')
  const heading = extractFirstHeading(content)
  const rawCandidate = (frontMatter.title ?? heading ?? '').trim()

  if (dateKey) {
    if (!rawCandidate) {
      const remainder = baseName
        .replace(dateKey, '')
        .replace(/^[-_\s]+|[-_\s]+$/g, '')
        .replace(/[-_]+/g, ' ')
      if (!remainder || /^(journal|log|daily)$/i.test(remainder)) {
        return dateKey
      }
      return `${dateKey} — ${remainder}`
    }
    if (rawCandidate.includes(dateKey)) return rawCandidate
    return `${dateKey} — ${rawCandidate}`
  }

  return rawCandidate || baseName.replace(/[-_]+/g, ' ').trim() || 'Untitled'
}

export async function sha256TextHex(input: string): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input)),
  )
  let out = ''
  for (const byte of digest) out += byte.toString(16).padStart(2, '0')
  return out
}

export async function classifyJournalEntry(
  relativePath: string,
  content: string,
): Promise<ClassifiedJournalEntry> {
  const normalizedPath = normalizeRelativePath(relativePath)
  const frontMatter = parseSimpleFrontMatter(content)
  const folder = resolveJournalFolder(normalizedPath, frontMatter)
  const dateKey = extractDateKey(normalizedPath, frontMatter)
  const syncKey = buildJournalSyncKey(normalizedPath, folder, dateKey)
  const title = buildJournalTitle(normalizedPath, content, frontMatter, dateKey)
  const contentHash = await sha256TextHex(content)
  return {
    relativePath: normalizedPath,
    folder,
    syncKey,
    dateKey,
    title,
    contentHash,
  }
}
