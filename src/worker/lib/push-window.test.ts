import { describe, expect, it } from 'vitest'
import type { Env } from '../env'
import { runWorkoutReminders } from './push-triggers'
import {
  computePushSlotHint,
  defaultPushSlotHint,
  isHintSlotDue,
  isVocabPushDue,
  isWorkoutReminderDue,
  parsePushSlotHint,
  PUSH_SLOT_HINT_KEY,
  refreshPushSlotHint,
  resolvePushSlotHint,
} from './push-window'
import { runVocabPush } from './vocab-push'

function kstInstant(day: string, hour: number, minute: number): Date {
  const utcHour = hour - 9
  const date = new Date(`${day}T00:00:00Z`)
  date.setUTCHours(utcHour, minute, 0, 0)
  return date
}

function cronTicks(): Array<{ hour: number; minute: number; minutes: number }> {
  const ticks: Array<{ hour: number; minute: number; minutes: number }> = []
  for (let hour = 0; hour < 24; hour++) {
    for (const minute of [0, 15, 45]) ticks.push({ hour, minute, minutes: hour * 60 + minute })
  }
  return ticks
}

function tickLabel(minutes: number): string {
  return `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`
}

function createFakeKv(initial: Record<string, string> = {}) {
  const store = new Map(Object.entries(initial))
  const puts: Array<{ key: string; value: string }> = []
  let gets = 0
  const kv = {
    async get(key: string) {
      gets++
      return store.get(key) ?? null
    },
    async put(key: string, value: string) {
      puts.push({ key, value })
      store.set(key, value)
    },
  } as unknown as KVNamespace
  return { kv, store, puts, getGets: () => gets }
}

function createHintDb(vocabValues: string[], triggerValues: string[]) {
  const calls: Array<{ sql: string; binds: unknown[] }> = []
  const db = {
    prepare(sql: string) {
      const call = { sql, binds: [] as unknown[] }
      calls.push(call)
      const statement = {
        bind(...binds: unknown[]) {
          call.binds = binds
          return statement
        },
        async all() {
          if (sql.includes('key >= ?1')) {
            const prefix = String(call.binds[0])
            const values = prefix.startsWith('vocab-schedule') ? vocabValues : triggerValues
            return { results: values.map((value) => ({ value })) }
          }
          return { results: [] }
        },
      }
      return statement
    },
  }
  return { db: db as unknown as D1Database, calls }
}

function createRecordingDb() {
  const sqls: string[] = []
  const db = {
    prepare(sql: string) {
      sqls.push(sql)
      const statement = {
        bind() {
          return statement
        },
        async all() {
          return { results: [] }
        },
        async first() {
          return null
        },
        async run() {
          return { success: true, meta: { changes: 0 } }
        },
      }
      return statement
    },
  }
  return { db: db as unknown as D1Database, sqls }
}

describe('push-window default slots', () => {
  it('derives the active KST cron ticks from the default vocab and workout slots', () => {
    const hint = defaultPushSlotHint()
    expect(hint).toEqual({
      vocab: ['08:00', '12:30', '19:00', '08:05'],
      workout: ['07:30'],
    })
    const vocabTicks = cronTicks().filter((tick) => isVocabPushDue(hint, tick.minutes)).map((tick) => tickLabel(tick.minutes))
    const workoutTicks = cronTicks().filter((tick) => isWorkoutReminderDue(hint, tick.minutes)).map((tick) => tickLabel(tick.minutes))
    expect(vocabTicks).toEqual([
      '08:00', '08:15', '08:45', '09:00',
      '12:45', '13:00', '13:15',
      '19:00', '19:15', '19:45',
    ])
    expect(workoutTicks).toEqual(['07:45', '08:00', '08:15'])
  })

  it('never opens outside a slot send window', () => {
    const hint = defaultPushSlotHint()
    for (const hour of [0, 1, 2, 3, 4, 5, 6, 7, 10, 11, 14, 15, 16, 17, 18, 20, 21, 22, 23]) {
      expect(isVocabPushDue(hint, hour * 60)).toBe(false)
      expect(isWorkoutReminderDue(hint, hour * 60)).toBe(false)
    }
    expect(isVocabPushDue(hint, 7 * 60)).toBe(false)
    expect(isWorkoutReminderDue(hint, 7 * 60)).toBe(false)
    expect(isWorkoutReminderDue(hint, 7 * 60 + 30)).toBe(true)
    expect(isWorkoutReminderDue(hint, 8 * 60 + 29)).toBe(true)
    expect(isWorkoutReminderDue(hint, 8 * 60 + 30)).toBe(false)
    expect(isVocabPushDue(hint, 8 * 60 + 59)).toBe(true)
    expect(isVocabPushDue(hint, 9 * 60 + 4)).toBe(true)
    expect(isVocabPushDue(hint, 9 * 60 + 5)).toBe(false)
    expect(isVocabPushDue(hint, 12 * 60 + 29)).toBe(false)
    expect(isVocabPushDue(hint, 12 * 60 + 30)).toBe(true)
    expect(isVocabPushDue(hint, 13 * 60 + 30)).toBe(false)
    expect(isVocabPushDue(hint, 19 * 60 + 59)).toBe(true)
    expect(isVocabPushDue(hint, 20 * 60)).toBe(false)
  })

  it('honours custom slots and windows', () => {
    const hint = { vocab: ['22:00'], workout: ['21:30'] }
    expect(isVocabPushDue(hint, 22 * 60 + 15)).toBe(true)
    expect(isVocabPushDue(hint, 8 * 60 + 15)).toBe(false)
    expect(isWorkoutReminderDue(hint, 21 * 60 + 45)).toBe(true)
    expect(isWorkoutReminderDue(hint, 7 * 60 + 45)).toBe(false)
    expect(isHintSlotDue(['bad', '24:00'], 8 * 60, 60)).toBe(false)
  })
})

