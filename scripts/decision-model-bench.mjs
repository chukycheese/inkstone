#!/usr/bin/env node
// Local-only Phase 0 benchmark for the wiki decision model.
//
// Primary provider `nvidia-logprobs`: NVIDIA NIM OpenAI-compatible
// chat/completions with max_tokens=1, temperature=0, logprobs=true,
// top_logprobs=20. Choice-letter token logprobs are softmax-renormalized into
// per-choice probabilities -> accuracy, 10-bin ECE, coverage vs auto-handling
// accuracy at T=0.70/0.80/0.85/0.90, latency p50/p95, usage/cost estimate.
//
// Usage:
//   node scripts/decision-model-bench.mjs --task router-l1 --limit 40
//   node scripts/decision-model-bench.mjs --task body-l2 --limit 40
//   node scripts/decision-model-bench.mjs --input /path/to/file.jsonl ...
//   node scripts/decision-model-bench.mjs --provider gradiated   # stub, needs GRADIATED_API_KEY
//
// Token comes from NVIDIA_API_KEY or ~/.config/opencode/secrets/nvidia.token.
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
const maxRetries = Number(arg('max-retries', 4)) || 0
const outArg = arg('out', '')
const runLabel = String(arg('label', '') || '')
const modelArg = arg('model', '')
const TMP_DIR = '/tmp/decision-model-eval'

const CLASS_DESC = {
  '01 Concepts': '기술·AI·데이터 개념 정리 노트',
  '02 Papers': '논문·연구 자료 노트',
  '05 Resources': '참고 리소스(도구·데이터·AI 자료) 모음',
  '07 Body': '신체 자세·통증·운동 교정 노트',
  '10 English': '영어 학습 노트',
  '99 Logs': '일상 로그·활동 기록',
  '전신교정': '전신 자세·체형 교정',
  '골반·허리': '골반·허리 통증과 교정',
  '목·어깨': '목·어깨 통증과 교정',
  '스트레칭·회복': '스트레칭·유연성·회복',
  '하체·코어': '하체·코어 강화',
  '관절·말단': '손목·발목 등 관절·말단 부위',
  '혼합': '여러 부위를 다루는 혼합 운동',
}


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

function buildPrompt(choices, state) {
  const lines = choices.map(([letter, label]) => `${letter}. ${label}${CLASS_DESC[label] ? ` — ${CLASS_DESC[label]}` : ''}`)
  return [
    { role: 'system', content: 'You are a strict single-token classifier for a personal wiki. Choose exactly one option letter. Reply with only the letter, nothing else.' },
    { role: 'user', content: `Options:\n${lines.join('\n')}\n\nNote:\n${state}\n\nAnswer letter:` },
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
    return [{ model: modelArg, thinkingOff: true }, { model: modelArg, thinkingOff: false }, ...fallbacks.filter((f) => f.model !== modelArg)]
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
      const wait = r.retryAfter ? Number(r.retryAfter) * 1000 : Math.min(1000 * 2 ** i, 10000) + Math.random() * 500
      if (i < maxRetries) await sleep(wait)
      continue
    }
    return { ...r, attempts }
  }
  return { ok: false, status: attempts.at(-1)?.status ?? 0, json: null, attempts }
}


/** Map one top-logprob token to a choice letter (case-insensitive), else null. */
function tokenToLetter(tok, letters) {
  const t = String(tok ?? '').replace(/^[▁Ġ\s]+/, '').trim()
  if (!/^[A-Za-z]$/.test(t)) return null
  const up = t.toUpperCase()
  return letters.includes(up) ? up : null
}

/**
 * Softmax-renormalized probabilities over choice letters from top_logprobs.
 * Case variants of a letter are summed in linear space; letters absent from
 * top-20 get min(present) - 5 nats (documented approximation).
 */
