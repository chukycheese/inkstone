#!/usr/bin/env node
// Local-only Phase 0 eval-set exporter for the decision model.
// Exports hierarchical classification datasets as JSONL:
//   router-l1.jsonl : top-level folder router (01 Concepts, 02 Papers, ...)
//   body-l2.jsonl   : 07 Body sub-folder classifier (전신교정, 골반·허리, ...)
//
// Read-only: D1 access is SELECT-only via `wrangler d1 execute --remote --json`.
// Extracted data stays in --out-dir (default /tmp/decision-model-eval) and must
// never be committed. Each row: { id, title, state, label, task, expected_output }.
//
// Usage:
//   node scripts/decision-model-export.mjs --user-id <id> [--out-dir /tmp/decision-model-eval]
//        [--source d1|api] [--dry-run] [--limit N] [--min-class-size 5]
//        [--exclude "00 Inbox,99 Archive"] [--state-chars 1200]
//   node scripts/decision-model-export.mjs            # prints per-account counts, exports nothing
//   node scripts/decision-model-export.mjs --all-users  # old mixed-account behaviour
//
// Production D1 holds multiple accounts; training and inference must stay
// per-user, so exports are single-account by default.
//   # API fallback (when wrangler auth is unavailable):
//   node scripts/decision-model-export.mjs --source api --base http://localhost:7712 --token ink_...

import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

function arg(name, def = undefined) {
  const i = process.argv.indexOf(`--${name}`)
  if (i === -1) return def
  const v = process.argv[i + 1]
  return v === undefined || v.startsWith('--') ? true : v
}
function has(name) { return process.argv.includes(`--${name}`) }

const outDir = arg('out-dir', '/tmp/decision-model-eval')
const source = arg('source', 'd1')
const dryRun = has('dry-run')
const limit = Number(arg('limit', 0)) || 0
const minClassSize = Number(arg('min-class-size', 5)) || 0
const stateChars = Number(arg('state-chars', 1200)) || 1200
const excludeArg = String(arg('exclude', '') || '')
const userIdArg = arg('user-id')
const allUsers = has('all-users')
const base = String(arg('base', process.env.INKSTONE_BASE ?? 'http://localhost:7712')).replace(/\/$/, '')
const token = arg('token') ?? process.env.INKSTONE_API_TOKEN ?? ''

const USER_ID_RE = /^[A-Za-z0-9_.:@-]{1,128}$/

function resolveUserId() {
  if (userIdArg === undefined || userIdArg === false) return null
  const id = String(userIdArg)
  if (!USER_ID_RE.test(id)) {
    console.error(`[export] --user-id must match ${USER_ID_RE} (got ${JSON.stringify(id.slice(0, 32))})`)
    process.exit(1)
  }
  return id
}
const userId = resolveUserId()

/** Read-only per-account row counts so the caller picks a user_id explicitly. */
async function printAccountSummary() {
  console.log('[export] no --user-id given; production D1 has multiple accounts')
  const counts = await runD1(
    'SELECT user_id, COUNT(*) AS n FROM notes WHERE deleted_at IS NULL AND is_archived = 0 GROUP BY user_id ORDER BY n DESC',
  )
  for (const row of counts) console.log(`  ${String(row.n).padStart(6)}  ${row.user_id}`)
  console.log('[export] re-run with --user-id <id> for one account, or --all-users to mix accounts')
}

const L1_CLASSES = ['01 Concepts', '02 Papers', '05 Resources', '07 Body', '10 English', '98 Logs']
const L2_CLASSES = ['전신교정', '골반·허리', '목·어깨', '스트레칭·회복', '하체·코어', '관절·말단', '혼합']
const ALWAYS_EXCLUDED = new Set(['00 Inbox', '99 Archive', '09 Archive'])

