#!/usr/bin/env node
// Local-only Phase 0/0.5 benchmark for the wiki decision model.
//
// Primary provider `nvidia-logprobs`: NVIDIA NIM OpenAI-compatible
// chat/completions with max_tokens=1, temperature=0, logprobs=true,
// top_logprobs=20. Choice-letter token logprobs are softmax-renormalized into
// per-choice probabilities -> accuracy, 10-bin ECE, coverage vs auto-handling
// accuracy at T=0.70/0.80/0.85/0.90, latency p50/p95, usage/cost estimate.
//
// Phase 0.5 additions:
//   --permutations k   cyclic option-order permutations averaged per note
//                      (probability space) to cancel first-option bias.
//   --few-shot k       k shortest-state examples per class, taken from rows
//                      NOT in the stratified eval sample (no data leakage).
//   --calibrate        2-fold cross-fit temperature scaling; reports raw vs
//                      calibrated 10-bin ECE and thresholds.
//
// Usage:
//   node scripts/decision-model-bench.mjs --task router-l1 --limit 40
//   node scripts/decision-model-bench.mjs --task body-l2 --limit 40 --permutations 3
//   node scripts/decision-model-bench.mjs --task router-l1 --limit 40 \
//        --permutations 3 --few-shot 1 --calibrate --model nemotron-3.5-lightning-30b-a3b
//   node scripts/decision-model-bench.mjs --input /path/to/file.jsonl ...
//   node scripts/decision-model-bench.mjs --provider gradiated   # stub, needs GRADIATED_API_KEY
//   node scripts/decision-model-bench.mjs --provider cloudflare-clef --clef-model clef-2 --task router-l1 --limit 40
//   node scripts/decision-model-bench.mjs --provider cloudflare-clef --clef-model clef-flash --task body-l2
//        cloudflare-clef builds the same choice question/criteria as
//        src/worker/lib/clef-folder-classifier.ts (no permutations/few-shot/calibration).
//
// NVIDIA_API_KEY or ~/.config/opencode/secrets/nvidia.token feeds nvidia-logprobs;
// cloudflare-clef reads CLOUDFLARE_API_TOKEN + CLOUDFLARE_ACCOUNT_ID.
// Never logs token values. Data/results stay under /tmp/decision-model-eval.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, dirname, basename } from 'node:path'

function arg(name, def = undefined) {
  const i = process.argv.indexOf(`--${name}`)
  if (i === -1) return def
  const v = process.argv[i + 1]
  return v === undefined || v.startsWith('--') ? true : v
}
function has(name) { return process.argv.includes(`--${name}`) }

const provider = arg('provider', 'nvidia-logprobs')
const task = arg('task', '')
const inputArg = arg('input', '')
const limit = Number(arg('limit', 0)) || 0
const concurrency = Math.max(1, Number(arg('concurrency', 2)) || 2)
const timeoutMs = Number(arg('timeout-ms', 60000)) || 60000
const maxRetries = Number(arg('max-retries', 6)) || 0
const minDelayMs = Math.max(0, Number(arg('min-delay-ms', 0)) || 0)
const outArg = arg('out', '')
const runLabel = String(arg('label', '') || '')
const modelArg = arg('model', '')
const clefModelArg = String(arg('clef-model', 'clef-2') || 'clef-2')
const permutations = Math.max(1, Number(arg('permutations', 1)) || 1)
const fewShotK = Math.max(0, Number(arg('few-shot', 0)) || 0)
const fewShotChars = Math.max(80, Number(arg('few-shot-chars', 320)) || 320)
const calibrate = has('calibrate')
const seed = Number(arg('seed', 42)) || 42
const TMP_DIR = '/tmp/decision-model-eval'

const CLASS_DESC = {
  '01 Concepts': '기술·AI·데이터 개념 정리 노트',
  '02 Papers': '논문·연구 자료 노트',
  '05 Resources': '참고 리소스(도구·데이터·AI 자료) 모음',
  '07 Body': '신체 자세·통증·운동 교정 노트',
  '10 English': '영어 학습 노트',
  '98 Logs': '일상 로그·활동 기록',
  '전신교정': '전신 자세·체형 교정',
  '골반·허리': '골반·허리 통증과 교정',
  '목·어깨': '목·어깨 통증과 교정',
  '스트레칭·회복': '스트레칭·유연성·회복',
  '하체·코어': '하체·코어 강화',
  '관절·말단': '손목·발목 등 관절·말단 부위',
  '혼합': '여러 부위를 다루는 혼합 운동',
}

const CLEF_MODELS = {
  'clef-2': { id: '@cf/cloudflare/clef-2', selector: 'clef-2', neuronsPerMTokens: 21818, usdPerMTokens: 0.24, contextTokens: 65536 },
  'clef-flash': { id: '@cf/cloudflare/clef-flash', selector: 'clef-flash', neuronsPerMTokens: 3455, usdPerMTokens: 0.038, contextTokens: 24576 },
}
const CLEF_FOLDER_INSTRUCTIONS = '이 노트가 개인 위키에서 어느 최상위 폴더에 속하는지 고르세요. 제목과 본문 내용을 근거로 가장 잘 맞는 폴더 하나를 선택하세요.'


