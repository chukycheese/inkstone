#!/usr/bin/env node
// One-way D1 -> OKF v0.3 mirror exporter for GoogleCloudPlatform/knowledge-compiler.
//
// Reads production D1 with read-only SELECTs (via `wrangler d1 execute --remote`)
// and writes an OKF v0.3 bundle: wiki/concepts|sources|patterns|entities notes,
// a root index.md, and a frontmatter-free log.md built from the Logs folder.
// The original wiki (Inkstone) stays the SSOT; nothing is ever written back.
//
// Usage:
//   node scripts/export-okf-mirror.mjs --user-id <id> [--out-dir ~/dev/wiki-okf-mirror]
//        [--folder-map "05 Resources=wiki/patterns[:type]" ...] [--exclude-folder "00 Inbox" ...]
//        [--logs-folder "98 Logs,99 Logs"] [--no-logs] [--limit N] [--dry-run] [--json] [--no-clean]
//   node scripts/export-okf-mirror.mjs                # prints per-account counts, exports nothing
//
// Output defaults to ~/dev/wiki-okf-mirror (outside the repo). Exported data must
// never be committed; the mirror is regenerated from D1 at any time.

import { mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

export const DEFAULT_OUT_DIR = '~/dev/wiki-okf-mirror'
export const GENERATED_BY = 'inkstone-okf-mirror/0.1.0'
export const OKF_VERSION = '0.3'

const USER_ID_RE = /^[A-Za-z0-9_.:@-]{1,128}$/

// Segment-prefix folder rules; the deepest matching prefix wins. `type` is the
// OKF frontmatter type emitted for notes routed to `dir`.
export const DEFAULT_FOLDER_RULES = [
  { segments: ['01 Concepts'], dir: 'wiki/concepts', type: 'concept' },
  { segments: ['02 Papers'], dir: 'wiki/sources', type: 'source-summary' },
  { segments: ['05 Resources', 'AI·Agents'], dir: 'wiki/entities/ai-agents', type: 'entity' },
  { segments: ['05 Resources', 'Data'], dir: 'wiki/entities/data', type: 'entity' },
  { segments: ['05 Resources', 'Tools'], dir: 'wiki/entities/tools', type: 'entity' },
  { segments: ['05 Resources'], dir: 'wiki/patterns', type: 'pattern' },
]

const DEFAULT_EXCLUDED_FOLDERS = ['00 Inbox', '99 Archive']
const DEFAULT_LOGS_FOLDERS = ['98 Logs', '99 Logs']
const RESERVED_STEMS = new Set(['index', 'log'])

export function normalizeLinkKey(title) {
  return String(title ?? '').trim().toLowerCase().replace(/\s+/g, ' ')
}

export function isoDate(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return null
  return new Date(ms).toISOString().slice(0, 10)
}

export function rfc3339(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return null
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z')
}

/**
 * Filesystem-safe file stem for a note title. Keeps CJK and spaces, drops
 * path/control characters, avoids reserved stems, and never returns ''.
 */
export function sanitizeFileStem(title) {
  let s = String(title ?? '').replace(/\r?\n/g, ' ')
  s = s.replace(/[/\\:*?|"<>#%&{}$!@+=`~^\u0000-\u001f\u007f]/g, ' ')
  s = s.replace(/\s+/g, ' ').trim()
  s = s.replace(/^[. ]+/, '')
  if (s.length > 100) s = s.slice(0, 100).trimEnd()
  s = s.replace(/[. ]+$/, '')
  const stem = s || 'untitled'
  return RESERVED_STEMS.has(stem.toLowerCase()) ? `${stem}-note` : stem
}

export function slugifySegment(name) {
  const s = String(name ?? '')
    .replace(/[/\\:*?|"<>#%&{}$!@+=`~^[\]\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .toLowerCase()
  return s || 'folder'
}

export function encodeMdLinkPath(relPosixPath) {
  let out = ''
  for (const ch of String(relPosixPath ?? '').replace(/\\/g, '/')) {
    if (ch === '/') { out += '/'; continue }
    if (/[-._~A-Za-z0-9]/.test(ch)) { out += ch; continue }
    // encodeURIComponent keeps ( ) ! ' * raw, which can truncate a CommonMark
    // link destination; ASCII non-safe chars are hex-escaped explicitly while
    // CJK keeps UTF-8 percent-byte encoding.
    const code = ch.charCodeAt(0)
    out += code < 0x80
      ? `%${code.toString(16).toUpperCase().padStart(2, '0')}`
      : encodeURIComponent(ch)
  }
  return out
}

export function percentEncodeFragment(text) {
  let out = ''
  for (const ch of String(text ?? '')) {
    if (/[-._~!$&*+,;=:@A-Za-z0-9]/.test(ch)) { out += ch; continue }
    const code = ch.charCodeAt(0)
    out += code < 0x80
      ? `%${code.toString(16).toUpperCase().padStart(2, '0')}`
      : encodeURIComponent(ch)
  }
  return out
}

/**
 * Link target relative to the source note's directory: lint (OKF v0.3 §6)
 * resolves non-`/` markdown links against the containing file's folder, not
 * the bundle root.
 */
export function relativeLinkPath(fromDir, toRelPath) {
  const from = String(fromDir ?? '').split('/').filter(Boolean)
  const to = String(toRelPath ?? '').split('/').filter(Boolean)
  let i = 0
  while (i < from.length && i < to.length - 1 && from[i] === to[i]) i++
  return [...Array(from.length - i).fill('..'), ...to.slice(i)].join('/')
}

/** Appends a closing fence when fence openers are unbalanced (lint strict warning). */
export function balanceFences(content) {
  const lines = String(content ?? '').split('\n')
  let fenceChar = ''
  let fenceLen = 0
  for (const line of lines) {
    const m = /^[ \t]{0,3}(`{3,}|~{3,})(.*)$/.exec(line)
    if (!m) continue
    const marker = m[1]
    if (!fenceChar) {
      fenceChar = marker[0]
      fenceLen = marker.length
    } else if (marker[0] === fenceChar && marker.length >= fenceLen && !(m[2] ?? '').trim()) {
      fenceChar = ''
      fenceLen = 0
    }
  }
  return fenceChar ? `${String(content ?? '').replace(/\s*$/, '')}\n${fenceChar.repeat(fenceLen)}\n` : String(content ?? '')
}

/** Demotes ATX headings shallower than `####` to `####` (log.md keeps only `## YYYY-MM-DD`). */
export function demoteShallowHeadings(content) {
  return String(content ?? '').split('\n').map((line) => {
    const m = /^([ \t]{0,3})(#{1,3})([ \t]+|$)/.exec(line)
    if (!m) return line
    return `${m[1]}####${line.slice(m[0].length - 1)}`
  }).join('\n')
}

/**
 * Mirrors `src/worker/lib/wiki-markers.ts` parseWikiMarkers: head-window trust,
 * verified_at, deprecated, superseded_by and edge markers, fence-aware.
 */
export function parseWikiMarkersHead(content) {
  const result = { trust: 'unverified', verifiedAt: null, deprecated: false, supersededBy: null, edges: [] }
  const lines = String(content ?? '').split('\n', 15)
  let inFence = false
  const seenEdges = new Set()
  const TRUST_RE = /^> trust: (\S+)\s*$/
  const VERIFIED_RE = /^> verified_at: (\S+)\s*$/
  const DEPRECATED_RE = /^> status: deprecated\s*$/
  const SUPERSEDED_RE = /^> superseded_by: (.+)\s*$/
  const EDGE_RE = /^> edge: (\S+)[ \t]+(.+?)\s*$/
  const TYPES = ['CORROBORATES', 'COMPLEMENTS', 'EXTENDS', 'CONTRADICTS', 'SUPERSEDES']
  for (const raw of lines) {
    const line = raw.replace(/\r$/, '')
    if (/^\s{0,3}(```|~~~)/.test(line)) { inFence = !inFence; continue }
    if (inFence) continue
    const trust = TRUST_RE.exec(line)
    if (trust && ['unverified', 'machine-confirmed', 'human-reviewed'].includes(trust[1])) {
      if (result.trust === 'unverified') result.trust = trust[1]
      continue
    }
    const verifiedAt = VERIFIED_RE.exec(line)
    if (!result.verifiedAt && verifiedAt && /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}Z)?$/.test(verifiedAt[1]) && !Number.isNaN(Date.parse(verifiedAt[1]))) {
      result.verifiedAt = verifiedAt[1]
      continue
    }
    if (!result.deprecated && DEPRECATED_RE.test(line)) { result.deprecated = true; continue }
    if (!result.supersededBy) {
      const sup = SUPERSEDED_RE.exec(line)
      const target = sup ? firstWikilinkTarget(sup[1]) : null
      if (target) {
        result.supersededBy = target
        const key = `SUPERSEDES\n${target.toLowerCase()}`
        if (!seenEdges.has(key)) { seenEdges.add(key); result.edges.push({ type: 'SUPERSEDES', target }) }
      }
    }
    const edge = EDGE_RE.exec(line)
    if (edge) {
      const type = String(edge[1]).toUpperCase()
      const target = TYPES.includes(type) ? firstWikilinkTarget(edge[2]) : null
      if (target) {
        const key = `${type}\n${target.toLowerCase()}`
        if (!seenEdges.has(key)) { seenEdges.add(key); result.edges.push({ type, target }) }
      }
    }
  }
  return result
}

/** First `[[wikilink]]` target: alias and `#`/`^` anchors stripped, null when absent. */
export function firstWikilinkTarget(value) {
  const m = /\[\[([^[\]|\n]{1,400})(?:\|[^\][\n]{0,200})?\]\]/.exec(String(value ?? ''))
  if (!m) return null
  const target = m[1].trim()
  if (!target || target.startsWith('#') || target.startsWith('^')) return null
  const hash = target.indexOf('#')
  return (hash >= 0 ? target.slice(0, hash) : target).trim() || null
}

const WIKILINK_SPAN_RE = /(?<!!)\[\[([^\]\n]+)\]\]/g

/** Unescapes `\|` inside wikilinks (lint table invariant) and resolves each to `[alias](path)` or plain text. */
export function convertWikiLinks(content, resolveTitle) {
  const lines = String(content ?? '').split('\n')
  let inFence = false
  const out = lines.map((line) => {
    if (/^[ \t]{0,3}(`{3,}|~{3,})/.test(line)) { inFence = !inFence; return line }
    if (inFence) return line
    return line.replace(WIKILINK_SPAN_RE, (whole, inner) => {
      const raw = String(inner).replace(/\\\|/g, '|')
      const pipe = raw.indexOf('|')
      const targetPart = (pipe >= 0 ? raw.slice(0, pipe) : raw).trim()
      const aliasPart = pipe >= 0 ? raw.slice(pipe + 1).trim() : ''
      // Pure section anchors stay untouched (lint skips `#` targets); block
      // refs have no bundle meaning, so they degrade to plain text.
      if (!targetPart || targetPart.startsWith('#')) return whole
      if (targetPart.startsWith('^')) return aliasPart || targetPart
      const bare = targetPart.split('#', 1)[0].trim()
      if (!bare) return aliasPart || targetPart || ''
      const rel = resolveTitle(normalizeLinkKey(bare))
      if (!rel) return aliasPart || bare
      const anchor = targetPart.includes('#') ? targetPart.slice(targetPart.indexOf('#') + 1) : ''
      const href = `${encodeMdLinkPath(rel)}${anchor ? `#${percentEncodeFragment(anchor)}` : ''}`
      const label = aliasPart || targetPart
      return `[${label}](${href})`
    })
  })
  return out.join('\n')
}

/**
 * Rewrites local `.md` markdown links to file-relative bundle paths and
 * downgrades links whose target was not mirrored to plain label text, so the
 * bundle never carries a broken link (lint health gate). Scheme, protocol
 * relative, anchor-only and non-`.md` links pass through untouched.
 */
export function convertLocalMdLinks(content, resolveHref, fromDir) {
  const lines = String(content ?? '').split('\n')
  let inFence = false
  const out = lines.map((line) => {
    if (/^[ \t]{0,3}(`{3,}|~{3,})/.test(line)) { inFence = !inFence; return line }
    if (inFence) return line
    return line.replace(/(?<!!)\[([^\]\n]+)\]\(\s*<?([^)\s>]+)>?(?:\s+"([^"]*)")?\s*\)/g, (whole, label, href, title) => {
      if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(href) || href.startsWith('//') || href.startsWith('#')) return whole
      const bare = href.split('#', 1)[0].split('?', 1)[0]
      if (!bare || !/\.md$/i.test(bare)) return whole
      const rel = resolveHref(tryDecode(bare))
      if (!rel) return String(label)
      const frag = href.includes('#') ? `#${href.slice(href.indexOf('#') + 1)}` : ''
      const suffix = title ? ` "${title}"` : ''
      return `[${label}](${encodeMdLinkPath(relativeLinkPath(fromDir, rel))}${frag}${suffix})`
    })
  })
  return out.join('\n')
}

/** decodeURIComponent that never throws (raw `%`, mixed encodings). */
export function tryDecode(text) {
  try { return decodeURIComponent(String(text ?? '')) } catch { return String(text ?? '') }
}

/** One resolved note destination: `dir` + unique, filesystem-safe file stem. */
export function assignFileName(dir, titleStem, usedStems) {
  const base = sanitizeFileStem(titleStem)
  const seen = usedStems.get(dir) ?? new Set()
  usedStems.set(dir, seen)
  let stem = base
  for (let n = 2; seen.has(stem.toLowerCase()); n++) stem = `${base}-${n}`
  seen.add(stem.toLowerCase())
  return stem
}

export function yamlDq(value) {
  return JSON.stringify(String(value ?? ''))
}

/** OKF v0.3 frontmatter block (leading/trailing fences included) for one note. */
export function okfFrontmatter({ title, type, description, created, updated, tags, status, supersededByPath, verifiedAt, edges, generatedBy, generatedAt }) {
  const lines = ['---']
  lines.push(`title: ${yamlDq(title)}`)
  lines.push(`type: ${yamlDq(type)}`)
  if (description) lines.push(`description: ${yamlDq(description)}`)
  if (created) lines.push(`created: ${yamlDq(created)}`)
  if (updated) lines.push(`updated: ${yamlDq(updated)}`)
  if (tags && tags.length) {
    lines.push('tags:')
    for (const tag of tags) lines.push(`  - ${yamlDq(tag)}`)
  }
  lines.push(`status: ${yamlDq(status || 'stable')}`)
  if (status === 'deprecated' && supersededByPath) lines.push(`superseded_by: ${yamlDq(supersededByPath)}`)
  if (verifiedAt) {
    lines.push('verified:')
    lines.push('  - by: "process:inkstone"')
    lines.push(`    at: ${yamlDq(verifiedAt)}`)
  }
  for (const edge of edges || []) {
    lines.push(`x-kc-${edge.type.toLowerCase()}: ${yamlDq(`[[${edge.target}]]`)}`)
  }
  lines.push('generated:')
  lines.push(`  by: ${yamlDq(generatedBy)}`)
  lines.push(`  at: ${yamlDq(generatedAt)}`)
  lines.push('---')
  return lines.join('\n')
}

/** First prose line as the OKF description; markers/headings/code skipped. */
export function deriveDescription(content, maxChars = 200) {
  let inFence = false
  for (const raw of String(content ?? '').split('\n')) {
    const line = raw.trim()
    if (/^[ \t]{0,3}(`{3,}|~{3,})/.test(raw)) { inFence = !inFence; continue }
    if (inFence || !line) continue
    if (/^> (trust|verified_at|status|superseded_by|edge):/.test(line)) continue
    if (/^#{1,6}\s/.test(line) || /^[-*+]\s*\[[ xX]\]/.test(line)) continue
    const text = line.replace(/\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, (_m, t, a) => a || t).replace(/[*_`]/g, '').trim()
    if (!text || /^https?:\/\//.test(text)) continue
    return text.length > maxChars ? `${text.slice(0, maxChars - 1).trimEnd()}…` : text
  }
  return ''
}

export function parseFolderRules(pairs) {
  const rules = []
  for (const pair of pairs || []) {
    const eq = String(pair).indexOf('=')
    if (eq < 1) throw new Error(`--folder-map expects "Folder/Sub=wiki/dir[:type]", got ${JSON.stringify(pair)}`)
    const segments = String(pair).slice(0, eq).split('/').map((s) => s.trim()).filter(Boolean)
    const rest = String(pair).slice(eq + 1)
    const colon = rest.indexOf(':')
    const dir = (colon >= 0 ? rest.slice(0, colon) : rest).trim().replace(/\/+$/, '')
    const type = (colon >= 0 ? rest.slice(colon + 1).trim() : '') || inferType(dir)
    if (!segments.length || !dir) throw new Error(`--folder-map expects "Folder/Sub=wiki/dir[:type]", got ${JSON.stringify(pair)}`)
    rules.push({ segments, dir, type })
  }
  return rules
}

export function inferType(dir) {
  if (/(^|\/)entities(\/|$)/.test(dir)) return 'entity'
  if (/(^|\/)sources(\/|$)/.test(dir)) return 'source-summary'
  if (/(^|\/)patterns(\/|$)/.test(dir)) return 'pattern'
  return 'concept'
}

/** Deepest matching segment prefix wins; null when nothing matches. */
export function pickFolderRule(pathSegments, rules) {
  let best = null
  for (const rule of rules || []) {
    if (rule.segments.length > pathSegments.length) continue
    const matches = rule.segments.every((seg, i) => seg === pathSegments[i])
    if (matches && (!best || rule.segments.length > best.segments.length)) best = rule
  }
  return best
}

export function buildFolderPathMap(folderRows) {
  const byId = new Map(folderRows.map((f) => [f.id, { name: f.name, parentId: f.parent_id }]))
  const pathCache = new Map()
  const pathFor = (folderId) => {
    if (pathCache.has(folderId)) return pathCache.get(folderId)
    const segments = []
    const seen = new Set()
    let cur = folderId
    while (cur && byId.has(cur) && !seen.has(cur)) {
      seen.add(cur)
      const f = byId.get(cur)
      segments.unshift(f.name)
      cur = f.parentId
    }
    pathCache.set(folderId, segments)
    return segments
  }
  return { byId, pathFor }
}

export function buildIndexContent({ title, description, generatedBy, generatedAt, groups, logCount }) {
  const lines = ['---', `okf_version: "${OKF_VERSION}"`, `title: ${yamlDq(title)}`]
  if (description) lines.push(`description: ${yamlDq(description)}`)
  lines.push('generated:')
  lines.push(`  by: ${yamlDq(generatedBy)}`)
  lines.push(`  at: ${yamlDq(generatedAt)}`)
  lines.push('---', '')
  lines.push(`# ${title}`, '')
  if (description) { lines.push(description, '') }
  const total = groups.reduce((acc, g) => acc + g.notes.length, 0)
  lines.push(`One-way mirror of the Inkstone wiki (${total} notes${logCount ? `, ${logCount} log entries in [log.md](log.md)` : ''}). The Inkstone vault stays the source of truth; this bundle is regenerated from D1 and must not be edited.`, '')
  const SECTION_TITLES = {
    concepts: 'Concepts',
    sources: 'Sources',
    patterns: 'Patterns',
    entities: 'Entities',
  }
  for (const group of groups) {
    if (!group.notes.length) continue
    lines.push(`## ${SECTION_TITLES[group.key] || group.key}`, '')
    for (const note of group.notes) {
      lines.push(`- [${note.displayTitle}](${encodeMdLinkPath(note.relPath)})`)
    }
    lines.push('')
  }
  return lines.join('\n')
}

export function buildLogContent({ logGroups, resolveTitle, resolveHref }) {
  const lines = ['# Wiki Log', '', 'Mirror of the Inkstone Logs folder (daily lint reports). Newest first.', '']
  for (const group of logGroups) {
    lines.push(`## ${group.date}`, '')
    for (const note of group.notes) {
      lines.push(`### ${note.displayTitle}`, '')
      const body = convertLocalMdLinks(
        convertWikiLinks(demoteShallowHeadings(balanceFences(note.content)), resolveTitle),
        resolveHref,
        '',
      ).trim()
      lines.push(body || '_(empty note)_', '')
    }
  }
  return lines.join('\n')
}

// ---------------------------------------------------------------------------
// D1 access (read-only SELECT)
// ---------------------------------------------------------------------------

async function runD1(sql) {
  const { execFileSync } = await import('node:child_process')
  const out = execFileSync('npx', [
    'wrangler', 'd1', 'execute', 'inkstone-db', '--remote', '--json', '--command', sql,
  ], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, shell: process.platform === 'win32' })
  const parsed = JSON.parse(out)
  const results = Array.isArray(parsed) ? parsed[0]?.results : parsed?.[0]?.results
  if (!results) throw new Error('Unexpected wrangler d1 output shape')
  return results
}

/** Read-only per-account row counts so the caller picks a user_id explicitly. */
async function printAccountSummary() {
  console.log('[mirror] no --user-id given; production D1 has multiple accounts')
  const counts = await runD1(
    'SELECT user_id, COUNT(*) AS n FROM notes WHERE deleted_at IS NULL AND is_archived = 0 GROUP BY user_id ORDER BY n DESC',
  )
  for (const row of counts) console.log(`  ${String(row.n).padStart(6)}  ${row.user_id}`)
  console.log('[mirror] re-run with --user-id <id> to mirror exactly one account')
}

async function fetchUserData(userId) {
  const noteRows = await runD1([
    'SELECT n.id, n.title, n.content, n.folder_id, n.created_at, n.updated_at,',
    '  f.name AS folder_name',
    'FROM notes n LEFT JOIN folders f ON f.id = n.folder_id',
    `WHERE n.deleted_at IS NULL AND n.is_archived = 0 AND n.user_id = '${userId}'`,
    'ORDER BY n.updated_at DESC',
  ].join(' '))
  const folderRows = await runD1(`SELECT id, parent_id, name FROM folders WHERE user_id = '${userId}'`)
  return { noteRows, folderRows }
}

// ---------------------------------------------------------------------------
// Export pipeline
// ---------------------------------------------------------------------------

function parseCliArgs(argv) {
  const arg = (name, def = undefined) => {
    const i = argv.indexOf(`--${name}`)
    if (i === -1) return def
    const v = argv[i + 1]
    return v === undefined || v.startsWith('--') ? true : v
  }
  const has = (name) => argv.includes(`--${name}`)
  const argAll = (name) => {
    const out = []
    for (let i = 0; i < argv.length; i++) {
      if (argv[i] === `--${name}`) {
        const v = argv[i + 1]
        if (v !== undefined && !v.startsWith('--')) out.push(String(v))
      }
    }
    return out
  }
  const splitList = (values) => values.flatMap((v) => String(v).split(',').map((s) => s.trim()).filter(Boolean))
  return {
    userIdArg: arg('user-id'),
    outDirArg: arg('out-dir', DEFAULT_OUT_DIR),
    dryRun: has('dry-run'),
    asJson: has('json'),
    noLogs: has('no-logs'),
    noClean: has('no-clean'),
    limit: Number(arg('limit', 0)) || 0,
    folderMapPairs: [...argAll('folder-map'), ...argAll('include-folder')],
    excludeFolders: [...DEFAULT_EXCLUDED_FOLDERS, ...splitList(argAll('exclude-folder'))],
    logsFolders: splitList(argAll('logs-folder').length ? argAll('logs-folder') : DEFAULT_LOGS_FOLDERS),
  }
}

function resolveUserId(userIdArg) {
  if (userIdArg === undefined || userIdArg === false || userIdArg === '') return null
  const id = String(userIdArg)
  if (!USER_ID_RE.test(id)) {
    console.error(`[mirror] --user-id must match ${USER_ID_RE} (got ${JSON.stringify(id.slice(0, 32))})`)
    process.exit(1)
  }
  return id
}

function expandOutDir(outDirArg) {
  const raw = String(outDirArg ?? '')
  const expanded = raw.startsWith('~') ? join(homedir(), raw.slice(1)) : raw
  return expanded.replace(/\/+$/, '') || DEFAULT_OUT_DIR
}

export function planExport({ noteRows, folderRows, rules, excludeFolders, logsFolders, noLogs, limit, generatedAt }) {
  const { pathFor } = buildFolderPathMap(folderRows)
  const excluded = new Map()
  const bump = (reason, label) => {
    const m = excluded.get(reason) ?? new Map()
    m.set(label, (m.get(label) ?? 0) + 1)
    excluded.set(reason, m)
  }
  const routed = []
  const logNotes = []
  const titleIndex = new Map()
  const usedStems = new Map()

  const allRules = [...(rules || []), ...DEFAULT_FOLDER_RULES]
  for (const row of noteRows) {
    const segments = row.folder_id ? pathFor(row.folder_id) : []
    if (!segments.length) { bump('unfiled (folder_id IS NULL)', '(none)'); continue }
    const segStr = segments.join('/')
    if (excludeFolders.some((name) => segments.includes(name))) { bump('excluded folder', segStr); continue }
    const explicit = pickFolderRule(segments, rules)
    const isLog = !explicit && !noLogs && logsFolders.some((name) => segments.includes(name))
    if (explicit) {
      routed.push({ row, segments, dir: explicit.dir, type: explicit.type })
    } else if (isLog) {
      logNotes.push({ row, segments })
    } else {
      const auto = pickFolderRule(segments, allRules)
      if (auto) routed.push({ row, segments, dir: auto.dir, type: auto.type })
      else bump('unmapped folder (use --folder-map)', segStr)
    }
  }

  const perDirCount = new Map()
  const keptRouted = []
  for (const item of routed) {
    if (limit > 0 && (perDirCount.get(item.dir) ?? 0) >= limit) { bump('limit reached', item.dir); continue }
    perDirCount.set(item.dir, (perDirCount.get(item.dir) ?? 0) + 1)
    keptRouted.push(item)
  }

  const displayTitleFor = (row) => {
    const t = String(row.title ?? '').trim()
    if (t && !/^https?:\/\//i.test(t)) return t
    const h1 = /^#{1,6}[ \t]+(.+?)[ \t]*#*$/m.exec(String(row.content ?? ''))
    if (h1?.[1]?.trim()) return h1[1].trim()
    return t || 'untitled'
  }

  const planned = keptRouted.map((item) => {
    const displayTitle = displayTitleFor(item.row)
    const stem = assignFileName(item.dir, displayTitle, usedStems)
    const relPath = `${item.dir}/${stem}.md`
    return { ...item, displayTitle, stem, relPath, content: String(item.row.content ?? '') }
  })
  const plannedLogs = logNotes.map((item) => {
    const displayTitle = displayTitleFor(item.row)
    return { ...item, displayTitle, content: String(item.row.content ?? '') }
  })

  // Title-key -> rel path index for link conversion; later duplicates (same
  // normalized title) do not override the first, matching lint's shortest-alias.
  for (const p of planned) {
    const key = normalizeLinkKey(p.displayTitle)
    if (key && !titleIndex.has(key)) titleIndex.set(key, p.relPath)
  }
  const resolveTitle = (key) => titleIndex.get(key) ?? null
  // Decoded lowercase rel-path / basename -> rel path, for rewriting native
  // markdown links that already carry `wiki/...`-style hrefs.
  const pathIndex = new Map()
  for (const rel of new Set(titleIndex.values())) {
    for (const k of [rel.toLowerCase(), rel.split('/').pop().toLowerCase()]) {
      if (!pathIndex.has(k)) pathIndex.set(k, rel)
    }
  }
  const unresolvedLinks = { resolved: 0, plain: 0 }
  const counted = (resolve) => (key) => {
    const rel = resolve(key)
    if (rel) unresolvedLinks.resolved++
    else unresolvedLinks.plain++
    return rel
  }
  const resolveHrefFor = () => (decoded) => {
    const key = decoded.toLowerCase()
    return pathIndex.get(key) ?? pathIndex.get(key.split('/').pop()) ?? null
  }

  const notes = planned.map((p) => {
    const markers = parseWikiMarkersHead(p.content)
    const body = convertLocalMdLinks(
      convertWikiLinks(balanceFences(p.content), counted((key) => {
        const rel = resolveTitle(key)
        return rel ? encodeMdLinkPath(relativeLinkPath(p.dir, rel)) : null
      })),
      resolveHrefFor(),
      p.dir,
    )
    const firstLine = body.split('\n', 1)[0]
    const withH1 = /^#[ \t]/.test(firstLine) ? body : `# ${p.displayTitle}\n\n${body.replace(/^\s+/, '')}`
    const created = isoDate(p.row.created_at)
    const updated = isoDate(p.row.updated_at)
    const tags = ['inkstone-mirror', p.segments.map(slugifySegment).join('/')]
    const edges = []
    for (const edge of markers.edges) {
      const targetRel = resolveTitle(normalizeLinkKey(edge.target))
      if (targetRel) edges.push({ type: edge.type, target: edge.target })
    }
    const supersededByPath = markers.supersededBy ? resolveTitle(normalizeLinkKey(markers.supersededBy)) : null
    const fm = okfFrontmatter({
      title: p.displayTitle,
      type: p.type,
      description: deriveDescription(p.content),
      created,
      updated,
      tags,
      status: markers.deprecated ? 'deprecated' : 'stable',
      supersededByPath: markers.deprecated && supersededByPath ? `/${supersededByPath}` : null,
      verifiedAt: markers.verifiedAt,
      edges,
      generatedBy: GENERATED_BY,
      generatedAt,
    })
    return { ...p, markdown: `${fm}\n\n${withH1.replace(/\s*$/, '')}\n` }
  })

  const logGroups = []
  if (!noLogs) {
    const byDate = new Map()
    for (const note of plannedLogs) {
      const date = isoDate(note.row.created_at) ?? '1970-01-01'
      if (!byDate.has(date)) byDate.set(date, [])
      byDate.get(date).push(note)
    }
    for (const [date, groupNotes] of [...byDate.entries()].sort((a, b) => (a[0] < b[0] ? 1 : -1))) {
      logGroups.push({ date, notes: groupNotes })
    }
  }

  // log.md sits at the bundle root, so its links keep root-relative paths.
  return {
    notes,
    logGroups,
    excluded,
    unresolvedLinks,
    resolveTitle: counted((key) => {
      const rel = resolveTitle(key)
      return rel ? encodeMdLinkPath(rel) : null
    }),
    resolveHref: resolveHrefFor(),
  }
}

export function buildMirrorBundle(plan, { title, description, generatedAt }) {
  const groupsByKey = new Map()
  for (const note of plan.notes) {
    const parts = note.dir.split('/')
    const key = parts[0] === 'wiki' && parts[1] ? parts[1] : note.dir
    if (!groupsByKey.has(key)) groupsByKey.set(key, [])
    groupsByKey.get(key).push(note)
  }
  const groups = [...groupsByKey.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([key, notes]) => ({
      key,
      notes: [...notes].sort((a, b) => a.displayTitle.localeCompare(b.displayTitle, 'ko')),
    }))
  const index = buildIndexContent({
    title,
    description,
    generatedBy: GENERATED_BY,
    generatedAt,
    groups,
    logCount: plan.logGroups.reduce((acc, g) => acc + g.notes.length, 0),
  })
  const log = buildLogContent({ logGroups: plan.logGroups, resolveTitle: plan.resolveTitle, resolveHref: plan.resolveHref })
  return { groups, index, log }
}

function writeBundle(outDir, bundle, { clean }) {
  if (clean) {
    rmSync(join(outDir, 'wiki'), { recursive: true, force: true })
    for (const f of ['index.md', 'log.md']) rmSync(join(outDir, f), { force: true })
  }
  const written = []
  const write = (relPath, content) => {
    const abs = join(outDir, relPath)
    mkdirSync(abs.slice(0, abs.lastIndexOf('/')), { recursive: true })
    writeFileSync(abs, content, 'utf8')
    written.push(relPath)
  }
  write('index.md', bundle.index)
  for (const group of bundle.groups) {
    for (const note of group.notes) write(note.relPath, note.markdown)
  }
  if (bundle.log.trim()) write('log.md', bundle.log)
  if (clean) {
    // Drop stray .md files the previous export left behind outside wiki/.
    try {
      for (const f of readdirSync(outDir)) {
        if (f.endsWith('.md') && f !== 'index.md' && f !== 'log.md') {
          rmSync(join(outDir, f), { force: true })
          written.push(`removed:${f}`)
        }
      }
    } catch { /* out dir listing is best-effort */ }
  }
  return written
}

function printStats(plan, bundle, outDir) {
  const counts = new Map()
  for (const note of plan.notes) counts.set(note.dir, (counts.get(note.dir) ?? 0) + 1)
  const logCount = plan.logGroups.reduce((acc, g) => acc + g.notes.length, 0)
  console.log(`[mirror] exported ${plan.notes.length} notes + ${logCount} log entries -> ${outDir}`)
  for (const [dir, n] of [...counts.entries()].sort()) console.log(`  KEEP ${String(n).padStart(5)}  ${dir}/`)
  if (bundle.log.trim()) console.log(`  KEEP ${String(logCount).padStart(5)}  log.md`)
  for (const [reason, m] of plan.excluded) {
    const sum = [...m.values()].reduce((a, b) => a + b, 0)
    const detail = [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10).map(([l, c]) => `${l}:${c}`).join(', ')
    console.log(`  EXCL ${String(sum).padStart(5)}  ${reason} (${detail})`)
  }
  console.log(`[mirror] links: ${plan.unresolvedLinks.resolved} resolved, ${plan.unresolvedLinks.plain} kept as plain text`)
}

async function main() {
  const args = parseCliArgs(process.argv.slice(2))
  const userId = resolveUserId(args.userIdArg)
  if (!userId) {
    await printAccountSummary()
    process.exit(1)
  }
  const rules = parseFolderRules(args.folderMapPairs)
  console.log(`[mirror] querying remote D1 (read-only SELECT, account=${userId})...`)
  const { noteRows, folderRows } = await fetchUserData(userId)
  console.log(`[mirror] D1 rows: ${noteRows.length} notes, ${folderRows.length} folders`)
  const generatedAt = rfc3339(Date.now())
  const plan = planExport({ noteRows, folderRows, rules, excludeFolders: args.excludeFolders, logsFolders: args.logsFolders, noLogs: args.noLogs, limit: args.limit, generatedAt })
  const bundle = buildMirrorBundle(plan, {
    title: 'Chuky Wiki (Inkstone Mirror)',
    description: 'One-way OKF v0.3 mirror of the Inkstone wiki; Inkstone stays the source of truth.',
    generatedAt,
  })
  if (args.dryRun) {
    console.log('[dry-run] no files written')
    printStats(plan, bundle, expandOutDir(args.outDirArg))
    return
  }
  const outDir = expandOutDir(args.outDirArg)
  mkdirSync(outDir, { recursive: true })
  const written = writeBundle(outDir, bundle, { clean: !args.noClean })
  printStats(plan, bundle, outDir)
  console.log(`[mirror] wrote ${written.filter((w) => !w.startsWith('removed:')).length} files`)
}

const isDirectRun = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href
if (isDirectRun) {
  await main()
}