describe('parsePushSlotHint', () => {
  it('round-trips a valid hint and rejects garbage', () => {
    const hint = { vocab: ['08:00', '08:05'], workout: ['07:30'] }
    expect(parsePushSlotHint(JSON.stringify(hint))).toEqual(hint)
    expect(parsePushSlotHint(null)).toBeNull()
    expect(parsePushSlotHint('')).toBeNull()
    expect(parsePushSlotHint('not json')).toBeNull()
    expect(parsePushSlotHint(JSON.stringify({ vocab: ['08:00'] }))).toBeNull()
    expect(parsePushSlotHint(JSON.stringify({ vocab: ['08:00', '8am'], workout: [] }))).toBeNull()
    expect(parsePushSlotHint(JSON.stringify({ vocab: 'x', workout: [] }))).toBeNull()
  })
})

describe('computePushSlotHint', () => {
  it('unions enabled schedules only and scans app_meta by key range', async () => {
    const { db, calls } = createHintDb(
      [
        JSON.stringify({ enabled: true, wordSlots: ['07:00', '12:30', '21:15'], quizTime: '07:05' }),
        JSON.stringify({ enabled: false, wordSlots: ['03:00', '04:00', '05:00'], quizTime: '03:05' }),
        'garbage',
        JSON.stringify({ enabled: true, wordSlots: ['09:00', '12:30', '18:00'], quizTime: '09:05' }),
      ],
      [
        JSON.stringify({ distill: true, lint: true, workout: { enabled: true, days: [1, 3], time: '06:45' } }),
        JSON.stringify({ distill: true, lint: true, workout: { enabled: true, days: [], time: '22:00' } }),
        JSON.stringify({ distill: true, lint: true, workout: { enabled: false, days: [1], time: '23:00' } }),
      ],
    )
    const hint = await computePushSlotHint(db)
    expect(hint).toEqual({
      vocab: ['07:00', '07:05', '09:00', '09:05', '12:30', '18:00', '21:15'],
      workout: ['06:45'],
    })
    expect(calls).toHaveLength(2)
    expect(calls[0]!.sql).toContain('key >= ?1 AND key < ?2')
    expect(calls[0]!.binds).toEqual(['vocab-schedule:', 'vocab-schedule;'])
    expect(calls[1]!.binds).toEqual(['push-triggers:', 'push-triggers;'])
  })
})

describe('resolvePushSlotHint', () => {
  it('uses the KV hint without touching D1', async () => {
    const hint = { vocab: ['22:00'], workout: ['21:30'] }
    const { kv } = createFakeKv({ [PUSH_SLOT_HINT_KEY]: JSON.stringify(hint) })
    const { db, calls } = createHintDb([], [])
    await expect(resolvePushSlotHint({ DB: db, OAUTH_KV: kv })).resolves.toEqual(hint)
    expect(calls).toHaveLength(0)
  })

  it('seeds KV from D1 once when the hint is missing and refreshes after a settings write', async () => {
    const { kv, puts } = createFakeKv()
    const { db, calls } = createHintDb(
      [JSON.stringify({ enabled: true, wordSlots: ['08:00', '12:30', '19:00'], quizTime: '08:05' })],
      [JSON.stringify({ distill: true, lint: true, workout: { enabled: true, days: [0, 1, 2, 3, 4, 5, 6], time: '07:30' } })],
    )
    const seeded = await resolvePushSlotHint({ DB: db, OAUTH_KV: kv })
    expect(seeded).toEqual({
      vocab: ['08:00', '08:05', '12:30', '19:00'],
      workout: ['07:30'],
    })
    expect(calls).toHaveLength(2)
    expect(puts).toHaveLength(1)
    expect(puts[0]!.key).toBe(PUSH_SLOT_HINT_KEY)

    const cached = await resolvePushSlotHint({ DB: db, OAUTH_KV: kv })
    expect(cached).toEqual(seeded)
    expect(calls).toHaveLength(2)

    const refreshed = await refreshPushSlotHint({ DB: db, OAUTH_KV: kv })
    expect(refreshed).toEqual(seeded)
    expect(calls).toHaveLength(4)
    expect(puts).toHaveLength(2)
  })

  it('falls back to the default hint when KV is unavailable', async () => {
    const { db, calls } = createHintDb([], [])
    await expect(resolvePushSlotHint({ DB: db, OAUTH_KV: undefined })).resolves.toEqual(defaultPushSlotHint())
    expect(calls).toHaveLength(0)
  })

  it('falls back to the default hint when D1 seeding fails', async () => {
    const { kv } = createFakeKv({ [PUSH_SLOT_HINT_KEY]: 'corrupt' })
    const db = {
      prepare() {
        throw new Error('D1 unavailable')
      },
    } as unknown as D1Database
    await expect(resolvePushSlotHint({ DB: db, OAUTH_KV: kv })).resolves.toEqual(defaultPushSlotHint())
  })
})

