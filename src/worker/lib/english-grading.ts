import type {
  EnglishGradingCorrection,
  EnglishGradingFeedback,
  EnglishStudyDocument,
  EnglishStudyMode,
} from '@shared/types'
import { hasChatProvider, runChatModel, type ChatEnv } from './ai-chat'

const GRADING_MAX_TOKENS = 1400

function clampScore(value: unknown, fallback = 75): number {
  const n = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.max(0, Math.min(100, Math.round(n)))
}

function asString(value: unknown, fallback = ''): string {
  return typeof value === 'string' && value.trim() ? value.trim() : fallback
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value
    .map((item) => (typeof item === 'string' ? item.trim() : ''))
    .filter(Boolean)
    .slice(0, 6)
}

function normalizeCorrections(value: unknown): EnglishGradingCorrection[] {
  if (!Array.isArray(value)) return []
  const out: EnglishGradingCorrection[] = []
  for (const item of value) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    const original = asString(rec.original)
    const revised = asString(rec.revised)
    const reason = asString(rec.reason)
    if (original && revised) {
      out.push({ original, revised, reason: reason || 'More accurate or natural phrasing.' })
    }
    if (out.length >= 6) break
  }
  return out
}

function stripJsonFences(raw: string): string {
  const trimmed = raw.trim()
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed)
  if (fenced) return fenced[1]!.trim()
  const firstBrace = trimmed.indexOf('{')
  const lastBrace = trimmed.lastIndexOf('}')
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    return trimmed.slice(firstBrace, lastBrace + 1)
  }
  return trimmed
}

export function parseGradingFeedback(raw: string): EnglishGradingFeedback | null {
  const cleaned = raw.trim()
  if (!cleaned) return null
  try {
    const parsed = JSON.parse(stripJsonFences(cleaned)) as Record<string, unknown>
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    const accuracy = (parsed.expressionAccuracy && typeof parsed.expressionAccuracy === 'object'
      ? parsed.expressionAccuracy
      : {}) as Record<string, unknown>
    const naturalness = (parsed.naturalness && typeof parsed.naturalness === 'object'
      ? parsed.naturalness
      : {}) as Record<string, unknown>

    const overallScore = clampScore(parsed.overallScore, 75)
    return {
      overallScore,
      summary: asString(parsed.summary, 'Feedback generated.'),
      expressionAccuracy: {
        score: clampScore(accuracy.score, overallScore),
        feedback: asString(accuracy.feedback, 'Reviewed grammar, word choice, and sentence structure.'),
        corrections: normalizeCorrections(accuracy.corrections),
      },
      naturalness: {
        score: clampScore(naturalness.score, overallScore),
        feedback: asString(naturalness.feedback, 'Reviewed flow, tone, and idiomatic phrasing.'),
        suggestions: asStringArray(naturalness.suggestions),
      },
      improvedExamples: asStringArray(parsed.improvedExamples),
      rubricNotes: asString(parsed.rubricNotes, ''),
    }
  } catch {
    return {
      overallScore: 75,
      summary: cleaned.slice(0, 600),
      expressionAccuracy: {
        score: 75,
        feedback: cleaned.slice(0, 600),
        corrections: [],
      },
      naturalness: {
        score: 75,
        feedback: 'See summary for detailed phrasing notes.',
        suggestions: [],
      },
      improvedExamples: [],
      rubricNotes: '',
    }
  }
}

export function buildGradingPrompt(
  doc: EnglishStudyDocument,
  answer: string,
  mode: EnglishStudyMode,
): { system: string; user: string } {
  const modeGuidance = mode === 'weekend'
    ? `Weekend longer essay task (target ${doc.targetWords.min}–${doc.targetWords.max} words). Evaluate thesis clarity, paragraph structure, coherence, expression accuracy, and naturalness.`
    : `Weekday short paragraph task (target ${doc.targetWords.min}–${doc.targetWords.max} words). Evaluate clarity, concise expression accuracy, natural phrasing, and direct answer to the question.`

  const system = [
    'You are an expert English writing coach and IELTS/TOEFL examiner.',
    'Grade the student answer based on the study document passage, question, and rubric.',
    modeGuidance,
    'Return ONLY a valid JSON object (no markdown fences, no extra prose) matching this exact schema:',
    '{',
    '  "overallScore": number (0-100),',
    '  "summary": string (2-3 concise sentences of overall feedback),',
    '  "expressionAccuracy": {',
    '    "score": number (0-100),',
    '    "feedback": string,',
    '    "corrections": [{ "original": string, "revised": string, "reason": string }]',
    '  },',
    '  "naturalness": {',
    '    "score": number (0-100),',
    '    "feedback": string,',
    '    "suggestions": [string]',
    '  },',
    '  "improvedExamples": [string] (1-2 polished, natural rewrites at band 8+ level),',
    '  "rubricNotes": string (how well the answer addressed the prompt and rubric)',
    '}',
  ].join('\n')

  const parts = [
    `Topic: ${doc.topic}`,
    `Mode: ${mode}`,
    doc.passage ? `Study Passage:\n${doc.passage.slice(0, 4000)}` : '',
    `Question / Prompt:\n${doc.question}`,
    `Rubric:\n${doc.rubric}`,
    doc.keyExpressions.length > 0 ? `Key Expressions:\n${doc.keyExpressions.join(', ')}` : '',
    `Student Answer:\n${answer}`,
  ].filter(Boolean)

  return { system, user: parts.join('\n\n') }
}

export async function gradeEnglishSubmission(
  env: ChatEnv,
  doc: EnglishStudyDocument,
  answer: string,
  mode: EnglishStudyMode = doc.mode,
): Promise<EnglishGradingFeedback | null> {
  if (!hasChatProvider(env)) return null
  const prompt = buildGradingPrompt(doc, answer, mode)
  const raw = await runChatModel(env, { ...prompt, maxTokens: GRADING_MAX_TOKENS }, 'english-grade')
  if (!raw) return null
  return parseGradingFeedback(raw)
}