function resolveInput() {
  if (inputArg && inputArg !== true) return inputArg
  if (task) return join(TMP_DIR, `${task}.jsonl`)
  console.error('Provide --task router-l1|body-l2 or --input <file.jsonl>')
  process.exit(1)
}

function loadRows(path) {
  const lines = readFileSync(path, 'utf8').split('\n').filter((l) => l.trim())
  const rows = lines.map((l) => JSON.parse(l))
  if (!rows.length) { console.error(`Empty dataset: ${path}`); process.exit(1) }
  return rows
}

/** letter -> label, validated for consistency across rows */
function choiceMap(rows) {
  const m = new Map()
  for (const r of rows) {
    const prev = m.get(r.expected_output)
    if (prev && prev !== r.label) {
      console.error(`Inconsistent mapping for letter ${r.expected_output}: ${prev} vs ${r.label}`)
      process.exit(1)
    }
    m.set(r.expected_output, r.label)
  }
  return [...m.entries()].sort((a, b) => a[0].localeCompare(b[0]))
}

/** Deterministic PRNG so few-shot selection and fold splits are reproducible. */
function mulberry32(s) {
  let a = s >>> 0
  return () => {
    a |= 0; a = (a + 0x6D2B79F5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function stratifiedSample(rows, max) {
  if (!max || rows.length <= max) return rows
  const byLabel = new Map()
  for (const r of rows) {
    if (!byLabel.has(r.label)) byLabel.set(r.label, [])
    byLabel.get(r.label).push(r)
  }
  const groups = [...byLabel.values()]
  const out = []
  let i = 0
  while (out.length < max && groups.some((g) => g.length)) {
    const g = groups[i % groups.length]
    const next = g.shift()
    if (next) out.push(next)
    i++
  }
  return out
}

/** Rotate the canonical choice list left by r; prompt letters re-assigned A.. */
function rotateChoices(choices, r) {
  const n = choices.length
  const k = ((r % n) + n) % n
  return choices.slice(k).concat(choices.slice(0, k))
}

function letterAt(i) { return String.fromCharCode(65 + i) }

/**
 * Few-shot examples per class from rows NOT in the eval sample (leakage guard).
 * Deterministic: shortest-state first per class.
 */
function selectFewShot(allRows, sample, choices, k) {
  if (!k) return []
  const sampleIds = new Set(sample.map((r) => r.id))
  const labels = new Set(choices.map(([, l]) => l))
  const pool = new Map()
  for (const r of allRows) {
    if (sampleIds.has(r.id) || !labels.has(r.label)) continue
    if (!pool.has(r.label)) pool.set(r.label, [])
    pool.get(r.label).push(r)
  }
  const out = []
  for (const [label, rows] of pool) {
    rows.sort((a, b) => a.state.length - b.state.length)
    for (const r of rows.slice(0, k)) {
      out.push({ label, id: r.id, title: r.title, state: r.state.slice(0, fewShotChars) })
    }
  }
  return out
}

function buildPrompt(choices, state, opts = {}) {
  const rotation = opts.rotation ?? 0
  const ordered = rotateChoices(choices, rotation)
  const lines = ordered.map(([letter, label], i) =>
    `${letterAt(i)}. ${label}${CLASS_DESC[label] ? ` — ${CLASS_DESC[label]}` : ''}`)
  const parts = []
  if (opts.fewShot?.length) {
    const labelIdx = new Map(ordered.map(([, label], i) => [label, i]))
    const blocks = opts.fewShot.map((ex, i) => {
      const idx = labelIdx.get(ex.label)
      const letter = idx === undefined ? '?' : letterAt(idx)
      return `[Example ${i + 1}]\nNote:\n${ex.state}\nAnswer: ${letter}`
    })
    parts.push(`Examples:\n${blocks.join('\n\n')}`)
  }
  parts.push(`Note:\n${state}`)
  const tail = opts.fewShot?.length ? 'Answer:' : 'Answer letter:'
  return [
    { role: 'system', content: 'You are a strict single-token classifier for a personal wiki. Choose exactly one option letter. Reply with only the letter, nothing else.' },
    { role: 'user', content: `Options:\n${lines.join('\n')}\n\n${parts.join('\n\n')}\n\n${tail}` },
  ]
}


function loadToken() {
  if (process.env.NVIDIA_API_KEY) return process.env.NVIDIA_API_KEY
  try {
    return readFileSync(join(homedir(), '.config/opencode/secrets/nvidia.token'), 'utf8').trim()
  } catch { return '' }
}

/** Default model chain from opencode.json + known-good fallbacks. */
function candidateModels() {
  const fallbacks = [
    { model: 'z-ai/glm-5.3-flash', thinkingOff: true },
    { model: 'nvidia/nemotron-3.5-lightning-30b-a3b', thinkingOff: true },
    { model: 'nvidia/nemotron-3.5-super-vl-120b-a12b', thinkingOff: false },
  ]
  if (modelArg && modelArg !== true) {
    const names = modelArg.includes('/') ? [modelArg] : [modelArg, `nvidia/${modelArg}`]
    return names.map((m) => ({ model: m, thinkingOff: true }))
  }
  let configured
  try {
    const cfg = JSON.parse(readFileSync(join(homedir(), '.config/opencode/opencode.json'), 'utf8'))
    configured = String(cfg.model ?? '').replace(/^nvidia\//, '')
  } catch { /* ignore */ }
  if (process.env.NVIDIA_MODEL) configured = process.env.NVIDIA_MODEL.replace(/^nvidia\//, '')
  if (configured && configured !== fallbacks[0].model) fallbacks.unshift({ model: configured, thinkingOff: true })
  return fallbacks
}

async function chatOnce(baseUrl, token, model, messages, opts = {}) {
  const body = {
    model,
    messages,
    max_tokens: opts.max_tokens ?? 1,
    temperature: 0,
    logprobs: true,
    top_logprobs: 20,
  }
  if (opts.thinkingOff) body.chat_template_kwargs = { thinking: false }
  const ctrl = new AbortController()
  const t = setTimeout(() => ctrl.abort(new Error(`timeout after ${timeoutMs}ms`)), timeoutMs)
  const started = Date.now()
  try {
    const res = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    })
    const text = await res.text()
    let json = null
    try { json = JSON.parse(text) } catch { /* keep null */ }
    return { ok: res.ok, status: res.status, json, ms: Date.now() - started, retryAfter: res.headers.get('retry-after') }
  } catch (e) {
    return { ok: false, status: 0, json: null, ms: Date.now() - started, error: e?.message ?? String(e) }
  } finally {
    clearTimeout(t)
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** Request with retry/backoff for 429/5xx/network. Non-retryable: 400/401/403/404/410. */
async function chatWithRetry(ctx, messages, opts = {}) {
  const attempts = []
  for (let i = 0; i <= maxRetries; i++) {
    const r = await chatOnce(ctx.baseUrl, ctx.token, ctx.model, messages, { ...ctx.variant, ...opts })
    attempts.push({ status: r.status, ms: r.ms, error: r.error })
    if (r.ok) return { ...r, attempts }
    if (r.status === 0 || r.status === 429 || r.status >= 500) {
      const wait = r.retryAfter ? Number(r.retryAfter) * 1000 : Math.min(2000 * 2 ** i, 30000) + Math.random() * 1000
      if (i < maxRetries) await sleep(wait)
      continue
    }
    return { ...r, attempts }
  }
  return { ok: false, status: attempts.at(-1)?.status ?? 0, json: null, attempts }
}


/** Map one top-logprob token to a choice letter (case-insensitive), else null. */
function tokenToLetter(tok, n) {
  const t = String(tok ?? '').replace(/^[▁Ġ\s]+/, '').trim()
  if (!/^[A-Za-z]$/.test(t)) return null
  const up = t.toUpperCase()
  const idx = up.charCodeAt(0) - 65
  return idx >= 0 && idx < n ? up : null
}

/**
 * Softmax-renormalized probabilities over choice letters from top_logprobs,
 * returned as an array aligned to the ordered (possibly rotated) choices.
 * Case variants of a letter are summed in linear space; letters absent from
 * top-20 get min(present) - 5 nats (documented approximation).
 */
function extractProbs(orderedChoices, lpEntry) {
  const n = orderedChoices.length
  const top = lpEntry?.top_logprobs ?? []
  const sampled = lpEntry?.token
  const raw = new Map()
  let minLog = Infinity
  for (const t of top) {
    const letter = tokenToLetter(t.token, n)
    if (!letter) continue
    minLog = Math.min(minLog, t.logprob)
    raw.set(letter, (raw.get(letter) ?? 0) + Math.exp(t.logprob))
  }
  if (!raw.size && tokenToLetter(sampled, n)) {
    raw.set(tokenToLetter(sampled, n), Math.exp(lpEntry.logprob ?? -1))
    minLog = lpEntry.logprob ?? -1
  }
  if (!raw.size) return null
  const floor = (Number.isFinite(minLog) ? minLog : -20) - 5
  const logs = Array.from({ length: n }, (_, i) => (raw.has(letterAt(i)) ? Math.log(raw.get(letterAt(i))) : floor))
  const mx = Math.max(...logs)
  const exps = logs.map((x) => Math.exp(x - mx))
  const sum = exps.reduce((a, b) => a + b, 0)
  const probs = exps.map((x) => x / sum)
  let pred = 0
  for (let i = 1; i < n; i++) if (probs[i] > probs[pred]) pred = i
  return { probs, predictedIdx: pred, confidence: probs[pred], mergedCase: raw.size < n ? true : undefined }
}


function percentile(sorted, p) {
  if (!sorted.length) return null
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return sorted[idx]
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
  bins.forEach((b) => { if (b.n) ece += (b.n / total) * Math.abs(b.correct / b.n - b.conf / b.n) })
  return { ece, bins }
}

function computeMetrics(results, choices, confKey = 'confidence', pricing = null) {
  const valid = results.filter((r) => r.status === 'ok' && typeof r[confKey] === 'number')
  const failed = results.filter((r) => r.status === 'http_error')
  const parseFailed = results.filter((r) => r.status === 'parse_error')
  const correct = valid.filter((r) => r.predicted === r.expected)
  const acc = valid.length ? correct.length / valid.length : 0

  const perClass = new Map()
  for (const [, label] of choices) perClass.set(label, { n: 0, correct: 0 })
  for (const r of valid) { const c = perClass.get(r.label); c.n++; if (r.predicted === r.expected) c.correct++ }

  const confusion = new Map()
  for (const r of valid) {
    if (r.predicted !== r.expected) {
      const key = `${r.label} -> ${choices.find(([l]) => l === r.predicted)?.[1] ?? r.predicted}`
      confusion.set(key, (confusion.get(key) ?? 0) + 1)
    }
  }

  const f1s = choices.map(([letter]) => {
    let tp = 0, fp = 0, fn = 0
    for (const r of valid) {
      if (r.predicted === letter && r.expected === letter) tp++
      else if (r.predicted === letter && r.expected !== letter) fp++
      else if (r.predicted !== letter && r.expected === letter) fn++
    }
    const prec = tp + fp ? tp / (tp + fp) : 0
    const rec = tp + fn ? tp / (tp + fn) : 0
    return prec + rec ? (2 * prec * rec) / (prec + rec) : 0
  })
  const macroF1 = f1s.length ? f1s.reduce((a, b) => a + b, 0) / f1s.length : 0

  const { ece, bins } = ece10(valid.map((r) => r[confKey]), valid.map((r) => r.correct))

  const thresholds = [0.7, 0.8, 0.85, 0.9].map((T) => {
    const covered = valid.filter((r) => r[confKey] >= T)
    const cCorrect = covered.filter((r) => r.predicted === r.expected).length
    return {
      T,
      coverage: valid.length ? covered.length / valid.length : 0,
      covered: covered.length,
      autoAccuracy: covered.length ? cCorrect / covered.length : 0,
    }
  })

  const lat = valid.map((r) => r.latencyMs).sort((a, b) => a - b)
  const callLat = valid.flatMap((r) => r.callLatenciesMs ?? [r.latencyMs]).sort((a, b) => a - b)
  const usage = results.reduce((acc, r) => ({
    prompt: acc.prompt + (r.usage?.prompt_tokens ?? 0),
    completion: acc.completion + (r.usage?.completion_tokens ?? 0),
  }), { prompt: 0, completion: 0 })
  const inputPerM = pricing?.inputPerM ?? 0.02
  const neuronPerM = pricing?.neuronsPerM ?? null

  return {
    samples: results.length,
    valid: valid.length,
    httpFailures: failed.length,
    parseFailures: parseFailed.length,
    accuracy: acc,
    macroF1,
    meanConfidence: valid.length ? valid.reduce((a, r) => a + r[confKey], 0) / valid.length : 0,
    perClass: choices.map(([, label]) => {
      const c = perClass.get(label)
      return { label, n: c.n, correct: c.correct, accuracy: c.n ? c.correct / c.n : 0 }
    }),
    topConfusions: [...confusion.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6)
      .map(([pair, n]) => ({ pair, n })),
    ece,
    bins: bins.map((b, i) => ({ lo: i / 10, hi: (i + 1) / 10, n: b.n, acc: b.n ? b.correct / b.n : 0, avgConf: b.n ? b.conf / b.n : 0 })),
    thresholds,
    latencyMs: { p50: percentile(lat, 50), p95: percentile(lat, 95), mean: lat.length ? lat.reduce((a, b) => a + b, 0) / lat.length : 0 },
    perCallLatencyMs: { p50: percentile(callLat, 50), p95: percentile(callLat, 95) },
    usage,
    estCostUsd: {
      inputAt002perM: (usage.prompt * inputPerM) / 1e6,
      inputPerM,
      neurons: neuronPerM === null ? null : (usage.prompt * neuronPerM) / 1e6,
      note: pricing?.note ?? 'linden-1 $0.02/1M input tokens 환산 (output tokens 별도)',
    },
  }
}


/**
 * Temperature scaling fitted on log-prob "logits": p_i ∝ exp(log_i / T).
 * Grid search minimizing NLL; argmax is invariant so accuracy is unchanged.
 */
function softmaxScale(logs, T) {
  const scaled = logs.map((x) => x / T)
  const mx = Math.max(...scaled)
  const exps = scaled.map((x) => Math.exp(x - mx))
  const sum = exps.reduce((a, b) => a + b, 0)
  return exps.map((x) => x / sum)
}

function nllAt(rows, T) {
  let nll = 0
  for (const r of rows) {
    const p = softmaxScale(r.logs, T)[r.expectedIdx] ?? 1e-12
    nll -= Math.log(Math.max(p, 1e-12))
  }
  return nll / rows.length
}

function fitTemperature(rows) {
  if (!rows.length) return 1
  let best = { T: 1, nll: Infinity }
  for (let T = 0.1; T <= 5.0001; T += 0.02) {
    const nll = nllAt(rows, T)
    if (nll < best.nll) best = { T: Math.round(T * 100) / 100, nll }
  }
  return best.T
}

/** 2-fold cross-fit: fit T on one half, apply to the other, then swap. */
function calibrateCrossFold(results, choices, seedValue) {
  const valid = results.filter((r) => r.status === 'ok' && Array.isArray(r.logs))
  if (valid.length < 4) return null
  const rnd = mulberry32(seedValue)
  const byLabel = new Map()
  for (let i = 0; i < valid.length; i++) {
    const l = valid[i].label
    if (!byLabel.has(l)) byLabel.set(l, [])
    byLabel.get(l).push(i)
  }
  const folds = [[], []]
  for (const group of byLabel.values()) {
    for (let i = group.length - 1; i > 0; i--) {
      const j = Math.floor(rnd() * (i + 1))
      ;[group[i], group[j]] = [group[j], group[i]]
    }
    group.forEach((idx, k) => folds[k % 2].push(idx))
  }
  const foldTemperatures = []
  for (const [fi, fold] of folds.entries()) {
    const T = fitTemperature(fold.map((i) => valid[i]))
    foldTemperatures.push({ fold: fi, n: fold.length, T })
    for (const i of folds[1 - fi]) {
      const probs = softmaxScale(valid[i].logs, T)
      let pred = 0
      for (let k = 1; k < probs.length; k++) if (probs[k] > probs[pred]) pred = k
      valid[i].calibratedConfidence = probs[pred]
    }
  }
  const cal = computeMetrics(results, choices, 'calibratedConfidence')
  return {
    method: '2-fold cross-fit temperature scaling (fit on fold A -> apply to B, swap)',
    foldTemperatures,
    metrics: cal,
  }
}


async function runNvidiaLogprobs(rows, allRows, choices) {
  const token = loadToken()
  if (!token) {
    console.error('Missing NVIDIA_API_KEY or ~/.config/opencode/secrets/nvidia.token')
    process.exit(1)
  }
  const baseUrl = (process.env.NVIDIA_BASE_URL ?? 'https://integrate.api.nvidia.com/v1').replace(/\/$/, '')
  const fewShot = selectFewShot(allRows, rows, choices, fewShotK)
  if (fewShotK && !fewShot.length) console.warn('[bench] --few-shot requested but pool is empty (limit covers all rows); running without examples')
  const probePrompt = buildPrompt(choices, rows[0].state, { fewShot })
  const n = choices.length

  let ctx = null
  const attempts = []
  for (const cand of candidateModels()) {
    for (const variant of cand.thinkingOff ? [{ thinkingOff: true }, { thinkingOff: false }] : [{ thinkingOff: false }]) {
      const r = await chatWithRetry({ baseUrl, token, model: cand.model, variant }, probePrompt)
      const lp = r.json?.choices?.[0]?.logprobs?.content?.[0]
      const probs = lp ? extractProbs(choices, lp) : null
      const ok = r.ok && probs && probs.probs.filter((p) => p > 0).length >= 2
      attempts.push({ model: cand.model, thinkingOff: variant.thinkingOff ?? false, status: r.status, ms: r.ms, ok: !!ok, error: r.error ?? r.json?.detail ?? undefined })
      console.log(`[probe] ${cand.model}${variant.thinkingOff ? ' (thinking:off)' : ''} -> ${ok ? 'OK' : `fail (HTTP ${r.status}${r.error ? `, ${r.error}` : ''})`}`)
      if (ok) { ctx = { model: cand.model, variant }; break }
    }
    if (ctx) break
  }
  if (!ctx) {
    console.error('No NVIDIA model produced choice-letter logprobs. Attempts:')
    for (const a of attempts) console.error(`  - ${a.model} thinkingOff=${a.thinkingOff} HTTP=${a.status} ${a.error ?? ''}`)
    process.exit(2)
  }
  console.log(`[bench] model=${ctx.model} thinkingOff=${ctx.variant.thinkingOff ?? false} concurrency=${concurrency} permutations=${permutations} few-shot=${fewShot.length}${fewShot.length ? ` (${fewShotK}/class)` : ''}`)

  const labelIdx = new Map(choices.map(([, label], i) => [label, i]))
  const queue = rows.map((row, i) => ({ row, i }))
  const results = new Array(rows.length)
  let done = 0
  async function worker() {
    while (queue.length) {
      const { row, i } = queue.shift()
      const permProbs = Array.from({ length: n }, () => 0)
      let totalMs = 0
      let permsUsed = 0
      const callLatencies = []
      let usageAcc = { prompt: 0, completion: 0 }
      let failure = null
      for (let r = 0; r < permutations && !failure; r++) {
        if (minDelayMs > 0) await sleep(minDelayMs)
        const messages = buildPrompt(choices, row.state, { rotation: r, fewShot })
        const res = await chatWithRetry({ ...ctx, baseUrl, token }, messages)
        totalMs += res.ms
        callLatencies.push(res.ms)
        if (!res.ok) {
          if (permsUsed === 0) failure = { id: row.id, status: 'http_error', httpStatus: res.status, attempts: res.attempts, latencyMs: totalMs }
          break
        }
        const ch = res.json?.choices?.[0]
        const lp = ch?.logprobs?.content?.[0]
        const probs = extractProbs(rotateChoices(choices, r), lp)
        if (!probs) {
          // A permutation call whose top-20 logprobs contain no choice letter
          // (rare prose start). Keep going; drop the row only if none succeed.
          if (r === permutations - 1 && permsUsed === 0) {
            failure = { id: row.id, status: 'parse_error', sampled: lp?.token ?? ch?.message?.content ?? null, latencyMs: totalMs }
          }
          continue
        }
        for (let j = 0; j < n; j++) permProbs[(j + r) % n] += probs.probs[j]
        usageAcc.prompt += res.json?.usage?.prompt_tokens ?? 0
        usageAcc.completion += res.json?.usage?.completion_tokens ?? 0
        permsUsed++
      }
      if (failure) {
        results[i] = failure
      } else {
        const probsCanon = permProbs.map((p) => p / permsUsed)
        const logs = probsCanon.map((p) => Math.log(Math.max(p, 1e-12)))
        let pred = 0
        for (let k = 1; k < n; k++) if (probsCanon[k] > probsCanon[pred]) pred = k
        results[i] = {
          id: row.id, status: 'ok', label: row.label,
          expected: row.expected_output, predicted: choices[pred][0],
          predictedLabel: choices[pred][1],
          correct: choices[pred][0] === row.expected_output,
          confidence: probsCanon[pred],
          probs: Object.fromEntries(choices.map(([letter], k) => [letter, probsCanon[k]])),
          logs,
          expectedIdx: labelIdx.get(row.label),
          permsUsed,
          latencyMs: totalMs, callLatenciesMs: callLatencies,
          usage: { prompt_tokens: usageAcc.prompt, completion_tokens: usageAcc.completion },
        }
      }
      done++
      if (done % 10 === 0 || done === rows.length) console.log(`[bench] ${done}/${rows.length} done (x${permutations} perms)`)
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, rows.length) }, worker))

  const metrics = computeMetrics(results, choices)
  const calibration = calibrate ? calibrateCrossFold(results, choices, seed) : null
  return { metrics, results, model: ctx.model, thinkingOff: ctx.variant.thinkingOff ?? false, providerAttempts: attempts, fewShot, permutations, calibration }
}

async function runGradiated(_rows, _choices) {
  if (!process.env.GRADIATED_API_KEY) {
    console.error([
      'GRADIATED_API_KEY 가 설정되어 있지 않습니다.',
      '사용 방법: export GRADIATED_API_KEY=<key> 후 동일 명령을 실행하세요.',
      `동일 평가셋을 재사용합니다: ${TMP_DIR}/router-l1.jsonl, ${TMP_DIR}/body-l2.jsonl`,
      'nvidia-logprobs 결과와 정확도/ECE/커버리지를 같은 포맷으로 비교할 수 있습니다.',
    ].join('\n'))
    process.exit(1)
  }
  console.error('gradiated adapter: endpoint integration not implemented in Phase 0.')
  process.exit(1)
}

async function runCloudflareClef(rows, choices) {
  const spec = CLEF_MODELS[clefModelArg]
  if (!spec) {
    console.error(`Unknown --clef-model: ${clefModelArg} (expected clef-2 or clef-flash)`)
    process.exit(1)
  }
  const token = process.env.CLOUDFLARE_API_TOKEN?.trim()
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID?.trim()
  if (!token || !accountId) {
    console.error([
      'CLOUDFLARE_API_TOKEN 과 CLOUDFLARE_ACCOUNT_ID 가 필요합니다.',
      '사용 방법: export CLOUDFLARE_API_TOKEN=<token> CLOUDFLARE_ACCOUNT_ID=<account id> 후 동일 명령을 실행하세요.',
      `동일 평가셋: ${TMP_DIR}/router-l1.jsonl, ${TMP_DIR}/body-l2.jsonl`,
      `호출: POST https://api.cloudflare.com/client/v4/accounts/<id>/ai/run/${spec.id}`,
    ].join('\n'))
    process.exit(1)
  }
  const endpoint = `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/${spec.id}`
  const optionId = (letter) => `opt_${letter}`
  const letterByOption = new Map(choices.map(([letter]) => [optionId(letter), letter]))
  const criteria = {}
  for (const [letter, label] of choices) {
    const desc = CLASS_DESC[label]
    criteria[optionId(letter)] = desc && desc !== label ? `${label} — ${desc}` : label
  }
  const n = choices.length
  console.log(`[bench] cloudflare-clef model=${spec.id} selector=${spec.selector} concurrency=${concurrency}`)

  const queue = rows.map((row, i) => ({ row, i }))
  const results = new Array(rows.length)
  let done = 0

  async function callOnce(row) {
    const body = {
      model: spec.selector,
      state: row.state,
      questions: { folder: { type: 'choice', instructions: CLEF_FOLDER_INSTRUCTIONS, criteria } },
    }
    let last = { ok: false, status: 0, json: null, ms: 0, error: 'request failed', retryAfter: null }
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      const ctrl = new AbortController()
      const timer = setTimeout(() => ctrl.abort(new Error(`timeout after ${timeoutMs}ms`)), timeoutMs)
      const started = Date.now()
      try {
        const res = await fetch(endpoint, {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          signal: ctrl.signal,
        })
        const text = await res.text()
        let json = null
        try { json = JSON.parse(text) } catch { json = null }
        const errText = Array.isArray(json?.errors)
          ? json.errors.map((e) => e?.message).filter(Boolean).join('; ')
          : undefined
        last = {
          ok: res.ok && json?.success !== false,
          status: res.status,
          json,
          ms: Date.now() - started,
          retryAfter: res.headers.get('retry-after'),
          error: errText || undefined,
        }
      } catch (e) {
        last = { ok: false, status: 0, json: null, ms: Date.now() - started, error: e?.message ?? String(e), retryAfter: null }
      } finally {
        clearTimeout(timer)
      }
      if (last.ok) return last
      if (last.status === 0 || last.status === 429 || last.status >= 500) {
        if (attempt < maxRetries) {
          const wait = last.retryAfter ? Number(last.retryAfter) * 1000 : Math.min(2000 * 2 ** attempt, 30000) + Math.random() * 1000
          await sleep(wait)
        }
        continue
      }
      return last
    }
    return last
  }

  async function worker() {
    while (queue.length) {
      const { row, i } = queue.shift()
      const res = await callOnce(row)
      const payload = res.json?.result ?? res.json
      const answer = payload?.answers?.folder
      const probsByLetter = {}
      let predictedLetter = null
      if (res.ok && answer && typeof answer === 'object' && answer.choice !== undefined) {
        const rawProbs = answer.probabilities && typeof answer.probabilities === 'object' ? answer.probabilities : {}
        for (const [option, value] of Object.entries(rawProbs)) {
          const letter = letterByOption.get(option)
          if (!letter || typeof value !== 'number' || !Number.isFinite(value)) continue
          probsByLetter[letter] = Math.max(0, Math.min(1, value))
        }
        const chosen = String(answer.choice)
        predictedLetter = letterByOption.get(chosen) ?? (choices.some(([letter]) => letter === chosen) ? chosen : null)
        if (predictedLetter) {
          if (typeof probsByLetter[predictedLetter] !== 'number') {
            const conf = typeof answer.confidence === 'number' && Number.isFinite(answer.confidence)
              ? Math.max(0, Math.min(1, answer.confidence))
              : 0
            probsByLetter[predictedLetter] = conf
          }
        }
      }
      if (!res.ok) {
        results[i] = { id: row.id, status: 'http_error', httpStatus: res.status, error: res.error, latencyMs: res.ms }
      } else if (!predictedLetter) {
        results[i] = { id: row.id, status: 'parse_error', sampled: answer?.choice ?? null, latencyMs: res.ms }
      } else {
        const probs = {}
        for (let k = 0; k < n; k++) {
          const letter = choices[k][0]
          probs[letter] = probsByLetter[letter] ?? 0
        }
        const logs = choices.map(([letter]) => Math.log(Math.max(probs[letter], 1e-12)))
        results[i] = {
          id: row.id,
          status: 'ok',
          label: row.label,
          expected: row.expected_output,
          predicted: predictedLetter,
          predictedLabel: choices.find(([letter]) => letter === predictedLetter)?.[1] ?? predictedLetter,
          correct: predictedLetter === row.expected_output,
          confidence: probs[predictedLetter],
          probs,
          logs,
          expectedIdx: choices.findIndex(([, label]) => label === row.label),
          latencyMs: res.ms,
          callLatenciesMs: [res.ms],
          usage: {
            prompt_tokens: Number(payload?.usage?.input_tokens) || 0,
            completion_tokens: Number(payload?.usage?.output_tokens) || 0,
          },
        }
      }
      done++
      if (done % 10 === 0 || done === rows.length) console.log(`[bench] ${done}/${rows.length} done`)
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, rows.length) }, worker))

  const metrics = computeMetrics(results, choices, 'confidence', {
    inputPerM: spec.usdPerMTokens,
    neuronsPerM: spec.neuronsPerMTokens,
    note: `${spec.selector} $${spec.usdPerMTokens}/1M input tokens, output free`,
  })
  return {
    metrics,
    results,
    model: spec.id,
    clefModel: spec.selector,
    thinkingOff: null,
    providerAttempts: [],
    fewShot: [],
    permutations: 1,
    calibration: null,
  }
}