const CODE_BLOCK_RE = /```[\s\S]*?```/g
const URL_RE = /https?:\/\/\S+/gi
const TAG_RE = /(?:^|\s)#[^\s#,."']+/g
const WIKILINK_RE = /\[\[([^\]|]+)(?:\|[^\]]+)?\]\]/g
const MARKS_RE = /^[>\-*+]+\s*|^[#]+\s*|[*_`]+/g

const RAW_MARKERS = [
  /\n?Markdown Content:/,
  /\n?URL Source:/,
  /\n?Final URL:/,
  /\n?Title: .*\nURL Source:/,
  /\nWarning: This page maybe requiring CAPTCHA[^\n]*/,
]

/** Compress raw note content into a compact classification state string. */
export function cleanState(title, raw, maxChars = 1200) {
  let text = String(raw ?? '')
  let cut = text.length
  for (const re of RAW_MARKERS) {
    const m = re.exec(text)
    if (m && m.index < cut) cut = m.index
  }
  text = text.slice(0, cut)
  text = text
    .replace(/^\s*##\s*Wiki\s*$/gim, '')
    .replace(/^\s*>?\s*(status|refresh|created|updated)\s*:\s*[^\n]*$/gim, '')
    .replace(/^\s*[->]*\s*(출처|수집일|source|collected|via)\s*:\s*[^\n]*$/gim, '')
    .replace(/^\s*(Title|URL Source|Final URL|Published Time)\s*:\s*[^\n]*$/gim, '')
  text = text
    .replace(CODE_BLOCK_RE, ' ')
    .replace(URL_RE, ' ')
    .replace(TAG_RE, ' ')
    .replace(new RegExp(`^#\\s*${escapeRe(title.trim())}\\s*$`, 'gim'), '')
    .replace(WIKILINK_RE, '$1')
  text = text
    .split('\n')
    .map((l) => l.replace(MARKS_RE, '').trimEnd())
    .join('\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{2,}/g, '\n')
    .trim()
  const head = title.trim()
  let body = text
  if (body.startsWith(head)) body = body.slice(head.length).trim()
  const budget = Math.max(0, maxChars - head.length - 2)
  if (body.length > budget) body = body.slice(0, budget).trimEnd()
  return head ? `${head}\n\n${body}`.trim() : body
}

function escapeRe(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') }

function letterFor(classes, label) {
  const i = classes.indexOf(label)
  return i === -1 ? null : String.fromCharCode(65 + i)
}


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

async function fetchFromD1() {
  const scope = userId ? ` AND n.user_id = '${userId}'` : ''
  console.log(`[export] querying remote D1 (read-only SELECT, account=${userId ?? 'ALL'})...`)
  const noteRows = await runD1([
    'SELECT n.id, n.user_id, n.title, substr(n.content, 1, 2000) AS content_head,',
    '  n.folder_id, f.parent_id, f.name AS folder_name',
    'FROM notes n LEFT JOIN folders f ON f.id = n.folder_id',
    `WHERE n.deleted_at IS NULL AND n.is_archived = 0${scope}`,
    'ORDER BY n.updated_at DESC',
  ].join(' '))
  const folderRows = await runD1(userId ? `SELECT id, parent_id, name FROM folders WHERE user_id = '${userId}'` : 'SELECT id, parent_id, name FROM folders')
  console.log(`[export] D1 rows: ${noteRows.length} notes, ${folderRows.length} folders`)
  const folderById = new Map(folderRows.map((f) => [f.id, { name: f.name, parentId: f.parent_id }]))
  return {
    folderById,
    rows: noteRows.map((r) => ({
      id: r.id,
      userId: r.user_id,
      title: r.title ?? '',
      content: r.content_head ?? '',
      folderId: r.folder_id,
      folderName: r.folder_name,
    })),
  }
}

async function fetchFromApi() {
  if (!token) {
    console.error('Missing --token or INKSTONE_API_TOKEN (ink_...) for --source api')
    process.exit(1)
  }
  if (userId) console.log(`[export] note: --source api is token-scoped; --user-id ${userId} is recorded but not used as a filter`)
  const H = { Authorization: `Bearer ${token}` }
  const j = async (url) => {
    const res = await fetch(url, { headers: H })
    if (!res.ok) throw new Error(`GET ${url} -> ${res.status}`)
    return res.json()
  }
  console.log(`[export] listing folders via ${base}/api/folders ...`)
  const { folders } = await j(`${base}/api/folders`)
  const folderById = new Map(folders.map((f) => [f.id, { name: f.name, parentId: f.parentId ?? f.parent_id ?? null }]))
  const notes = []
  for (const f of folders) {
    let cursor = null
    for (let page = 0; page < 20; page++) {
      const q = new URLSearchParams({ view: 'folder', folderId: f.id, limit: '1000' })
      if (cursor) q.set('cursor', cursor)
      const body = await j(`${base}/api/notes?${q}`)
      for (const s of body.notes ?? []) {
        const full = await j(`${base}/api/notes/${s.id}`)
        notes.push({
          id: s.id,
          title: s.title ?? '',
          content: String(full.content ?? '').slice(0, 2000),
          folderId: s.folderId ?? f.id,
          folderName: f.name,
        })
      }
      cursor = body.nextCursor
      if (!cursor) break
    }
  }
  console.log(`[export] API rows: ${notes.length}`)
  return { folderById, rows: notes }
}


function rootFolderName(folderId, byId) {
  let cur = folderId
  const seen = new Set()
  while (cur && byId.has(cur) && !seen.has(cur)) {
    seen.add(cur)
    const f = byId.get(cur)
    if (!f.parentId) return f.name
    cur = f.parentId
  }
  return byId.get(folderId)?.name ?? null
}

function classify(rows, classes, mode, folderById) {
  const kept = []
  const excluded = new Map()
  const bump = (reason, label) => {
    const m = excluded.get(reason) ?? new Map()
    m.set(label, (m.get(label) ?? 0) + 1)
    excluded.set(reason, m)
  }
  for (const r of rows) {
    const label = mode === 'l1'
      ? rootFolderName(r.folderId, folderById)
      : (classes.includes(r.folderName) ? r.folderName : null)
    if (!r.folderId) { bump('unfiled (folder_id IS NULL)', '(none)'); continue }
    if (!label) { bump('folder outside class list', r.folderName ?? '(none)'); continue }
    if (mode === 'l1' && ALWAYS_EXCLUDED.has(label)) { bump('system folder', label); continue }
    if (!classes.includes(label)) { bump('not in class list', label); continue }
    const state = cleanState(r.title, r.content, stateChars)
    if (!state.trim()) { bump('empty state after cleaning', label); continue }
    kept.push({
      id: r.id,
      user_id: r.userId ?? null,
      title: r.title,
      state,
      label,
      task: mode === 'l1' ? 'router_l1' : 'body_l2',
      expected_output: letterFor(classes, label),
    })
  }
  const counts = new Map()
  for (const row of kept) counts.set(row.label, (counts.get(row.label) ?? 0) + 1)
  const small = [...counts.entries()].filter(([, c]) => c < minClassSize)
  const finalRows = minClassSize ? kept.filter((r) => (counts.get(r.label) ?? 0) >= minClassSize) : kept
  for (const [label, c] of small) {
    for (const row of kept) if (row.label === label) bump(`class < ${minClassSize} notes`, label)
    counts.delete(label)
  }
  return { rows: finalRows, counts, excluded }
}

function stratifiedLimit(rows, max) {
  if (!max || rows.length <= max) return rows
  const byLabel = new Map()
  for (const r of rows) {
    if (!byLabel.has(r.label)) byLabel.set(r.label, [])
    byLabel.get(r.label).push(r)
  }
  const groups = [...byLabel.values()]
  const out = []
  let i = 0
  while (out.length < max) {
    const g = groups[i % groups.length]
    const next = g.shift()
    if (next) out.push(next)
    if (g.length === 0 && groups.every((x) => x.length === 0)) break
    i++
    if (i > rows.length * 4) break
  }
  return out
}

function printReport(name, { counts, excluded }, classes) {
  console.log(`\n== ${name} ==`)
  const total = [...counts.values()].reduce((a, b) => a + b, 0)
  for (const label of classes) {
    const c = counts.get(label) ?? 0
    if (c) console.log(`  KEEP ${letterFor(classes, label)}  ${c.toString().padStart(5)}  ${label}`)
  }
  console.log(`  KEEP total: ${total}`)
  for (const [reason, m] of excluded) {
    const sum = [...m.values()].reduce((a, b) => a + b, 0)
    const detail = [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10)
      .map(([l, c]) => `${l}:${c}`).join(', ')
    console.log(`  EXCL ${sum.toString().padStart(5)}  ${reason} (${detail})`)
  }
}


const excludedClasses = new Set(excludeArg.split(',').map((s) => s.trim()).filter(Boolean))
const L1_CLASSES_EFFECTIVE = L1_CLASSES.filter((c) => !excludedClasses.has(c))
if (!userId && !allUsers && source !== 'api') {
  await printAccountSummary()
  process.exit(1)
}
const { folderById, rows } = source === 'api' ? await fetchFromApi() : await fetchFromD1()
const l1 = classify(rows, L1_CLASSES_EFFECTIVE, 'l1', folderById)
const l2 = classify(rows, L2_CLASSES.filter((c) => !excludedClasses.has(c)), 'l2', folderById)
printReport('router-l1.jsonl', l1, L1_CLASSES_EFFECTIVE)
printReport('body-l2.jsonl', l2, L2_CLASSES.filter((c) => !excludedClasses.has(c)))

if (dryRun) {
  console.log('\n[dry-run] no files written')
  process.exit(0)
}

mkdirSync(outDir, { recursive: true })
for (const [file, set] of [['router-l1.jsonl', l1], ['body-l2.jsonl', l2]]) {
  const rows = stratifiedLimit(set.rows, limit)
  const path = join(outDir, file)
  writeFileSync(path, rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8')
  console.log(`[export] wrote ${rows.length} rows -> ${path}`)
}
