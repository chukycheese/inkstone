#!/usr/bin/env node
// Local-only trainer for the decision model Phase 1 shadow artifacts.
// Reads the per-account JSONL exported by decision-model-export.mjs and builds
// the compact FolderClassifierModel artifact consumed by
// src/worker/lib/folder-classifier.ts: TF-IDF (token unigrams + Korean char
// n-grams 2-4) + softmax logistic regression (AdaGrad, L2) + temperature
// scaling fitted on pooled out-of-fold logits from a stratified 2-fold split.
//
// Reports 5-fold CV accuracy, macro-F1, 10-bin ECE (raw vs calibrated),
// threshold coverage/auto-accuracy, and the artifact size in KB.
//
// Safe by default: nothing is written (and nothing is ever uploaded) without
// --out. --emit-sql additionally writes a ready-to-run local .sql for a
// deliberate manual install into production D1 via wrangler.
//
// Usage:
//   node scripts/decision-model-train.mjs --task router-l1                    # dry-run report
//   node scripts/decision-model-train.mjs --task body-l2 --out /tmp/m.json    # + writes artifact
//   flags: [--user-id <id>] [--input file.jsonl] [--max-features 4000]
//          [--min-df 2] [--threshold 0.8] [--folds 5] [--seed 42] [--dry-run] [--emit-sql]

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'

function arg(name, def = undefined) {
  const i = process.argv.indexOf(`--${name}`)
  if (i === -1) return def
  const v = process.argv[i + 1]
  return v === undefined || v.startsWith('--') ? true : v
}
function has(name) { return process.argv.includes(`--${name}`) }

const task = arg('task', '')
const inputArg = arg('input', '')
const userIdArg = arg('user-id')
const outPath = arg('out', '')
const emitSql = has('emit-sql')
const dryRun = has('dry-run')
const minDf = Math.max(1, Number(arg('min-df', 2)) || 2)
const maxFeatures = Math.max(50, Number(arg('max-features', 4000)) || 4000)
const threshold = Math.min(1, Math.max(0.5, Number(arg('threshold', 0.8)) || 0.8))
const folds = Math.max(2, Number(arg('folds', 5)) || 5)
const seed = Number(arg('seed', 42)) || 42
const MODEL_VERSION = 1
const TMP_DIR = '/tmp/decision-model-eval'

