#!/usr/bin/env node
// Local-only non-LLM baseline for the wiki decision model: TF-IDF over
// Korean character n-grams (2-4 per whitespace token) + token unigrams, with
// three dependency-free classifiers (Multinomial Naive Bayes, softmax
// logistic regression via AdaGrad, cosine nearest-centroid).
//
// Runs Stratified k-fold CV on the FULL exported eval sets (no sampling) and
// reports the same metrics as decision-model-bench.mjs: accuracy, macro-F1,
// 10-bin ECE before/after temperature scaling, coverage vs auto-handling
// accuracy at T=0.70/0.80/0.85/0.90, top confusion pairs, per-note predict
// latency. Temperature T is fitted per fold on an inner calibration split of
// the training fold (no test leakage); the classifier is then retrained on
// the full training fold and evaluated on the untouched test fold.
//
// Usage:
//   node scripts/decision-model-tfidf-bench.mjs --task router-l1
//   node scripts/decision-model-tfidf-bench.mjs --task body-l2 [--folds 5] [--seed 42]
//   node scripts/decision-model-tfidf-bench.mjs --input /path/file.jsonl [--clf nb,logreg,centroid]
//
// Data/results stay under /tmp/decision-model-eval and must never be committed.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'

function arg(name, def = undefined) {
  const i = process.argv.indexOf(`--${name}`)
  if (i === -1) return def
  const v = process.argv[i + 1]
  return v === undefined || v.startsWith('--') ? true : v
}

const task = arg('task', '')
const inputArg = arg('input', '')
const folds = Math.max(2, Number(arg('folds', 5)) || 5)
const seed = Number(arg('seed', 42)) || 42
const minDf = Math.max(1, Number(arg('min-df', 2)) || 2)
const maxFeatures = Number(arg('max-features', 200000)) || 200000
const clfArg = String(arg('clf', 'nb,logreg,centroid') || '')
const clfs = clfArg === true ? ['nb', 'logreg', 'centroid'] : clfArg.split(',').map((s) => s.trim()).filter(Boolean)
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

/** Token unigrams + char n-grams (2-4) of each whitespace token. */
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

/**
 * Vectorizer fitted on a training fold only (no leakage). Sublinear TF,
 * smooth IDF, L2-normalized TF-IDF rows, plus raw-count sparse rows for NB.
 */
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
    transform(f) {
      const ind = []
      const val = []
      const cntInd = []
      const cntVal = []
      for (const [k, tf] of f) {
        const i = index.get(k)
        if (i === undefined) continue
        ind.push(i)
        val.push((1 + Math.log(tf)) * idf[i])
        cntInd.push(i)
        cntVal.push(tf)
      }
      const norm = Math.sqrt(val.reduce((a, b) => a + b * b, 0)) || 1
      return {
        ind: Int32Array.from(ind),
        val: Float64Array.from(val, (v) => v / norm),
        cntInd: Int32Array.from(cntInd),
        cntVal: Float64Array.from(cntVal),
      }
    },
  }
}

/** Deterministic stratified k-fold assignment (seeded round-robin per class). */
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

/** Stratified 75/25 inner split for temperature calibration. */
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

function labelsOf(rows) { return [...new Set(rows.map((r) => r.label))].sort() }

function softmax(logits) {
  const mx = Math.max(...logits)
  const exps = logits.map((x) => Math.exp(x - mx))
  const sum = exps.reduce((a, b) => a + b, 0)
  return exps.map((x) => x / sum)
}

// --- classifiers: fit(trainDocs, trainY) -> model with scores(doc) -> logits ---

/** Multinomial NB on raw counts; logits are class joint log-likelihoods. */
function fitNB(trainDocs, trainY, K, nFeatures) {
  const alpha = 0.2
  const counts = Array.from({ length: K }, () => new Float64Array(nFeatures))
  const classN = new Float64Array(K)
  for (let d = 0; d < trainDocs.length; d++) {
    const k = trainY[d]
    classN[k]++
    const { cntInd, cntVal } = trainDocs[d]
    for (let j = 0; j < cntInd.length; j++) counts[k][cntInd[j]] += cntVal[j]
  }
  const prior = [...classN].map((n) => Math.log(Math.max(n, 1) / trainDocs.length))
  const flp = counts.map((c) => {
    const total = c.reduce((a, b) => a + b, 0)
    const denom = total + alpha * nFeatures
    const lg = new Float64Array(nFeatures)
    for (let i = 0; i < nFeatures; i++) lg[i] = Math.log((c[i] + alpha) / denom)
    return lg
  })
  return {
    scores(doc) {
      const out = new Array(K)
      for (let k = 0; k < K; k++) {
        let s = prior[k]
        const lg = flp[k]
        const { cntInd, cntVal } = doc
        for (let j = 0; j < cntInd.length; j++) s += cntVal[j] * lg[cntInd[j]]
        out[k] = s
      }
      return out
    },
  }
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
  }
}

