#!/usr/bin/env node

import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { classifyJournalEntry } from '../src/shared/journal-sync.ts'

export function defaultJournalDir() {
  return path.join(os.homedir(), '.orca', 'bots', 'ray', 'memory', 'journal')
}

export function collectMarkdownFiles(rootDir, currentDir = rootDir) {
  if (!existsSync(currentDir)) return []
  const entries = readdirSync(currentDir, { withFileTypes: true })
  const files = []
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue
    const fullPath = path.join(currentDir, entry.name)
    if (entry.isDirectory()) {
      files.push(...collectMarkdownFiles(rootDir, fullPath))
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
      files.push(path.relative(rootDir, fullPath).replaceAll('\\', '/'))
    }
  }
  files.sort((a, b) => a.localeCompare(b))
  return files
}

export function loadSyncState(stateFile) {
  if (!stateFile || !existsSync(stateFile)) return {}
  try {
    const parsed = JSON.parse(readFileSync(stateFile, 'utf8'))
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

export function saveSyncState(stateFile, state) {
  if (!stateFile) return
  mkdirSync(path.dirname(stateFile), { recursive: true })
  writeFileSync(stateFile, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
}

function buildOperationId(syncKey, contentHash) {
  const safeKey = syncKey.replace(/[^A-Za-z0-9._:-]+/g, '-').slice(0, 64)
  return `sync:${safeKey}:${contentHash.slice(0, 16)}`
}

async function syncViaApi({ base, token, entries, dryRun, fetchImpl }) {
  const res = await fetchImpl(`${base}/api/journal/sync`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      dry_run: dryRun,
      entries: entries.map((entry) => ({
        relative_path: entry.relativePath,
        folder_path: entry.folder,
        sync_key: entry.syncKey,
        title: entry.title,
        content: entry.content,
        operation_id: buildOperationId(entry.syncKey, entry.contentHash),
      })),
    }),
  })
  const data = await res.json().catch(() => null)
  if (!res.ok || !data?.ok) {
    const msg = data?.error?.message ?? data?.error ?? `HTTP ${res.status}`
    throw new Error(`API sync failed (${res.status}): ${msg}`)
  }
  return data.results ?? []
}

function extractMcpErrorMessage(payload, status) {
  if (typeof payload?.error?.message === 'string' && payload.error.message.trim()) {
    return payload.error.message.trim()
  }
  if (payload?.result?.isError === true) {
    const content = payload.result.content
    if (Array.isArray(content)) {
      for (const item of content) {
        if (typeof item?.text !== 'string' || !item.text.trim()) continue
        const raw = item.text.trim()
        try {
          const parsed = JSON.parse(raw)
          if (typeof parsed?.error?.message === 'string' && parsed.error.message.trim()) {
            return parsed.error.message.trim()
          }
          if (typeof parsed?.error === 'string' && parsed.error.trim()) {
            return parsed.error.trim()
          }
          if (typeof parsed?.message === 'string' && parsed.message.trim()) {
            return parsed.message.trim()
          }
        } catch {
          return raw
        }
        return raw
      }
    }
    return 'MCP tool returned isError'
  }
  return `HTTP ${status}`
}