describe('push cron gating', () => {
  const defaultHintRaw = JSON.stringify(defaultPushSlotHint())

  function deadHourEnv() {
    let d1Touches = 0
    const { kv } = createFakeKv({ [PUSH_SLOT_HINT_KEY]: defaultHintRaw })
    const env = {
      DB: {
        prepare() {
          d1Touches++
          throw new Error('D1 must not be touched')
        },
      },
      OAUTH_KV: kv,
      VAPID_PUBLIC_KEY: 'public-key',
      VAPID_PRIVATE_KEY: 'private-key',
    } as unknown as Env
    return { env, d1Touches: () => d1Touches }
  }

  it('skips vocab push and workout reminders before any D1 query outside the send windows', async () => {
    const { env, d1Touches } = deadHourEnv()
    const night = kstInstant('2026-12-28', 3, 0)
    await expect(runVocabPush(env, night)).resolves.toEqual({ words: 0, quizzes: 0, users: 0 })
    await expect(runWorkoutReminders(env, night)).resolves.toEqual({ sent: 0, users: 0 })
    for (const [hour, minute] of [[0, 0], [6, 15], [7, 0], [10, 0], [12, 15], [14, 0], [18, 0], [20, 0], [23, 45]] as const) {
      await runVocabPush(env, kstInstant('2026-12-28', hour, minute))
      await runWorkoutReminders(env, kstInstant('2026-12-28', hour, minute))
    }
    expect(d1Touches()).toBe(0)
  })

  it('runs the push jobs inside their KST windows', async () => {
    const { kv } = createFakeKv({ [PUSH_SLOT_HINT_KEY]: defaultHintRaw })
    const vocabDb = createRecordingDb()
    const workoutDb = createRecordingDb()
    const base = { OAUTH_KV: kv, VAPID_PUBLIC_KEY: 'public-key', VAPID_PRIVATE_KEY: 'private-key' }
    await runVocabPush({ ...base, DB: vocabDb.db } as unknown as Env, kstInstant('2026-12-28', 12, 45))
    await runVocabPush({ ...base, DB: vocabDb.db } as unknown as Env, kstInstant('2026-12-28', 9, 0))
    expect(vocabDb.sqls.filter((sql) => /FROM push_subscriptions/.test(sql))).toHaveLength(2)
    await runWorkoutReminders({ ...base, DB: workoutDb.db } as unknown as Env, kstInstant('2026-12-28', 7, 45))
    await runWorkoutReminders({ ...base, DB: workoutDb.db } as unknown as Env, kstInstant('2026-12-28', 8, 15))
    expect(workoutDb.sqls.filter((sql) => /FROM push_subscriptions/.test(sql))).toHaveLength(2)
  })

  it('honours a custom slot stored in the hint', async () => {
    const { kv } = createFakeKv({
      [PUSH_SLOT_HINT_KEY]: JSON.stringify({ vocab: ['22:00'], workout: ['21:30'] }),
    })
    const vocabDb = createRecordingDb()
    const workoutDb = createRecordingDb()
    const base = { OAUTH_KV: kv, VAPID_PUBLIC_KEY: 'public-key', VAPID_PRIVATE_KEY: 'private-key' }
    await runVocabPush({ ...base, DB: vocabDb.db } as unknown as Env, kstInstant('2026-12-28', 22, 15))
    await runWorkoutReminders({ ...base, DB: workoutDb.db } as unknown as Env, kstInstant('2026-12-28', 21, 45))
    expect(vocabDb.sqls.filter((sql) => /FROM push_subscriptions/.test(sql))).toHaveLength(1)
    expect(workoutDb.sqls.filter((sql) => /FROM push_subscriptions/.test(sql))).toHaveLength(1)
    const earlyVocab = createRecordingDb()
    await runVocabPush({ ...base, DB: earlyVocab.db } as unknown as Env, kstInstant('2026-12-28', 8, 15))
    expect(earlyVocab.sqls).toHaveLength(0)
  })
})