/** Cosine nearest-centroid on TF-IDF; logits are cosine similarities. */
function fitCentroid(trainDocs, trainY, K) {
  const sums = Array.from({ length: K }, () => new Map())
  const classN = new Float64Array(K)
  for (let d = 0; d < trainDocs.length; d++) {
    const k = trainY[d]
    classN[k]++
    const { ind, val } = trainDocs[d]
    const m = sums[k]
    for (let j = 0; j < ind.length; j++) m.set(ind[j], (m.get(ind[j]) ?? 0) + val[j])
  }
  const centroids = sums.map((m, k) => {
    const n = classN[k] || 1
    let norm = 0
    for (const [, v] of m) norm += (v / n) * (v / n)
    norm = Math.sqrt(norm) || 1
    return { m, n, norm }
  })
  return {
    scores(doc) {
      const out = new Array(K)
      for (let k = 0; k < K; k++) {
        const { m, n, norm } = centroids[k]
        let s = 0
        const { ind, val } = doc
        for (let j = 0; j < ind.length; j++) {
          const c = m.get(ind[j])
          if (c !== undefined) s += (c / n) * val[j]
        }
        out[k] = s / norm
      }
      return out
    },
  }
}

const FITTERS = {
  nb: (docs, y, K, V) => fitNB(docs, y, K, V),
  logreg: (docs, y, K, V) => fitLogReg(docs, y, K, V),
  centroid: (docs, y, K) => fitCentroid(docs, y, K),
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

function percentile(sorted, p) {
  if (!sorted.length) return null
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))]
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
  return { ece, bins }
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

function thresholdsTable(rows, confKey) {
  return [0.7, 0.8, 0.85, 0.9].map((T) => {
    const covered = rows.filter((r) => r[confKey] >= T)
    const ok = covered.filter((r) => r.predictedLabel === r.label).length
    return { T, coverage: rows.length ? covered.length / rows.length : 0, covered: covered.length, autoAccuracy: covered.length ? ok / covered.length : 0 }
  })
}

/** Full CV run for one classifier; returns pooled metrics over test folds. */
function runClf(name, rows, labels, featAll, foldRows) {
  const labelIdx = new Map(labels.map((l, i) => [l, i]))
  const K = labels.length
  const testAll = []
  const predictMs = []
  let fitMs = 0
  const foldTemperatures = []
  for (let f = 0; f < foldRows.length; f++) {
    const test = foldRows[f]
    const train = rows.filter((r) => !test.includes(r))
    const inner = innerSplit(train, seed + f * 101)
    const vec = fitVectorizer(inner.train.map((r) => featAll.get(r.id)))
    const trDocs = inner.train.map((r) => vec.transform(featAll.get(r.id)))
    const trY = inner.train.map((r) => labelIdx.get(r.label))
    const calDocs = inner.cal.map((r) => vec.transform(featAll.get(r.id)))
    const calY = inner.cal.map((r) => labelIdx.get(r.label))
    let t0 = performance.now()
    const tmpModel = FITTERS[name](trDocs, trY, K, vec.nFeatures)
    const T = fitTemperature(calDocs.map((d) => tmpModel.scores(d)), calY)
    foldTemperatures.push(T)
    const fullDocs = train.map((r) => vec.transform(featAll.get(r.id)))
    const fullY = train.map((r) => labelIdx.get(r.label))
    const model = FITTERS[name](fullDocs, fullY, K, vec.nFeatures)
    fitMs += performance.now() - t0
    for (const r of test) {
      t0 = performance.now()
      const doc = vec.transform(features(r.state))
      const logits = model.scores(doc)
      predictMs.push(performance.now() - t0)
      const pRaw = softmax(logits)
      const pCal = softmax(logits.map((x) => x / T))
      let pr = 0, pc = 0
      for (let k = 1; k < K; k++) { if (pRaw[k] > pRaw[pr]) pr = k; if (pCal[k] > pCal[pc]) pc = k }
      testAll.push({
        id: r.id, label: r.label,
        predictedLabel: labels[pc],
        confidence: pRaw[pc],
        calibratedConfidence: pCal[pc],
        correct: labels[pc] === r.label,
      })
    }
  }
  const n = testAll.length
  const accuracy = testAll.filter((r) => r.correct).length / n
  const { ece: eceRaw } = ece10(testAll.map((r) => r.confidence), testAll.map((r) => r.correct))
  const { ece: eceCal } = ece10(testAll.map((r) => r.calibratedConfidence), testAll.map((r) => r.correct))
  const confusion = new Map()
  for (const r of testAll) {
    if (r.predictedLabel !== r.label) {
      const key = `${r.label} -> ${r.predictedLabel}`
      confusion.set(key, (confusion.get(key) ?? 0) + 1)
    }
  }
  const perClass = labels.map((l) => {
    const rs = testAll.filter((r) => r.label === l)
    return { label: l, n: rs.length, accuracy: rs.length ? rs.filter((r) => r.correct).length / rs.length : 0 }
  })
  const predSorted = [...predictMs].sort((a, b) => a - b)
  return {
    name,
    accuracy,
    macroF1: macroF1(testAll),
    eceRaw,
    eceCal,
    meanConfidenceRaw: testAll.reduce((a, r) => a + r.confidence, 0) / n,
    meanConfidenceCal: testAll.reduce((a, r) => a + r.calibratedConfidence, 0) / n,
    foldTemperatures,
    thresholdsCal: thresholdsTable(testAll, 'calibratedConfidence'),
    thresholdsRaw: thresholdsTable(testAll, 'confidence'),
    perClass,
    topConfusions: [...confusion.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([pair, cnt]) => ({ pair, n: cnt })),
    predictMsPerNote: percentile(predSorted, 50) ?? 0,
    fitMsTotal: Math.round(fitMs),
    folds,
    testN: n,
  }
}