async function syncEntryViaMcp({ base, token, entry, fetchImpl }) {
  const res = await fetchImpl(`${base}/mcp`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'upsert_note',
        arguments: {
          operation_id: buildOperationId(entry.syncKey, entry.contentHash),
          sync_key: entry.syncKey,
          folder_path: entry.folder,
          title: entry.title,
          content: entry.content,
        },
      },
    }),
  })
  const payload = await res.json().catch(() => null)
  if (!res.ok || payload?.error || payload?.result?.isError === true) {
    const msg = extractMcpErrorMessage(payload, res.status)
    throw new Error(`MCP upsert failed for ${entry.relativePath}: ${msg}`)
  }
  const structured = payload?.result?.structuredContent
  const unwrapped = structured?.data && typeof structured.data === 'object' ? structured.data : structured
  const noteObj = unwrapped?.note && typeof unwrapped.note === 'object' ? unwrapped.note : null
  const noteId = typeof unwrapped?.id === 'string' && unwrapped.id.trim()
    ? unwrapped.id.trim()
    : typeof noteObj?.id === 'string' && noteObj.id.trim()
      ? noteObj.id.trim()
      : ''
  if (!noteId) {
    throw new Error(`MCP upsert failed for ${entry.relativePath}: missing structuredContent.id`)
  }
  return {
    relative_path: entry.relativePath,
    sync_key: entry.syncKey,
    folder_path: entry.folder,
    title: unwrapped?.title ?? noteObj?.title ?? entry.title,
    note_id: noteId,
    action: unwrapped?.action ?? 'updated',
    rev: unwrapped?.rev ?? noteObj?.rev,
    dry_run: false,
  }
}

export async function runJournalSync(options = {}) {
  const dir = path.resolve(options.dir ?? defaultJournalDir())
  const base = (options.base ?? 'http://localhost:7712').replace(/\/+$/, '')
  const token = options.token ?? ''
  const dryRun = Boolean(options.dryRun)
  const force = Boolean(options.force)
  const transport = options.transport === 'mcp' ? 'mcp' : 'api'
  const useState = options.noState ? false : true
  const stateFile = useState ? (options.stateFile ?? path.join(dir, '.inkstone-sync-state.json')) : null
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  const log = options.log ?? (() => {})

  if (!existsSync(dir)) {
    return {
      ok: true,
      dir,
      dryRun,
      total: 0,
      created: 0,
      updated: 0,
      unchanged: 0,
      skipped: 0,
      pending: 0,
      results: [],
    }
  }

  const relativeFiles = collectMarkdownFiles(dir)
  const state = force || !stateFile ? {} : loadSyncState(stateFile)
  const nextState = { ...state }

  const pending = []
  const results = []
  let skipped = 0

  for (const relativePath of relativeFiles) {
    const fullPath = path.join(dir, relativePath)
    const content = readFileSync(fullPath, 'utf8')
    if (!content.trim()) {
      skipped++
      results.push({
        relative_path: relativePath,
        action: 'skipped',
        reason: 'empty',
      })
      log(`[skip:empty] ${relativePath}`)
      continue
    }
    const classified = await classifyJournalEntry(relativePath, content)
    const prev = state[relativePath]
    if (
      !force
      && prev
      && prev.contentHash === classified.contentHash
      && prev.syncKey === classified.syncKey
      && prev.title === classified.title
      && prev.folder === classified.folder
    ) {
      skipped++
      results.push({
        relative_path: relativePath,
        sync_key: classified.syncKey,
        folder_path: classified.folder,
        title: classified.title,
        note_id: prev.noteId ?? '',
        action: 'skipped',
        reason: 'unchanged_local',
      })
      log(`[skip:local] ${relativePath} -> ${classified.folder}/${classified.title}`)
      continue
    }

    pending.push({ ...classified, content })
  }

  let created = 0
  let updated = 0
  let unchanged = 0
  let pendingCount = 0

  if (pending.length > 0) {
    if (dryRun && (!token || transport === 'mcp')) {
      for (const entry of pending) {
        pendingCount++
        results.push({
          relative_path: entry.relativePath,
          sync_key: entry.syncKey,
          folder_path: entry.folder,
          title: entry.title,
          action: 'pending',
          dry_run: true,
        })
        log(`[dry-run:pending] ${entry.relativePath} -> ${entry.folder}/${entry.title} (${entry.syncKey})`)
      }
    } else {
      if (!token) {
        throw new Error('Missing --token or INKSTONE_API_TOKEN (ink_...)')
      }

      let stateMutated = false
      try {
        if (transport === 'api') {
          const batchSize = 25
          for (let i = 0; i < pending.length; i += batchSize) {
            const chunk = pending.slice(i, i + batchSize)
            const synced = await syncViaApi({ base, token, entries: chunk, dryRun, fetchImpl })
            for (let j = 0; j < synced.length; j++) {
              const item = synced[j]
              const source = chunk[j]
              results.push(item)
              if (item.action === 'created') created++
              else if (item.action === 'updated') updated++
              else if (item.action === 'unchanged') unchanged++
              log(`[${dryRun ? `dry-run:${item.action}` : item.action}] ${item.relative_path ?? source.relativePath} -> ${item.folder_path}/${item.title}`)
              if (!dryRun && stateFile && source && item.note_id) {
                nextState[source.relativePath] = {
                  contentHash: source.contentHash,
                  syncKey: source.syncKey,
                  title: source.title,
                  folder: source.folder,
                  noteId: item.note_id,
                  updatedAt: Date.now(),
                }
                stateMutated = true
              }
            }
          }
        } else {
          for (const entry of pending) {
            const item = await syncEntryViaMcp({ base, token, entry, fetchImpl })
            results.push(item)
            if (item.action === 'created') created++
            else if (item.action === 'updated') updated++
            else if (item.action === 'unchanged') unchanged++
            log(`[${item.action}] ${item.relative_path} -> ${item.folder_path}/${item.title}`)
            if (stateFile) {
              nextState[entry.relativePath] = {
                contentHash: entry.contentHash,
                syncKey: entry.syncKey,
                title: entry.title,
                folder: entry.folder,
                noteId: item.note_id,
                updatedAt: Date.now(),
              }
              stateMutated = true
            }
          }
        }
      } finally {
        if (!dryRun && stateFile && stateMutated) {
          saveSyncState(stateFile, nextState)
        }
      }
    }
  }

  return {
    ok: true,
    dir,
    dryRun,
    total: relativeFiles.length,
    created,
    updated,
    unchanged,
    skipped,
    pending: pendingCount,
    results,
  }
}