function mulberry32(s) {
  let a = s >>> 0
  return () => {
    a |= 0; a = (a + 0x6D2B79F5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function resolveInput() {
  if (inputArg && inputArg !== true) return inputArg
  if (task) return join(TMP_DIR, `${task}.jsonl`)
  console.error('Provide --task router-l1|body-l2 or --input <file.jsonl>')
  process.exit(1)
}

function loadRows(path) {
  const rows = readFileSync(path, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l))
  if (!rows.length) { console.error(`Empty dataset: ${path}`); process.exit(1) }
  return rows
}

/** Token unigrams + char n-grams (2-4) per whitespace token, matching the worker inference. */
function features(state) {
  const out = new Map()
  const bump = (k) => out.set(k, (out.get(k) ?? 0) + 1)
  for (const tok of String(state).toLowerCase().normalize('NFC').split(/\s+/).filter(Boolean)) {
    if (tok.length <= 24) bump(tok)
    for (let n = 2; n <= 4; n++) {
      if (tok.length < n) continue
      for (let i = 0; i + n <= tok.length; i++) bump(tok.slice(i, i + n))
    }
  }
  return out
}

/** Vectorizer fitted on the given rows only; sublinear TF, smooth IDF, L2 rows. */
function fitVectorizer(featMaps) {
  const df = new Map()
  for (const f of featMaps) for (const k of f.keys()) df.set(k, (df.get(k) ?? 0) + 1)
  let vocab = [...df.entries()].filter(([, c]) => c >= minDf)
  if (vocab.length > maxFeatures) {
    vocab.sort((a, b) => b[1] - a[1])
    vocab = vocab.slice(0, maxFeatures)
  }
  const index = new Map(vocab.map(([k], i) => [k, i]))
  const idf = vocab.map(([, c]) => Math.log((1 + featMaps.length) / (1 + c)) + 1)
  return {
    nFeatures: index.size,
    vocabKeys: vocab.map(([k]) => k),
    idf,
    transform(f) {
      const ind = []
      const val = []
      for (const [k, tf] of f) {
        const i = index.get(k)
        if (i === undefined) continue
        ind.push(i)
        val.push((1 + Math.log(tf)) * idf[i])
      }
      const norm = Math.sqrt(val.reduce((a, b) => a + b * b, 0)) || 1
      return {
        ind: Int32Array.from(ind),
        val: Float64Array.from(val, (v) => v / norm),
      }
    },
  }
}

function stratifiedFolds(rows, k, seedValue) {
  const rnd = mulberry32(seedValue)
  const byLabel = new Map()
  for (const r of rows) {
    if (!byLabel.has(r.label)) byLabel.set(r.label, [])
    byLabel.get(r.label).push(r)
  }
  const foldRows = Array.from({ length: k }, () => [])
  for (const group of byLabel.values()) {
    for (let i = group.length - 1; i > 0; i--) {
      const j = Math.floor(rnd() * (i + 1))
      ;[group[i], group[j]] = [group[j], group[i]]
    }
    group.forEach((r, i) => foldRows[i % k].push(r))
  }
  return foldRows
}

/** Stratified 75/25 inner split for per-fold temperature calibration (CV only). */
function innerSplit(rows, seedValue) {
  const rnd = mulberry32(seedValue)
  const byLabel = new Map()
  for (const r of rows) {
    if (!byLabel.has(r.label)) byLabel.set(r.label, [])
    byLabel.get(r.label).push(r)
  }
  const train = []
  const cal = []
  for (const group of byLabel.values()) {
    for (let i = group.length - 1; i > 0; i--) {
      const j = Math.floor(rnd() * (i + 1))
      ;[group[i], group[j]] = [group[j], group[i]]
    }
    const cut = Math.max(1, Math.round(group.length * 0.75))
    train.push(...group.slice(0, cut))
    if (group.length > cut) cal.push(...group.slice(cut))
  }
  return { train, cal: cal.length ? cal : train }
}

function softmax(logits) {
  const mx = Math.max(...logits)
  const exps = logits.map((x) => Math.exp(x - mx))
  const sum = exps.reduce((a, b) => a + b, 0) || 1
  return exps.map((x) => x / sum)
}

/** Softmax logistic regression on TF-IDF; full-batch AdaGrad, L2 regularized. */
function fitLogReg(trainDocs, trainY, K, nFeatures) {
  const epochs = 200
  const lr0 = 0.5
  const l2 = 1e-4
  const W = Array.from({ length: K }, () => new Float64Array(nFeatures))
  const b = new Float64Array(K)
  const G = Array.from({ length: K }, () => new Float64Array(nFeatures))
  const Gb = new Float64Array(K)
  const gradW = Array.from({ length: K }, () => new Float64Array(nFeatures))
  const gradB = new Float64Array(K)
  const N = trainDocs.length
  for (let ep = 0; ep < epochs; ep++) {
    for (let k = 0; k < K; k++) { gradW[k].fill(0); gradB[k] = 0 }
    for (let d = 0; d < N; d++) {
      const doc = trainDocs[d]
      const logits = new Array(K)
      for (let k = 0; k < K; k++) {
        let s = b[k]
        const w = W[k]
        const { ind, val } = doc
        for (let j = 0; j < ind.length; j++) s += w[ind[j]] * val[j]
        logits[k] = s
      }
      const p = softmax(logits)
      const yk = trainY[d]
      for (let k = 0; k < K; k++) {
        const g = p[k] - (k === yk ? 1 : 0)
        if (g === 0) continue
        gradB[k] += g
        const { ind, val } = doc
        const gw = gradW[k]
        for (let j = 0; j < ind.length; j++) gw[ind[j]] += g * val[j]
      }
    }
    const scale = 1 / N
    for (let k = 0; k < K; k++) {
      const w = W[k]
      const gw = gradW[k]
      const gacc = G[k]
      for (let i = 0; i < nFeatures; i++) {
        const g = gw[i] * scale + l2 * w[i]
        if (g === 0) continue
        gacc[i] += g * g
        w[i] -= (lr0 / Math.sqrt(gacc[i] + 1e-8)) * g
      }
      const gb = gradB[k] * scale
      Gb[k] += gb * gb
      b[k] -= (lr0 / Math.sqrt(Gb[k] + 1e-8)) * gb
    }
  }
  return {
    scores(doc) {
      const out = new Array(K)
      for (let k = 0; k < K; k++) {
        let s = b[k]
        const w = W[k]
        const { ind, val } = doc
        for (let j = 0; j < ind.length; j++) s += w[ind[j]] * val[j]
        out[k] = s
      }
      return out
    },
    weights: W,
    bias: b,
  }
}

/** Grid-search T minimizing NLL of softmax(logits / T) against true labels. */
function fitTemperature(logitsList, yList) {
  let best = { T: 1, nll: Infinity }
  for (let T = 0.02; T <= 200; T *= 1.03) {
    let nll = 0
    for (let i = 0; i < logitsList.length; i++) {
      const p = softmax(logitsList[i].map((x) => x / T))[yList[i]] ?? 1e-12
      nll -= Math.log(Math.max(p, 1e-12))
    }
    nll /= logitsList.length
    if (nll < best.nll) best = { T: Math.round(T * 100) / 100, nll }
  }
  return best.T
}

function ece10(confidences, corrects) {
  const bins = Array.from({ length: 10 }, () => ({ n: 0, conf: 0, correct: 0 }))
  for (let i = 0; i < confidences.length; i++) {
    const b = Math.min(9, Math.floor(confidences[i] * 10))
    bins[b].n++; bins[b].conf += confidences[i]
    if (corrects[i]) bins[b].correct++
  }
  const total = confidences.length || 1
  let ece = 0
  bins.forEach((bi) => { if (bi.n) ece += (bi.n / total) * Math.abs(bi.correct / bi.n - bi.conf / bi.n) })
  return ece
}

function macroF1(rows) {
  const labels = [...new Set(rows.map((r) => r.label))].sort()
  const f1s = []
  for (const l of labels) {
    let tp = 0, fp = 0, fn = 0
    for (const r of rows) {
      if (r.predictedLabel === l && r.label === l) tp++
      else if (r.predictedLabel === l && r.label !== l) fp++
      else if (r.predictedLabel !== l && r.label === l) fn++
    }
    const prec = tp + fp ? tp / (tp + fp) : 0
    const rec = tp + fn ? tp / (tp + fn) : 0
    f1s.push(prec + rec ? (2 * prec * rec) / (prec + rec) : 0)
  }
  return f1s.reduce((a, b) => a + b, 0) / f1s.length
}

const round4 = (x) => Math.round(x * 10000) / 10000

/** 5-fold CV with per-fold inner temperature, mirroring decision-model-tfidf-bench.mjs. */
function runCV(rows, labels, featAll, foldRows) {
  const labelIdx = new Map(labels.map((l, i) => [l, i]))
  const K = labels.length
  const testAll = []
  for (let f = 0; f < foldRows.length; f++) {
    const test = foldRows[f]
    const train = rows.filter((r) => !test.includes(r))
    const inner = innerSplit(train, seed + f * 101)
    const vec = fitVectorizer(inner.train.map((r) => featAll.get(r.id)))
    const tmpModel = fitLogReg(
      inner.train.map((r) => vec.transform(featAll.get(r.id))),
      inner.train.map((r) => labelIdx.get(r.label)), K, vec.nFeatures,
    )
    const T = fitTemperature(
      inner.cal.map((r) => tmpModel.scores(vec.transform(featAll.get(r.id)))),
      inner.cal.map((r) => labelIdx.get(r.label)),
    )
    const model = fitLogReg(
      train.map((r) => vec.transform(featAll.get(r.id))),
      train.map((r) => labelIdx.get(r.label)), K, vec.nFeatures,
    )
    for (const r of test) {
      const pCal = softmax(model.scores(vec.transform(featAll.get(r.id))).map((x) => x / T))
      let pc = 0
      for (let k = 1; k < K; k++) if (pCal[k] > pCal[pc]) pc = k
      testAll.push({ label: r.label, predictedLabel: labels[pc], calibratedConfidence: pCal[pc], correct: labels[pc] === r.label })
    }
  }
  const covered = testAll.filter((r) => r.calibratedConfidence >= threshold)
  return {
    n: testAll.length,
    accuracy: testAll.filter((r) => r.correct).length / testAll.length,
    macroF1: macroF1(testAll),
    eceCalibrated: ece10(testAll.map((r) => r.calibratedConfidence), testAll.map((r) => r.correct)),
    coverage: testAll.length ? covered.length / testAll.length : 0,
    autoAccuracy: covered.length ? covered.filter((r) => r.correct).length / covered.length : 0,
  }
}

/**
 * Final artifact: full-data vectorizer + full-data LogReg weights, with T
 * fitted on pooled out-of-fold logits from a stratified 2-fold split so the
 * stored temperature is not fitted on the weights' own training logits.
 */
function buildArtifact(rows, labels, featAll, userId) {
  const labelIdx = new Map(labels.map((l, i) => [l, i]))
  const K = labels.length
  const vec = fitVectorizer(rows.map((r) => featAll.get(r.id)))
  const docs = rows.map((r) => vec.transform(featAll.get(r.id)))
  const y = rows.map((r) => labelIdx.get(r.label))
  const halves = stratifiedFolds(rows, 2, seed)
  const oofLogits = new Map()
  for (let h = 0; h < 2; h++) {
    const heldOut = halves[h]
    const trainRows = rows.filter((r) => !heldOut.includes(r))
    const m = fitLogReg(trainRows.map((r) => vec.transform(featAll.get(r.id))), trainRows.map((r) => labelIdx.get(r.label)), K, vec.nFeatures)
    for (const r of heldOut) oofLogits.set(r.id, m.scores(vec.transform(featAll.get(r.id))))
  }
  const oof = rows.map((r) => oofLogits.get(r.id))
  const T = fitTemperature(oof, y)
  const final = fitLogReg(docs, y, K, vec.nFeatures)
  return {
    version: MODEL_VERSION,
    userId,
    task,
    threshold,
    temperature: T,
    labels,
    vocab: vec.vocabKeys,
    idf: vec.idf.map(round4),
    weights: final.weights.map((w) => [...w].map(round4)),
    bias: [...final.bias].map(round4),
    trainedAt: new Date().toISOString(),
    metrics: {},
  }
}

const inputPath = resolveInput()
const rows = loadRows(inputPath)
if (task !== 'router-l1' && task !== 'body-l2') {
  console.error('[train] --task must be router-l1 or body-l2 (it names the artifact and its app_meta key)')
  process.exit(1)
}
const rowUserIds = [...new Set(rows.map((r) => r.user_id).filter(Boolean))]
const userId = userIdArg && userIdArg !== true ? String(userIdArg) : (rowUserIds.length === 1 ? rowUserIds[0] : null)
if (!userId) {
  console.error('[train] --user-id is required: the JSONL carries mixed or unknown accounts. Phase 1 artifacts are per-account.')
  console.error('[train] exported user ids: ' + (rowUserIds.join(', ') || '(none found in rows)'))
  process.exit(1)
}
const labels = [...new Set(rows.map((r) => r.label))].sort()
if (labels.length < 2) { console.error('[train] dataset has fewer than 2 classes'); process.exit(1) }
const featAll = new Map(rows.map((r) => [r.id, features(r.state)]))
const foldRows = stratifiedFolds(rows, folds, seed)
console.log(`[train] dataset=${basename(inputPath)} rows=${rows.length} account=${userId} classes=${labels.length} max_features=${maxFeatures} min_df=${minDf} threshold=${threshold} folds=${folds} seed=${seed}`)

const cv = runCV(rows, labels, featAll, foldRows)
console.log(`[cv]   accuracy=${(cv.accuracy * 100).toFixed(1)}%  macro-F1=${(cv.macroF1 * 100).toFixed(1)}%  ECE(10-bin, calibrated)=${(cv.eceCalibrated * 100).toFixed(2)}%  n=${cv.n}`)
console.log(`[cv]   threshold=${threshold}: coverage=${(cv.coverage * 100).toFixed(1)}%  auto-accuracy=${(cv.autoAccuracy * 100).toFixed(1)}%`)

const artifact = buildArtifact(rows, labels, featAll, userId)
const json = JSON.stringify(artifact)
const kb = Buffer.byteLength(json, 'utf8') / 1024
console.log(`[train] artifact: labels=${artifact.labels.length} features=${artifact.vocab.length} temperature=${artifact.temperature} -> ${kb.toFixed(1)} KB`)
if (kb > 500) console.log('[train] WARNING: artifact > 500 KB; app_meta still holds it (D1 row cap 2 MB) but consider a smaller --max-features')

if (outPath && outPath !== true && !dryRun) {
  const clean = { ...artifact, metrics: { rows: rows.length, cv_accuracy: round4(cv.accuracy), cv_macro_f1: round4(cv.macroF1), cv_ece_calibrated: round4(cv.eceCalibrated), cv_coverage: round4(cv.coverage), cv_auto_accuracy: round4(cv.autoAccuracy), folds, seed, max_features: maxFeatures, min_df: minDf } }
  const outJson = JSON.stringify(clean)
  mkdirSync(dirname(outPath), { recursive: true })
  writeFileSync(outPath, outJson, 'utf8')
  console.log(`[train] wrote artifact (${(Buffer.byteLength(outJson, 'utf8') / 1024).toFixed(1)} KB) -> ${outPath}`)
  if (emitSql) {
    const sqlPath = `${outPath}.sql`
    const escaped = outJson.replaceAll("'", "''")
    const sql = `INSERT INTO app_meta (key, value) VALUES ('folder-classifier:model:${task}:${userId}', '${escaped}')\n ON CONFLICT(key) DO UPDATE SET value = excluded.value;\n`
    writeFileSync(sqlPath, sql, 'utf8')
    console.log(`[train] wrote install SQL -> ${sqlPath}`)
  }
  console.log('[train] manual install (deliberate, production D1 write):')
  console.log(`[train]   npx wrangler d1 execute inkstone-db --remote --file ${emitSql ? `${outPath}.sql` : '<out>.sql (re-run with --emit-sql)'}`)
} else {
  console.log('[train] dry-run: no artifact written. Re-run with --out <path> (and optionally --emit-sql) to write it locally.')
}
console.log('[train] upload is never automatic; the worker only reads app_meta keys folder-classifier:model:<task>:<userId>')
