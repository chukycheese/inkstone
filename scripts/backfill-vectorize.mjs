// One-time backfill of the Vectorize index `inkstone-notes` from D1 (issue #39).
//
// D1 `ai_note_embeddings` stays the source of truth: this script reads it with
// read-only SELECTs (`wrangler d1 execute inkstone-db --remote --json`), decodes
// the float32 BLOBs, and upserts them through
// `npx wrangler vectorize upsert inkstone-notes --file <ndjson> --batch-size 1000`
// (the Workers API caps one upsert at 1,000 vectors). Vector ids are the note
// ids — `notes.id` is a globally unique TEXT primary key (36 bytes, inside the
// 64-byte id limit) — and every vector carries `metadata: { user_id }`, the
// pre-filter all read paths use.
//
// Manual, owner-run, one account at a time. Never wired into the Worker, a
// route or a cron, so nothing can invoke it implicitly; D1 is never written.
//
// Usage:
//   node scripts/backfill-vectorize.mjs                  # prints per-account counts, uploads nothing
//   node scripts/backfill-vectorize.mjs --user-id <id>   # upserts that account's vectors
//        [--dry-run] [--out-dir /tmp/vectorize-backfill] [--limit N] [--batch-size N]
//
// After the run, verify with `npx wrangler vectorize info inkstone-notes`
// (vectors upserted vs D1 row count) and a spot-check
// `npx wrangler vectorize list-vectors inkstone-notes --limit 3`.

import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const D1_DATABASE = 'inkstone-db'
const INDEX_NAME = 'inkstone-notes'
const UPSERT_BATCH_LIMIT = 1_000
const DEFAULT_BATCH_SIZE = 1_000
const DEFAULT_OUT_DIR = '/tmp/vectorize-backfill'
const USER_ID_RE = /^[A-Za-z0-9_.:@-]{1,128}$/

function parseCliArgs(argv) {
  const arg = (name, def = undefined) => {
    const i = argv.indexOf(`--${name}`)
    if (i === -1) return def
    const v = argv[i + 1]
    return v === undefined || v.startsWith('--') ? true : v
  }
  const has = (name) => argv.includes(`--${name}`)
  return {
    userIdArg: arg('user-id'),
    outDirArg: arg('out-dir', DEFAULT_OUT_DIR),
    dryRun: has('dry-run'),
    limit: Number(arg('limit', 0)) || 0,
    batchSize: Number(arg('batch-size', DEFAULT_BATCH_SIZE)) || DEFAULT_BATCH_SIZE,
  }
}

async function runD1(sql) {
  const out = execFileSync('npx', [
    'wrangler', 'd1', 'execute', D1_DATABASE, '--remote', '--json', '--command', sql,
  ], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, shell: process.platform === 'win32' })
  const parsed = JSON.parse(out)
  const results = Array.isArray(parsed) ? parsed[0]?.results : parsed?.[0]?.results
  if (!results) throw new Error('Unexpected wrangler d1 output shape')
  return results
}

function sqlString(value) {
  return `'${String(value).replaceAll("'", "''")}'`
}

/** Read-only per-account row counts so the caller picks a user_id explicitly. */
async function printAccountSummary() {
  console.log('[backfill] no --user-id given; production D1 has multiple accounts')
  const counts = await runD1(
    'SELECT user_id, COUNT(*) AS n FROM ai_note_embeddings GROUP BY user_id ORDER BY n DESC',
  )
  for (const row of counts) console.log(`  ${String(row.n).padStart(6)}  ${row.user_id}`)
  console.log('[backfill] re-run with --user-id <id> to upsert exactly one account')
}

/**
 * Decodes the `hex(vector)` string back to the float32 values the Worker
 * stored (`encodeVector` writes a little-endian Float32Array buffer). hex()
 * keeps BLOBs out of JSON, where byte values would be ambiguous; rows with a
 * malformed length are skipped so one bad row cannot abort the backfill.
 */
function decodeVectorHex(hex) {
  if (typeof hex !== 'string' || hex.length === 0 || hex.length % 8 !== 0) return null
  const bytes = new Uint8Array(hex.length / 2)
  for (let i = 0; i < bytes.length; i++) {
    const byte = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16)
    if (Number.isNaN(byte)) return null
    bytes[i] = byte
  }
  return Array.from(new Float32Array(bytes.buffer))
}

async function upsertBatch(vectors, outDir, index, dryRun) {
  const file = join(outDir, `vectors-${String(index).padStart(5, '0')}.ndjson`)
  const lines = vectors.map((vector) => JSON.stringify(vector))
  writeFileSync(file, lines.join('\n') + '\n')
  if (dryRun) {
    console.log(`[backfill] [dry-run] wrote ${vectors.length} vectors to ${file}`)
    return
  }
  execFileSync('npx', [
    'wrangler', 'vectorize', 'upsert', INDEX_NAME,
    '--file', file, '--batch-size', String(vectors.length),
  ], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, shell: process.platform === 'win32' })
  console.log(`[backfill] upserted ${vectors.length} vectors (${file})`)
}

async function backfillUser(userId, args) {
  const batchSize = Math.max(1, Math.min(UPSERT_BATCH_LIMIT, Math.trunc(args.batchSize)))
  mkdirSync(args.outDir, { recursive: true })

  // Keyset paging over the (user_id, note_id) primary key: a stable cursor
  // that never rescans or re-upserts rows already sent.
  let cursor = ''
  let batchIndex = 0
  let upserted = 0
  let skipped = 0
  for (;;) {
    const rows = await runD1([
      `SELECT note_id, user_id, hex(vector) AS vector_hex FROM ai_note_embeddings`,
      `WHERE user_id = ${sqlString(userId)} AND note_id > ${sqlString(cursor)}`,
      `ORDER BY note_id ASC LIMIT ${batchSize}`,
    ].join(' '))
    if (!rows.length) break

    const vectors = []
    for (const row of rows) {
      const values = decodeVectorHex(row.vector_hex)
      if (!values) { skipped++; continue }
      vectors.push({ id: row.note_id, values, metadata: { user_id: row.user_id } })
    }
    if (vectors.length) await upsertBatch(vectors, args.outDir, batchIndex++, args.dryRun)
    upserted += vectors.length

    if (args.limit && upserted >= args.limit) {
      console.log(`[backfill] --limit ${args.limit} reached; stopping`)
      break
    }
    if (rows.length < batchSize) break
    cursor = rows[rows.length - 1].note_id
  }
  console.log(`[backfill] user ${userId}: ${upserted} vectors upserted` +
    (skipped ? `, ${skipped} malformed rows skipped` : ''))
}

async function main() {
  const args = parseCliArgs(process.argv.slice(2))
  const userId = args.userIdArg === undefined || args.userIdArg === false || args.userIdArg === ''
    ? null
    : String(args.userIdArg)
  if (userId === null) {
    await printAccountSummary()
    return
  }
  if (!USER_ID_RE.test(userId)) {
    console.error(`[backfill] --user-id must match ${USER_ID_RE} (got ${JSON.stringify(userId.slice(0, 32))})`)
    process.exit(1)
  }
  if (args.batchSize > UPSERT_BATCH_LIMIT) {
    console.error(`[backfill] --batch-size is capped at ${UPSERT_BATCH_LIMIT} (the Workers API upsert limit)`)
    process.exit(1)
  }
  await backfillUser(userId, args)
}

await main()