function printTable(name, m, label = '') {
  const pct = (x) => `${(x * 100).toFixed(1)}%`
  console.log(`\n== ${name}${label ? ` [${label}]` : ''} ==`)
  console.log(`accuracy: ${pct(m.accuracy)}  macro-F1: ${pct(m.macroF1)}  meanConf: ${pct(m.meanConfidence)}  (valid ${m.valid}/${m.samples}, http-fail ${m.httpFailures}, parse-fail ${m.parseFailures})`)
  console.log(`ECE(10-bin): ${(m.ece * 100).toFixed(2)}%   latency/note p50=${m.latencyMs.p50}ms p95=${m.latencyMs.p95}ms   per-call p50=${m.perCallLatencyMs.p50}ms p95=${m.perCallLatencyMs.p95}ms`)
  console.log('per-class:')
  for (const c of m.perClass) console.log(`  ${pct(c.accuracy).padStart(7)}  ${String(c.n).padStart(4)}  ${c.label}`)
  if (m.topConfusions.length) {
    console.log('top confusions:')
    for (const c of m.topConfusions) console.log(`  ${String(c.n).padStart(3)}  ${c.pair}`)
  }
  console.log('threshold | coverage | auto-accuracy')
  for (const t of m.thresholds) console.log(`  T=${t.T.toFixed(2)}   | ${pct(t.coverage).padStart(8)} | ${pct(t.autoAccuracy)}`)
  console.log(`usage: ${m.usage.prompt} prompt + ${m.usage.completion} completion tokens  | est. cost ≈ $${m.estCostUsd.inputAt002perM.toFixed(4)} (${m.estCostUsd.note})${typeof m.estCostUsd.neurons === 'number' ? `  | neurons ≈ ${m.estCostUsd.neurons.toFixed(1)}` : ''}`)
}