function extractProbs(choices, lpEntry) {
  const letters = choices.map(([l]) => l)
  const top = lpEntry?.top_logprobs ?? []
  const sampled = lpEntry?.token
  const raw = new Map()
  let minLog = Infinity
  for (const t of top) {
    const letter = tokenToLetter(t.token, letters)
    if (!letter) continue
    minLog = Math.min(minLog, t.logprob)
    raw.set(letter, (raw.get(letter) ?? 0) + Math.exp(t.logprob))
  }
  if (!raw.size && tokenToLetter(sampled, letters)) {
    raw.set(tokenToLetter(sampled, letters), Math.exp(lpEntry.logprob ?? -1))
    minLog = lpEntry.logprob ?? -1
  }
  if (!raw.size) return null
  const floor = (Number.isFinite(minLog) ? minLog : -20) - 5
  const logs = letters.map((l) => (raw.has(l) ? Math.log(raw.get(l)) : floor))
  const mx = Math.max(...logs)
  const exps = logs.map((x) => Math.exp(x - mx))
  const sum = exps.reduce((a, b) => a + b, 0)
  const probs = new Map(letters.map((l, i) => [l, exps[i] / sum]))
  let pred = letters[0]
  for (const l of letters) if (probs.get(l) > probs.get(pred)) pred = l
  return { probs, predicted: pred, confidence: probs.get(pred), mergedCase: [...raw.keys()].length < letters.length ? true : undefined }
}


function percentile(sorted, p) {
  if (!sorted.length) return null
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return sorted[idx]
}

function computeMetrics(results, choices) {
  const valid = results.filter((r) => r.status === 'ok')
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

  const bins = Array.from({ length: 10 }, () => ({ n: 0, conf: 0, correct: 0 }))
  for (const r of valid) {
    const b = Math.min(9, Math.floor(r.confidence * 10))
    bins[b].n++; bins[b].conf += r.confidence
    if (r.predicted === r.expected) bins[b].correct++
  }
  let ece = 0
  bins.forEach((b) => { if (b.n) ece += (b.n / valid.length) * Math.abs(b.correct / b.n - b.conf / b.n) })

  const thresholds = [0.7, 0.8, 0.85, 0.9].map((T) => {
    const covered = valid.filter((r) => r.confidence >= T)
    const cCorrect = covered.filter((r) => r.predicted === r.expected).length
    return {
      T,
      coverage: valid.length ? covered.length / valid.length : 0,
      covered: covered.length,
      autoAccuracy: covered.length ? cCorrect / covered.length : 0,
    }
  })

  const lat = valid.map((r) => r.latencyMs).sort((a, b) => a - b)
  const usage = results.reduce((acc, r) => ({
    prompt: acc.prompt + (r.usage?.prompt_tokens ?? 0),
    completion: acc.completion + (r.usage?.completion_tokens ?? 0),
  }), { prompt: 0, completion: 0 })

  return {
    samples: results.length,
    valid: valid.length,
    httpFailures: failed.length,
    parseFailures: parseFailed.length,
    accuracy: acc,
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
    usage,
    estCostUsd: {
      inputAt002perM: (usage.prompt * 0.02) / 1e6,
      note: 'linden-1 $0.02/1M input tokens 환산 (output tokens 별도)',
    },
  }
}


