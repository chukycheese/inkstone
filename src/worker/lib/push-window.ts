import { isSlotDue, parseSlotTime } from './kst-time'
import {
  normalizePushTriggers,
  PUSH_TRIGGERS_META_PREFIX,
  WORKOUT_DEFAULT_TIME,
  WORKOUT_WINDOW_MINUTES,
} from './push-trigger-settings'
import {
  normalizeVocabSchedule,
  VOCAB_DEFAULT_QUIZ_TIME,
  VOCAB_DEFAULT_WORD_SLOTS,
  VOCAB_SCHEDULE_META_PREFIX,
  VOCAB_SLOT_WINDOW_MINUTES,
} from './vocab-schedule'

/**
 * KST slot windows for the scheduled push jobs.
 *
 * Vocab pushes and workout reminders send inside a per-slot window after a
 * user-configured `HH:MM` time, so the cron only has D1 work to do while some
 * configured slot is inside its window. The union of every account's active
 * slots is mirrored to KV (tiny, one read per tick) and checked before any D1
 * query; the cron tick itself never reads D1 to decide whether to skip.
 */

export const PUSH_SLOT_HINT_KEY = 'push-slot-hint:v1'

export interface PushSlotHint {
  vocab: string[]
  workout: string[]
}

export function defaultPushSlotHint(): PushSlotHint {
  return {
    vocab: [...VOCAB_DEFAULT_WORD_SLOTS, VOCAB_DEFAULT_QUIZ_TIME],
    workout: [WORKOUT_DEFAULT_TIME],
  }
}

export function parsePushSlotHint(raw: string | null): PushSlotHint | null {
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as { vocab?: unknown; workout?: unknown }
    const readSlots = (value: unknown): string[] | null => {
      if (!Array.isArray(value)) return null
      const slots = value.filter((entry): entry is string => typeof entry === 'string' && parseSlotTime(entry) != null)
      return slots.length === value.length ? slots : null
    }
    const vocab = readSlots(parsed.vocab)
    const workout = readSlots(parsed.workout)
    if (!vocab || !workout) return null
    return { vocab, workout }
  } catch {
    return null
  }
}

export function isHintSlotDue(slots: readonly string[], nowMinutes: number, windowMinutes: number): boolean {
  for (const slot of slots) {
    const minutes = parseSlotTime(slot)
    if (minutes != null && isSlotDue(nowMinutes, minutes, windowMinutes)) return true
  }
  return false
}

export function isVocabPushDue(hint: PushSlotHint, nowMinutes: number): boolean {
  return isHintSlotDue(hint.vocab, nowMinutes, VOCAB_SLOT_WINDOW_MINUTES)
}

export function isWorkoutReminderDue(hint: PushSlotHint, nowMinutes: number): boolean {
  return isHintSlotDue(hint.workout, nowMinutes, WORKOUT_WINDOW_MINUTES)
}

function prefixRangeUpperBound(prefix: string): string {
  return `${prefix.slice(0, -1)};`
}

export async function computePushSlotHint(db: D1Database): Promise<PushSlotHint> {
  const { results: vocabRows } = await db
    .prepare(`SELECT value FROM app_meta WHERE key >= ?1 AND key < ?2`)
    .bind(VOCAB_SCHEDULE_META_PREFIX, prefixRangeUpperBound(VOCAB_SCHEDULE_META_PREFIX))
    .all<{ value: string }>()
  const { results: triggerRows } = await db
    .prepare(`SELECT value FROM app_meta WHERE key >= ?1 AND key < ?2`)
    .bind(PUSH_TRIGGERS_META_PREFIX, prefixRangeUpperBound(PUSH_TRIGGERS_META_PREFIX))
    .all<{ value: string }>()

  const vocab = new Set<string>()
  for (const row of vocabRows) {
    const schedule = normalizeVocabSchedule(parseStoredJson(row.value))
    if (!schedule.enabled) continue
    for (const slot of schedule.wordSlots) vocab.add(slot)
    vocab.add(schedule.quizTime)
  }
  const workout = new Set<string>()
  for (const row of triggerRows) {
    const triggers = normalizePushTriggers(parseStoredJson(row.value))
    if (!triggers.workout.enabled || triggers.workout.days.length === 0) continue
    workout.add(triggers.workout.time)
  }
  return { vocab: [...vocab].sort(), workout: [...workout].sort() }
}

function parseStoredJson(raw: string): unknown {
  try {
    return JSON.parse(raw)
  } catch {
    return null
  }
}

export async function writePushSlotHint(kv: KVNamespace | undefined, hint: PushSlotHint): Promise<void> {
  if (!kv) return
  try {
    await kv.put(PUSH_SLOT_HINT_KEY, JSON.stringify(hint))
  } catch {
    // Best effort: a missing hint only costs one D1 seed on the next tick.
  }
}

export interface PushHintEnv {
  DB: D1Database
  OAUTH_KV?: KVNamespace
}

export async function refreshPushSlotHint(env: PushHintEnv): Promise<PushSlotHint | null> {
  try {
    const hint = await computePushSlotHint(env.DB)
    await writePushSlotHint(env.OAUTH_KV, hint)
    return hint
  } catch {
    return null
  }
}

export async function resolvePushSlotHint(env: PushHintEnv): Promise<PushSlotHint> {
  const kv = env.OAUTH_KV
  if (!kv) return defaultPushSlotHint()
  try {
    const parsed = parsePushSlotHint(await kv.get(PUSH_SLOT_HINT_KEY))
    if (parsed) return parsed
  } catch {
    // Fall through to seeding from D1.
  }
  const seeded = await refreshPushSlotHint(env)
  return seeded ?? defaultPushSlotHint()
}
