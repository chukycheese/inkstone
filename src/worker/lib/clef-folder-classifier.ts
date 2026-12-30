import type { Env } from '../env'

/**
 * Workers AI Clef decision-model adapter for shadow folder routing: builds the
 * single `choice` question (`folder`) from folder labels, calls
 * `@cf/cloudflare/clef-2` or `@cf/cloudflare/clef-flash`, and maps the typed
 * answer (chosen option + per-option probabilities) back to folder labels.
 * Pure request/response helpers plus one guarded `env.AI.run` wrapper; never
 * throws, so callers can fall back to the TF-IDF classifier on any failure.
 */

export type ClefModelName = 'clef-2' | 'clef-flash'

export interface ClefModelSpec {
  /** Workers AI model ID passed to `env.AI.run`. */
  id: string
  /** Payload `model` selector required by the model's input schema. */
  selector: ClefModelName
  contextTokens: number
  neuronsPerMillionTokens: number
  usdPerMillionTokens: number
}

/** Model IDs, selector strings and Workers AI rates (2026-12 pricing page). */
export const CLEF_MODELS: Record<ClefModelName, ClefModelSpec> = {
  'clef-2': {
    id: '@cf/cloudflare/clef-2',
    selector: 'clef-2',
    contextTokens: 65_536,
    neuronsPerMillionTokens: 21_818,
    usdPerMillionTokens: 0.24,
  },
  'clef-flash': {
    id: '@cf/cloudflare/clef-flash',
    selector: 'clef-flash',
    contextTokens: 24_576,
    neuronsPerMillionTokens: 3_455,
    usdPerMillionTokens: 0.038,
  },
}

/** Workers Free daily allocation shared with every other Workers AI call. */
export const WORKERS_AI_FREE_NEURONS_PER_DAY = 10_000

/** Question id used for the folder choice in every Clef request. */
export const CLEF_QUESTION_ID = 'folder'

export const CLEF_ROUTER_INSTRUCTIONS =
  '이 노트가 개인 위키에서 어느 최상위 폴더에 속하는지 고르세요. 제목과 본문 내용을 근거로 가장 잘 맞는 폴더 하나를 선택하세요.'

export const CLEF_BODY_INSTRUCTIONS =
  '이 노트가 07 Body 폴더의 어느 세부 주제에 속하는지 고르세요. 제목과 본문 내용을 근거로 가장 잘 맞는 항목 하나를 선택하세요.'