function printResult(name, m) {
  const pct = (x) => `${(x * 100).toFixed(1)}%`
  console.log(`\n== ${name} ==`)
  console.log(`accuracy: ${pct(m.accuracy)}  macro-F1: ${(m.macroF1 * 100).toFixed(1)}%  (test n=${m.testN}, ${m.folds}-fold stratified CV)`)
  console.log(`ECE(10-bin): raw ${(m.eceRaw * 100).toFixed(2)}% -> calibrated ${(m.eceCal * 100).toFixed(2)}%  (fold T=${m.foldTemperatures.map((t) => t.toFixed(2)).join('/')})`)
  console.log(`mean confidence: raw ${pct(m.meanConfidenceRaw)} -> calibrated ${pct(m.meanConfidenceCal)}`)
  console.log(`predict latency: ${m.predictMsPerNote.toFixed(3)} ms/note  fit: ${m.fitMsTotal} ms total`)
  console.log('per-class:')
  for (const c of m.perClass) console.log(`  ${pct(c.accuracy).padStart(7)}  ${String(c.n).padStart(4)}  ${c.label}`)
  console.log('threshold | coverage | auto-accuracy (calibrated)')
  for (const t of m.thresholdsCal) console.log(`  T=${t.T.toFixed(2)}   | ${pct(t.coverage).padStart(8)} | ${pct(t.autoAccuracy)}`)
  if (m.topConfusions.length) {
    console.log('top confusions:')
    for (const c of m.topConfusions) console.log(`  ${String(c.n).padStart(4)}  ${c.pair}`)
  }
}

const inputPath = resolveInput()
const rows = loadRows(inputPath)
const labels = labelsOf(rows)
const featAll = new Map(rows.map((r) => [r.id, features(r.state)]))
const foldRows = stratifiedFolds(rows, folds, seed)
console.log(`[tfidf-bench] dataset=${basename(inputPath)} rows=${rows.length} classes=${labels.length} folds=${folds} seed=${seed} clfs=${clfs.join(',')}`)

const results = []
for (const name of clfs) {
  if (!FITTERS[name]) { console.error(`Unknown classifier: ${name}`); process.exit(1) }
  const m = runClf(name, rows, labels, featAll, foldRows)
  printResult(name, m)
  results.push(m)
}

const summary = {
  runAt: new Date().toISOString(),
  dataset: inputPath,
  task: task || null,
  rows: rows.length,
  labels,
  folds,
  seed,
  featureSpec: 'token unigrams + char n-grams 2-4, min_df=2, sublinear TF, smooth IDF, L2 norm',
  classifiers: results,
}
const outPath = `${inputPath}.tfidf-cv.json`
mkdirSync(dirname(outPath), { recursive: true })
writeFileSync(outPath, JSON.stringify(summary, null, 2))
console.log(`[tfidf-bench] wrote summary -> ${outPath}`)