function parseCliArgs(argv) {
  const arg = (name, def = undefined) => {
    const idx = argv.indexOf(`--${name}`)
    return idx === -1 ? def : argv[idx + 1]
  }
  return {
    help: argv.includes('--help') || argv.includes('-h'),
    dir: arg('dir') ?? process.env.INKSTONE_JOURNAL_DIR ?? defaultJournalDir(),
    base: arg('base') ?? process.env.INKSTONE_BASE ?? 'http://localhost:7712',
    token: arg('token') ?? process.env.INKSTONE_API_TOKEN ?? '',
    stateFile: arg('state-file'),
    noState: argv.includes('--no-state'),
    transport: arg('transport') ?? 'api',
    dryRun: argv.includes('--dry-run'),
    force: argv.includes('--force'),
  }
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2))
  if (opts.help) {
    console.log(
      [
        'Usage: node scripts/ray-journal-sync.mjs [options]',
        '  --dir <path>         Journal directory (default: ~/.orca/bots/ray/memory/journal)',
        '  --base <url>         Inkstone base URL (default: http://localhost:7712)',
        '  --token <ink_...>    Inkstone API token (or INKSTONE_API_TOKEN env)',
        '  --transport <api|mcp> Sync transport (default: api)',
        '  --state-file <path>  Local hash cache path',
        '  --no-state           Disable local hash cache',
        '  --dry-run            Report planned changes without writing',
        '  --force              Ignore local hash cache and re-check all files',
      ].join('\n'),
    )
    return
  }

  const summary = await runJournalSync({
    ...opts,
    log: (line) => console.log(line),
  })
  console.log(
    `[sync] total=${summary.total} created=${summary.created} updated=${summary.updated} unchanged=${summary.unchanged} skipped=${summary.skipped} pending=${summary.pending} dryRun=${summary.dryRun}`,
  )
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(`[sync] error: ${err instanceof Error ? err.message : String(err)}`)
    process.exit(1)
  })
}