const rows = loadRows(resolveInput())
const allRows = rows
const choices = choiceMap(rows)
const sample = stratifiedSample(rows, limit)
console.log(`[bench] dataset=${basename(resolveInput())} rows=${rows.length} sampled=${sample.length} classes=${choices.length} provider=${provider} perms=${permutations} few-shot=${fewShotK} calibrate=${calibrate}`)

let out
if (provider === 'nvidia-logprobs') out = await runNvidiaLogprobs(sample, allRows, choices)
else if (provider === 'cloudflare-clef') out = await runCloudflareClef(sample, choices)
else if (provider === 'gradiated') await runGradiated(sample, choices)
else { console.error(`Unknown provider: ${provider}`); process.exit(1) }

printTable(basename(resolveInput()), out.metrics, 'raw')
if (out.calibration) {
  console.log(`[calibration] ${out.calibration.method}`)
  for (const f of out.calibration.foldTemperatures) console.log(`  fold ${f.fold} (n=${f.n}) -> T=${f.T}`)
  printTable(basename(resolveInput()), out.calibration.metrics, `calibrated (T=${out.calibration.foldTemperatures.map((f) => f.T).join('/')})`)
}
const summary = {
  runAt: new Date().toISOString(),
  dataset: resolveInput(),
  task: task || null,
  runLabel: runLabel || null,
  provider,
  model: out.model,
  clefModel: out.clefModel ?? null,
  thinkingOff: out.thinkingOff ?? null,
  sampled: sample.length,
  permutations: out.permutations ?? permutations,
  fewShot: { k: fewShotK, examples: out.fewShot ?? [] },
  calibration: out.calibration ? {
    method: out.calibration.method,
    foldTemperatures: out.calibration.foldTemperatures,
    metrics: out.calibration.metrics,
  } : null,
  classOrder: Object.fromEntries(choices),
  metrics: out.metrics,
  providerAttempts: out.providerAttempts,
  rows: out.results,
}
const outPath = outArg && outArg !== true
  ? outArg
  : `${resolveInput()}.bench-${provider}${runLabel ? `-${runLabel}` : ''}.json`
mkdirSync(dirname(outPath), { recursive: true })
writeFileSync(outPath, JSON.stringify(summary, null, 2))
console.log(`[bench] wrote summary -> ${outPath}`)