async function runNvidiaLogprobs(rows, choices) {
  const token = loadToken()
  if (!token) {
    console.error('Missing NVIDIA_API_KEY or ~/.config/opencode/secrets/nvidia.token')
    process.exit(1)
  }
  const baseUrl = (process.env.NVIDIA_BASE_URL ?? 'https://integrate.api.nvidia.com/v1').replace(/\/$/, '')
  const probePrompt = buildPrompt(choices, rows[0].state)
  const letters = choices.map(([l]) => l)

  let ctx = null
  const attempts = []
  for (const cand of candidateModels()) {
    for (const variant of cand.thinkingOff ? [{ thinkingOff: true }, { thinkingOff: false }] : [{ thinkingOff: false }]) {
      const r = await chatOnce(baseUrl, token, cand.model, probePrompt, variant)
      const lp = r.json?.choices?.[0]?.logprobs?.content?.[0]
      const probs = lp ? extractProbs(choices, lp) : null
      const ok = r.ok && probs && [...probs.probs.keys()].filter((l) => letters.includes(l) && probs.probs.get(l) > 0).length >= 2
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
  console.log(`[bench] model=${ctx.model} thinkingOff=${ctx.variant.thinkingOff ?? false} concurrency=${concurrency}`)

  const queue = rows.map((row, i) => ({ row, i }))
  const results = new Array(rows.length)
  let done = 0
  async function worker() {
    while (queue.length) {
      const { row, i } = queue.shift()
      const messages = buildPrompt(choices, row.state)
      const r = await chatWithRetry({ ...ctx, baseUrl, token }, messages)
      if (!r.ok) {
        results[i] = { id: row.id, status: 'http_error', httpStatus: r.status, attempts: r.attempts, latencyMs: r.ms }
      } else {
        const ch = r.json?.choices?.[0]
        const lp = ch?.logprobs?.content?.[0]
        const probs = extractProbs(choices, lp)
        if (!probs) {
          results[i] = { id: row.id, status: 'parse_error', sampled: lp?.token ?? ch?.message?.content ?? null, latencyMs: r.ms }
        } else {
          results[i] = {
            id: row.id, status: 'ok', label: row.label,
            expected: row.expected_output, predicted: probs.predicted,
            correct: probs.predicted === row.expected_output,
            confidence: probs.confidence, probs: Object.fromEntries(probs.probs),
            latencyMs: r.ms, usage: r.json?.usage ?? null,
          }
        }
      }
      done++
      if (done % 10 === 0 || done === rows.length) console.log(`[bench] ${done}/${rows.length} done`)
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, rows.length) }, worker))

  const metrics = computeMetrics(results, choices)
  return { metrics, results, model: ctx.model, thinkingOff: ctx.variant.thinkingOff ?? false, providerAttempts: attempts }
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


function printTable(name, m) {
  const pct = (x) => `${(x * 100).toFixed(1)}%`
  console.log(`\n== ${name} ==`)
  console.log(`accuracy: ${pct(m.accuracy)}  (valid ${m.valid}/${m.samples}, http-fail ${m.httpFailures}, parse-fail ${m.parseFailures})`)
  console.log(`ECE(10-bin): ${(m.ece * 100).toFixed(2)}%   latency p50=${m.latencyMs.p50}ms p95=${m.latencyMs.p95}ms`)
  console.log('per-class:')
  for (const c of m.perClass) console.log(`  ${pct(c.accuracy).padStart(7)}  ${String(c.n).padStart(4)}  ${c.label}`)
  if (m.topConfusions.length) {
    console.log('top confusions:')
    for (const c of m.topConfusions) console.log(`  ${String(c.n).padStart(3)}  ${c.pair}`)
  }
  console.log('threshold | coverage | auto-accuracy')
  for (const t of m.thresholds) console.log(`  T=${t.T.toFixed(2)}   | ${pct(t.coverage).padStart(8)} | ${pct(t.autoAccuracy)}`)
  console.log(`usage: ${m.usage.prompt} prompt + ${m.usage.completion} completion tokens  | est. cost ≈ $${m.estCostUsd.inputAt002perM.toFixed(4)} (linden-1 $0.02/1M input 환산)`)
}


const rows = loadRows(resolveInput())
const choices = choiceMap(rows)
const sample = stratifiedSample(rows, limit)
console.log(`[bench] dataset=${basename(resolveInput())} rows=${rows.length} sampled=${sample.length} classes=${choices.length} provider=${provider}`)

let out
if (provider === 'nvidia-logprobs') out = await runNvidiaLogprobs(sample, choices)
else if (provider === 'gradiated') await runGradiated(sample, choices)
else { console.error(`Unknown provider: ${provider}`); process.exit(1) }

printTable(basename(resolveInput()), out.metrics)
const summary = {
  runAt: new Date().toISOString(),
  dataset: resolveInput(),
  task: task || null,
  runLabel: runLabel || null,
  provider,
  model: out.model,
  thinkingOff: out.thinkingOff ?? null,
  sampled: sample.length,
  classOrder: Object.fromEntries(choices),
  metrics: out.metrics,
  providerAttempts: out.providerAttempts,
  rows: out.results,
}
const outPath = outArg && outArg !== true ? outArg : `${resolveInput()}.bench-${provider}.json`
mkdirSync(dirname(outPath), { recursive: true })
writeFileSync(outPath, JSON.stringify(summary, null, 2))
console.log(`[bench] wrote summary -> ${outPath}`)
