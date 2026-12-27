import { getMeta, setMeta } from '../db/metadata'
import { parseSlotTime } from './kst-time'

/** Default send times, `HH:MM` in KST (the user is on KST). */
export const VOCAB_DEFAULT_WORD_SLOTS = ['08:00', '12:30', '19:00'] as const
export const VOCAB_DEFAULT_QUIZ_TIME = '08:05'

/** A slot counts as due for this long after its configured time. */
export const VOCAB_SLOT_WINDOW_MINUTES = 60

export const VOCAB_SCHEDULE_META_PREFIX = 'vocab-schedule:'

export interface VocabSchedule {
  /** Master toggle for word + quiz pushes. Default off (CKCZ-27 convention). */
  enabled: boolean
  /** Three word-push times, `HH:MM` KST. */
  wordSlots: [string, string, string]
  /** Quiz-push time, `HH:MM` KST. */
  quizTime: string
}

export function defaultVocabSchedule(): VocabSchedule {
  return {
    enabled: false,
    wordSlots: [...VOCAB_DEFAULT_WORD_SLOTS] as [string, string, string],
    quizTime: VOCAB_DEFAULT_QUIZ_TIME,
  }
}

/** Sanitizes stored user input; garbage falls back to defaults per field. */
export function normalizeVocabSchedule(raw: unknown): VocabSchedule {
  const defaults = defaultVocabSchedule()
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return defaults
  const record = raw as Record<string, unknown>
  const slots = Array.isArray(record.wordSlots) ? record.wordSlots : []
  return {
    enabled: typeof record.enabled === 'boolean' ? record.enabled : false,
    wordSlots: [0, 1, 2].map((i) =>
      parseSlotTime(slots[i]) != null ? (slots[i] as string).trim() : defaults.wordSlots[i]!,
    ) as [string, string, string],
    quizTime: parseSlotTime(record.quizTime) != null
      ? (record.quizTime as string).trim()
      : defaults.quizTime,
  }
}

export function vocabScheduleKey(userId: string): string {
  return `${VOCAB_SCHEDULE_META_PREFIX}${userId}`
}

export async function getVocabSchedule(db: D1Database, userId: string): Promise<VocabSchedule> {
  const raw = await getMeta(db, vocabScheduleKey(userId))
  if (!raw) return defaultVocabSchedule()
  try {
    return normalizeVocabSchedule(JSON.parse(raw))
  } catch {
    return defaultVocabSchedule()
  }
}

export async function putVocabSchedule(db: D1Database, userId: string, schedule: VocabSchedule): Promise<void> {
  await setMeta(db, vocabScheduleKey(userId), JSON.stringify(schedule))
}
