import { getMeta, setMeta } from '../db/metadata'
import type { Env } from '../env'
import {
  CLEF_BODY_INSTRUCTIONS,
  CLEF_ROUTER_INSTRUCTIONS,
  DEFAULT_CLEF_L1_LABELS,
  DEFAULT_CLEF_L2_LABELS,
  buildClefFolderMapping,
  classifyWithClef,
  resolveClefModel,
  type ClefModelName,
} from './clef-folder-classifier'

/**
 * Decision model Phase 1: TF-IDF + softmax logistic-regression folder routing,
 * shadow only. A suggestion is recorded per note in `app_meta`; nothing is ever
 * moved. Without a trained model artifact the module is a no-op and the AI
 * budget is untouched, unless `CLEF_MODEL` opts into the Workers AI Clef
 * decision model (`@cf/cloudflare/clef-2` or `@cf/cloudflare/clef-flash`),
 * which falls back to the TF-IDF classifier when a call fails or the quota is
 * exhausted. A deployment opts in to TF-IDF by uploading an artifact produced
 * by `scripts/decision-model-train.mjs`.
 */

export const FOLDER_CLASSIFIER_MODEL_VERSION = 1
export const FOLDER_CLASSIFIER_DEFAULT_THRESHOLD = 0.8

/** Top-level label that triggers the second-level body-folder prediction. */
export const BODY_L1_LABEL = '07 Body'

export type FolderClassifierTask = 'router-l1' | 'body-l2'

/**
 * Compact model artifact JSON, produced by `scripts/decision-model-train.mjs`
 * and stored under {@link classifierModelKey} in `app_meta`. Weights, idf and
 * confidence are rounded to 4 decimals to keep the artifact small.
 */
export interface FolderClassifierModel {
  version: number
  userId: string
  task: FolderClassifierTask
  /** Calibrated confidence at or above which the suggestion would auto-move. */
  threshold: number
  temperature: number
  labels: string[]
  vocab: string[]
  idf: number[]
  /** One weight row per label, aligned with `vocab`. */
  weights: number[][]
  bias: number[]
  trainedAt: string
  metrics: Record<string, number | string>
}

export type FolderClassifierEngine = 'tfidf' | ClefModelName

export interface FolderShadowSuggestion {
  suggested_folder: string
  confidence: number
  top3: { folder: string; p: number }[]
  threshold: number
  would_auto_move: boolean
  body_subfolder?: string
  model_version: number
  predicted_at: string
  engine?: FolderClassifierEngine
  fallback_from?: ClefModelName
  clef_confidence?: number
  clef_input_tokens?: number
  tfidf_baseline?: { suggested_folder: string; confidence: number }
}

export interface FolderShadowInput {
  noteId: string
  title: string
  content: string
}

export function classifierModelKey(userId: string, task: FolderClassifierTask): string {
  return `folder-classifier:model:${task}:${userId}`
}

export const SUGGESTION_META_PREFIX = 'suggested-folder:'