/** Criteria descriptions that mirror the label set used by the TF-IDF export. */
export const CLEF_FOLDER_DESCRIPTIONS: Record<string, string> = {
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

/** Top-level folders used when no trained router-l1 artifact supplies labels. */
export const DEFAULT_CLEF_L1_LABELS = ['01 Concepts', '02 Papers', '05 Resources', '07 Body', '10 English', '98 Logs']

/** 07 Body sub-folders used when no trained body-l2 artifact supplies labels. */
export const DEFAULT_CLEF_L2_LABELS = ['전신교정', '골반·허리', '목·어깨', '스트레칭·회복', '하체·코어', '관절·말단', '혼합']

export type ClefConfig = Pick<Env, 'AI'>

/** Parses the CLEF_MODEL env switch; empty, "off" or unknown values return null. */
export function resolveClefModel(value: unknown): ClefModelName | null {
  if (typeof value !== 'string') return null
  const v = value.trim().toLowerCase()
  if (!v) return null
  if (v === 'clef-2' || v === '@cf/cloudflare/clef-2') return 'clef-2'
  if (v === 'clef-flash' || v === '@cf/cloudflare/clef-flash') return 'clef-flash'
  return null
}

export interface ClefChoiceQuestion {
  type: 'choice'
  instructions: string
  criteria: Record<string, string>
}

export interface ClefFolderMapping {
  criteria: Record<string, string>
  optionLabels: Record<string, string>
}

/**
 * Maps folder labels to simple option ids (`f0`, `f1`, ...) for a choice
 * question; each criteria value carries the folder name plus its description.
 * Returns null when fewer than 2 or more than 255 unique labels are given.
 */
export function buildClefFolderMapping(
  labels: readonly string[],
  descriptions: Record<string, string> = CLEF_FOLDER_DESCRIPTIONS,
): ClefFolderMapping | null {
  const unique = [...new Set(labels.map((label) => String(label).trim()).filter(Boolean))]
  if (unique.length < 2 || unique.length > 255) return null
  const criteria: Record<string, string> = {}
  const optionLabels: Record<string, string> = {}
  unique.forEach((label, index) => {
    const optionId = `f${index}`
    const description = descriptions[label]
    criteria[optionId] = description && description !== label ? `${label} — ${description}` : label
    optionLabels[optionId] = label
  })
  return { criteria, optionLabels }
}

export interface ClefRequestPayload {
  model: ClefModelName
  state: string
  questions: Record<string, ClefChoiceQuestion>
}

/** Builds the exact payload passed to `env.AI.run` for one Clef call. */
export function buildClefRequest(
  model: ClefModelName,
  state: string,
  instructions: string,
  mapping: ClefFolderMapping,
): ClefRequestPayload {
  return {
    model: CLEF_MODELS[model].selector,
    state,
    questions: {
      [CLEF_QUESTION_ID]: { type: 'choice', instructions, criteria: mapping.criteria },
    },
  }
}

export interface ClefChoicePrediction {
  label: string
  confidence: number
  top3: { folder: string; p: number }[]
  modelConfidence: number | null
  inputTokens: number | null
}

function round4(x: number): number {
  return Math.round(x * 10000) / 10000
}

function probabilityValue(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null
  return Math.min(1, value)
}

/**
 * Parses a Clef `choice` answer into the classifier's prediction shape:
 * `confidence` is the chosen option's probability (falling back to the
 * response's own `confidence` statistic when that probability is missing),
 * `top3` is the probability distribution sorted descending, and `inputTokens`
 * comes from `usage.input_tokens` when present.
 */
export function parseClefChoiceResponse(
  raw: unknown,
  mapping: ClefFolderMapping,
  questionId: string = CLEF_QUESTION_ID,
): ClefChoicePrediction | null {
  if (!raw || typeof raw !== 'object') return null
  const body = raw as { answers?: unknown; usage?: unknown }
  if (!body.answers || typeof body.answers !== 'object') return null
  const answer = (body.answers as Record<string, unknown>)[questionId]
  if (!answer || typeof answer !== 'object') return null
  const a = answer as { type?: unknown; choice?: unknown; probabilities?: unknown; confidence?: unknown }
  if (a.type !== undefined && a.type !== 'choice') return null
  const rawChoice = typeof a.choice === 'string' ? a.choice : ''
  const labels = Object.values(mapping.optionLabels)
  const label = mapping.optionLabels[rawChoice] ?? (labels.includes(rawChoice) ? rawChoice : null)
  if (!label) return null

  const modelConfidence = probabilityValue(a.confidence)
  const probabilities = new Map<string, number>()
  if (a.probabilities && typeof a.probabilities === 'object') {
    for (const [optionId, value] of Object.entries(a.probabilities as Record<string, unknown>)) {
      const p = probabilityValue(value)
      const mapped = mapping.optionLabels[optionId] ?? (labels.includes(optionId) ? optionId : undefined)
      if (p === null || !mapped) continue
      probabilities.set(mapped, p)
    }
  }
  if (!probabilities.has(label)) {
    if (modelConfidence === null) return null
    probabilities.set(label, modelConfidence)
  }
  const confidence = round4(probabilities.get(label) ?? 0)
  const top3 = [...probabilities.entries()]
    .map(([folder, p]) => ({ folder, p }))
    .sort((left, right) => right.p - left.p || left.folder.localeCompare(right.folder))
    .slice(0, 3)
    .map(({ folder, p }) => ({ folder, p: round4(p) }))

  let inputTokens: number | null = null
  const usage = body.usage && typeof body.usage === 'object' ? (body.usage as { input_tokens?: unknown }) : null
  if (typeof usage?.input_tokens === 'number' && Number.isFinite(usage.input_tokens) && usage.input_tokens >= 0) {
    inputTokens = Math.round(usage.input_tokens)
  }
  return { label, confidence, top3, modelConfidence, inputTokens }
}

/** Runs one Clef folder choice question; returns null on any failure or invalid answer. */
export async function classifyWithClef(
  env: ClefConfig,
  model: ClefModelName,
  state: string,
  instructions: string,
  mapping: ClefFolderMapping,
  label = 'clef-classifier',
): Promise<ClefChoicePrediction | null> {
  if (!env.AI || !state.trim()) return null
  const spec = CLEF_MODELS[model]
  const payload = buildClefRequest(model, state, instructions, mapping)
  try {
    const raw = await env.AI.run(spec.id, payload)
    const parsed = parseClefChoiceResponse(raw, mapping)
    if (!parsed) console.warn(`[${label}] ${spec.id} returned an invalid choice answer`)
    return parsed
  } catch (error) {
    console.warn(`[${label}] ${spec.id} failed: ${error instanceof Error ? error.message : String(error)}`)
    return null
  }
}

/**
 * Heuristic token count for a Clef request: Hangul assumes ~1.5 chars per
 * token, ASCII/JSON ~4 chars per token. The API's `usage.input_tokens` is
 * recorded on each suggestion to replace this estimate with measured counts.
 */
export function estimateClefTokens(text: string): number {
  let hangul = 0
  let other = 0
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0
    if ((code >= 0xac00 && code <= 0xd7a3) || (code >= 0x3131 && code <= 0x318e)) hangul++
    else other++
  }
  return Math.ceil(hangul / 1.5 + other / 4)
}

export interface ClefUsageEstimate {
  model: ClefModelName
  inputTokens: number
  neurons: number
  notesPerDayFree: number
}

/**
 * Estimates one Clef classification's input tokens, neurons and notes per day
 * under the Workers Free 10,000-neuron allowance from the real request JSON
 * (truncated state plus the full folder question and criteria).
 */
export function estimateClefUsage(
  model: ClefModelName,
  payload: Pick<ClefRequestPayload, 'state' | 'questions'>,
  freeNeuronsPerDay: number = WORKERS_AI_FREE_NEURONS_PER_DAY,
): ClefUsageEstimate {
  const spec = CLEF_MODELS[model]
  const inputTokens = estimateClefTokens(JSON.stringify({ state: payload.state, questions: payload.questions }))
  const neurons = (inputTokens * spec.neuronsPerMillionTokens) / 1_000_000
  const notesPerDayFree = neurons > 0 ? Math.floor(freeNeuronsPerDay / neurons) : 0
  return { model, inputTokens, neurons, notesPerDayFree }
}