/** Token unigrams + Korean char n-grams (2-4), identical to the training script. */
export function tokenizeFeatures(state: string): Map<string, number> {
  const out = new Map<string, number>()
  const bump = (k: string) => out.set(k, (out.get(k) ?? 0) + 1)
  for (const tok of String(state).toLowerCase().normalize('NFC').split(/\s+/).filter(Boolean)) {
    if (tok.length <= 24) bump(tok)
    for (let n = 2; n <= 4; n++) {
      if (tok.length < n) continue
      for (let i = 0; i + n <= tok.length; i++) bump(tok.slice(i, i + n))
    }
  }
  return out
}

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

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Compress note content into the same classification state the exporter trained on. */
export function buildState(title: string, raw: string, maxChars = 1200): string {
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
    .replace(new RegExp(`^#\\s*${escapeRe(String(title ?? '').trim())}\\s*$`, 'gim'), '')
    .replace(WIKILINK_RE, '$1')
  text = text
    .split('\n')
    .map((l) => l.replace(MARKS_RE, '').trimEnd())
    .join('\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{2,}/g, '\n')
    .trim()
  const head = String(title ?? '').trim()
  let body = text
  if (body.startsWith(head)) body = body.slice(head.length).trim()
  const budget = Math.max(0, maxChars - head.length - 2)
  if (body.length > budget) body = body.slice(0, budget).trimEnd()
  return head ? `${head}\n\n${body}`.trim() : body
}

export function softmax(logits: number[]): number[] {
  const mx = Math.max(...logits)
  const exps = logits.map((x) => Math.exp(x - mx))
  const sum = exps.reduce((a, b) => a + b, 0) || 1
  return exps.map((x) => x / sum)
}

function round4(x: number): number {
  return Math.round(x * 10000) / 10000
}

const vocabIndexCache = new WeakMap<FolderClassifierModel, Map<string, number>>()

/** Vocab lookup per parsed model, reused across notes within one isolate. */
function vocabIndex(model: FolderClassifierModel): Map<string, number> {
  let index = vocabIndexCache.get(model)
  if (!index) {
    index = new Map(model.vocab.map((k, i) => [k, i]))
    vocabIndexCache.set(model, index)
  }
  return index
}

/** L2-normalized sublinear TF-IDF row over the model's vocab; unseen features dropped. */
export function vectorize(
  model: FolderClassifierModel,
  feats: Map<string, number>,
): { ind: number[]; val: number[] } {
  const index = vocabIndex(model)
  const ind: number[] = []
  const val: number[] = []
  for (const [k, tf] of feats) {
    const i = index.get(k)
    if (i === undefined) continue
    ind.push(i)
    val.push((1 + Math.log(tf)) * (model.idf[i] ?? 0))
  }
  const norm = Math.sqrt(val.reduce((a, b) => a + b * b, 0)) || 1
  for (let j = 0; j < val.length; j++) val[j] = val[j] / norm
  return { ind, val }
}

export interface FolderPrediction {
  label: string
  confidence: number
  top3: { folder: string; p: number }[]
}

/** Softmax LogReg inference with temperature-scaled calibrated probabilities. */
export function predictWithModel(model: FolderClassifierModel, state: string): FolderPrediction {
  const { ind, val } = vectorize(model, tokenizeFeatures(state))
  const K = model.labels.length
  const logits = new Array<number>(K).fill(0)
  for (let k = 0; k < K; k++) {
    let s = model.bias[k] ?? 0
    const w = model.weights[k] ?? []
    for (let j = 0; j < ind.length; j++) s += val[j] * (w[ind[j]] ?? 0)
    logits[k] = s
  }
  const T = model.temperature > 0 ? model.temperature : 1
  const p = softmax(logits.map((x) => x / T))
  const order = p.map((prob, k) => ({ prob, k })).sort((a, b) => b.prob - a.prob)
  return {
    label: model.labels[order[0]!.k] ?? '',
    confidence: round4(order[0]!.prob),
    top3: order.slice(0, 3).map(({ prob, k }) => ({ folder: model.labels[k] ?? String(k), p: round4(prob) })),
  }
}

const modelCache = new Map<string, { raw: string; model: FolderClassifierModel }>()

/** Rejects artifacts for another account or task so models never cross users. */
function parseModel(raw: string, userId: string, task: FolderClassifierTask): FolderClassifierModel | null {
  try {
    const m = JSON.parse(raw) as FolderClassifierModel
    if (!m || typeof m !== 'object') return null
    if (m.task !== task || m.userId !== userId) return null
    if (m.version !== FOLDER_CLASSIFIER_MODEL_VERSION) return null
    if (!Array.isArray(m.labels) || m.labels.length === 0) return null
    if (!Array.isArray(m.vocab) || !Array.isArray(m.idf) || m.vocab.length !== m.idf.length) return null
    if (!Array.isArray(m.weights) || !Array.isArray(m.bias)) return null
    if (m.weights.length !== m.labels.length || m.bias.length !== m.labels.length) return null
    if (typeof m.temperature !== 'number' || !(m.temperature > 0)) return null
    return m
  } catch {
    return null
  }
}

export async function loadClassifierModel(
  env: Env,
  userId: string,
  task: FolderClassifierTask,
): Promise<FolderClassifierModel | null> {
  const key = classifierModelKey(userId, task)
  try {
    const raw = await getMeta(env.DB, key)
    if (!raw) return null
    const cached = modelCache.get(key)
    if (cached && cached.raw === raw) return cached.model
    const model = parseModel(raw, userId, task)
    if (!model) {
      console.warn(`[folder-classifier] ignoring malformed model artifact ${key}`)
      return null
    }
    modelCache.set(key, { raw, model })
    return model
  } catch (error) {
    console.warn(`[folder-classifier] model load failed for ${key}: ${error instanceof Error ? error.message : String(error)}`)
    return null
  }
}

async function predictWithClef(
  env: Env,
  userId: string,
  model: ClefModelName,
  state: string,
  routerModel: FolderClassifierModel | null,
): Promise<FolderShadowSuggestion | null> {
  const l1Mapping = buildClefFolderMapping(routerModel?.labels?.length ? routerModel.labels : DEFAULT_CLEF_L1_LABELS)
  if (!l1Mapping) return null
  const l1 = await classifyWithClef(env, model, state, CLEF_ROUTER_INSTRUCTIONS, l1Mapping)
  if (!l1) return null
  const threshold = routerModel?.threshold ?? FOLDER_CLASSIFIER_DEFAULT_THRESHOLD
  const suggestion: FolderShadowSuggestion = {
    suggested_folder: l1.label,
    confidence: l1.confidence,
    top3: l1.top3,
    threshold,
    would_auto_move: l1.confidence >= threshold,
    model_version: routerModel?.version ?? FOLDER_CLASSIFIER_MODEL_VERSION,
    predicted_at: new Date().toISOString(),
    engine: model,
  }
  if (l1.modelConfidence !== null) suggestion.clef_confidence = l1.modelConfidence
  let inputTokens = l1.inputTokens ?? 0
  if (l1.label === BODY_L1_LABEL) {
    const bodyModel = await loadClassifierModel(env, userId, 'body-l2')
    const l2Mapping = buildClefFolderMapping(bodyModel?.labels?.length ? bodyModel.labels : DEFAULT_CLEF_L2_LABELS)
    if (l2Mapping) {
      const l2 = await classifyWithClef(env, model, state, CLEF_BODY_INSTRUCTIONS, l2Mapping)
      if (l2) {
        suggestion.body_subfolder = l2.label
        inputTokens += l2.inputTokens ?? 0
      }
    }
  }
  if (inputTokens > 0) suggestion.clef_input_tokens = inputTokens
  if (routerModel) {
    const baseline = predictWithModel(routerModel, state)
    if (baseline.label) suggestion.tfidf_baseline = { suggested_folder: baseline.label, confidence: baseline.confidence }
  }
  return suggestion
}

/**
 * Shadow prediction for one note: router-l1 first, then body-l2 when the router
 * says 07 Body. With `CLEF_MODEL` set the Clef decision model answers first and
 * the TF-IDF artifact answers when Clef fails; otherwise only TF-IDF runs. The
 * suggestion goes to `app_meta` as `suggested-folder:<noteId>` and nothing else
 * happens — no folder move. Never throws: callers run this via `waitUntil` and a
 * failure must not fail the capture or distill that produced the note.
 */
export async function predictFolderShadow(
  env: Env,
  userId: string,
  input: FolderShadowInput,
): Promise<FolderShadowSuggestion | null> {
  try {
    const clefModel = resolveClefModel(env.CLEF_MODEL)
    if (!clefModel && typeof env.CLEF_MODEL === 'string' && env.CLEF_MODEL.trim()) {
      console.warn(`[folder-classifier] ignoring unsupported CLEF_MODEL=${JSON.stringify(env.CLEF_MODEL)}`)
    }
    const routerModel = await loadClassifierModel(env, userId, 'router-l1')
    const state = buildState(input.title ?? '', input.content ?? '')
    if (!state.trim()) return null

    let suggestion: FolderShadowSuggestion | null = null
    if (clefModel) {
      suggestion = await predictWithClef(env, userId, clefModel, state, routerModel)
    }
    if (!suggestion) {
      if (!routerModel) return null
      const prediction = predictWithModel(routerModel, state)
      if (!prediction.label) return null
      suggestion = {
        suggested_folder: prediction.label,
        confidence: prediction.confidence,
        top3: prediction.top3,
        threshold: routerModel.threshold,
        would_auto_move: prediction.confidence >= routerModel.threshold,
        model_version: routerModel.version,
        predicted_at: new Date().toISOString(),
        engine: 'tfidf',
      }
      if (clefModel) suggestion.fallback_from = clefModel
      if (prediction.label === BODY_L1_LABEL) {
        const bodyModel = await loadClassifierModel(env, userId, 'body-l2')
        if (bodyModel) suggestion.body_subfolder = predictWithModel(bodyModel, state).label
      }
    }
    await setMeta(env.DB, SUGGESTION_META_PREFIX + input.noteId, JSON.stringify(suggestion))
    return suggestion
  } catch (error) {
    console.warn(`[folder-classifier] shadow predict failed for note ${input?.noteId ?? '?'}: ${error instanceof Error ? error.message : String(error)}`)
    return null
  }
}
