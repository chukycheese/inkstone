import { describe, expect, it, vi } from 'vitest'
import {
  BODY_L1_LABEL,
  FOLDER_CLASSIFIER_DEFAULT_THRESHOLD,
  SUGGESTION_META_PREFIX,
  buildState,
  classifierModelKey,
  loadClassifierModel,
  predictFolderShadow,
  predictWithModel,
  softmax,
  tokenizeFeatures,
  vectorize,
  type FolderClassifierModel,
  type FolderShadowSuggestion,
} from './folder-classifier'

// Minimal in-memory D1Database stub: only the app_meta access used by the
// classifier (getMeta model reads plus the setMeta suggestion write).
function createFakeDb(initial: Record<string, string> = {}) {
  const meta = new Map(Object.entries(initial))
  const db = {
    prepare(sql: string) {
      const stmt = {
        binds: [] as unknown[],
        bind(...args: unknown[]) {
          stmt.binds = args
          return stmt
        },
        async first() {
          const row = meta.get(stmt.binds[0] as string)
          return row === undefined ? null : { value: row }
        },
        async run() {
          const [key, value] = stmt.binds as [string, string]
          if (/INSERT INTO app_meta/i.test(sql)) meta.set(key, value)
          return { success: true }
        },
      }
      return stmt
    },
  }
  return { db: db as unknown as D1Database, meta }
}

function makeEnv(db: D1Database) {
  return { DB: db } as never
}

function makeModel(overrides: Partial<FolderClassifierModel> = {}): FolderClassifierModel {
  return {
    version: 1,
    userId: 'user-1',
    task: 'router-l1',
    threshold: FOLDER_CLASSIFIER_DEFAULT_THRESHOLD,
    temperature: 1,
    labels: ['01 Concepts', BODY_L1_LABEL],
    vocab: ['quantum', '운동'],
    idf: [1, 1],
    weights: [[2, -2], [-2, 2]],
    bias: [0, 0],
    trainedAt: '2026-12-27T00:00:00.000Z',
    metrics: {},
    ...overrides,
  }
}

describe('classifierModelKey', () => {
  it('names one key per account and task', () => {
    expect(classifierModelKey('user-1', 'router-l1')).toBe('folder-classifier:model:router-l1:user-1')
    expect(classifierModelKey('user-1', 'body-l2')).toBe('folder-classifier:model:body-l2:user-1')
  })
})

describe('tokenizeFeatures', () => {
  it('counts token unigrams plus char n-grams 2-4 in one map', () => {
    const f = tokenizeFeatures('AB 컨셉')
    expect(f.get('ab')).toBe(2) // unigram + 2-gram share the key
    expect(f.get('컨셉')).toBe(2)
    expect(f.get('컨셉'.slice(0, 1))).toBeUndefined() // no 1-char n-grams
    expect(f.has('concept')).toBe(false)
  })

  it('normalizes to NFC before splitting', () => {
    const f = tokenizeFeatures('컨셉'.normalize('NFD'))
    expect(f.get('컨셉')).toBe(2)
  })

  it('skips n-grams shorter than n and unigrams over 24 chars', () => {
    const f = tokenizeFeatures('x abcdefghijklmnopqrstuvwxyz0123456789')
    expect(f.get('x')).toBe(1)
    expect(f.has('abcdefghijklmnopqrstuvwxyz0123456789')).toBe(false)
    expect(f.get('abcd')).toBe(1)
  })
})

describe('buildState', () => {
  it('strips code fences, URLs and tags like the exporter', () => {
    const state = buildState('My Title', '# My Title\n\n```js\ncode()\n```\n\nsee https://example.com/x and #tag\n\nBody text')
    expect(state).toContain('My Title')
    expect(state).toContain('Body text')
    expect(state).not.toContain('code()')
    expect(state).not.toContain('https://')
    expect(state).not.toContain('#tag')
  })

  it('drops raw-capture markers and truncates the body budget', () => {
    expect(buildState('T', 'T\n\nbody\n\nURL Source: https://x\nmore')).not.toContain('URL Source')
    expect(buildState('T', 'T\n\n' + 'x'.repeat(3000))).toHaveLength(1200)
  })
})

describe('softmax', () => {
  it('returns a distribution and flattens with higher temperature', () => {
    const p = softmax([2, 0, -1])
    expect(p.reduce((a, b) => a + b, 0)).toBeCloseTo(1, 12)
    expect(p[0]).toBeGreaterThan(p[1]!)
    const hot = softmax([2, 0, -1].map((x) => x / 10))
    expect(hot[0]).toBeLessThan(p[0]!)
  })
})

describe('vectorize', () => {
  it('produces L2-normalized rows over the model vocab and drops unseen features', () => {
    const model = makeModel()
    const { ind, val } = vectorize(model, tokenizeFeatures('quantum unseen-token'))
    expect(ind).toEqual([0])
    expect(Math.hypot(...val)).toBeCloseTo(1, 12)
  })
})

describe('predictWithModel', () => {
  it('ranks labels by calibrated probability and returns top3 sorted', () => {
    const model = makeModel()
    const r = predictWithModel(model, 'quantum computing note')
    expect(r.label).toBe('01 Concepts')
    expect(r.confidence).toBe(r.top3[0]!.p)
    expect(r.top3.length).toBe(2)
    expect(r.top3[0]!.p).toBeGreaterThanOrEqual(r.top3[1]!.p)
    expect(r.confidence).toBeGreaterThan(0.9)
  })

  it('survives the artifact serialize/deserialize round trip unchanged', () => {
    const model = makeModel({ temperature: 0.72 })
    const restored = JSON.parse(JSON.stringify(model)) as FolderClassifierModel
    const a = predictWithModel(model, '운동 루틴 정리')
    const b = predictWithModel(restored, '운동 루틴 정리')
    expect(b).toEqual(a)
    expect(b.label).toBe(BODY_L1_LABEL)
  })
})

describe('loadClassifierModel', () => {
  it('rejects artifacts for another account or task', async () => {
    const { db } = createFakeDb({
      'folder-classifier:model:router-l1:user-1': JSON.stringify(makeModel()),
      'folder-classifier:model:body-l2:user-1': JSON.stringify(makeModel({ task: 'body-l2' })),
    })
    await expect(loadClassifierModel(makeEnv(db), 'user-1', 'router-l1')).resolves.not.toBeNull()
    await expect(loadClassifierModel(makeEnv(db), 'user-2', 'router-l1')).resolves.toBeNull()
    await expect(loadClassifierModel(makeEnv(db), 'user-1', 'body-l2')).resolves.not.toBeNull()
  })

  it('returns null on malformed JSON without throwing', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const { db } = createFakeDb({ 'folder-classifier:model:router-l1:user-1': '{not json' })
      await expect(loadClassifierModel(makeEnv(db), 'user-1', 'router-l1')).resolves.toBeNull()
    } finally {
      warn.mockRestore()
    }
  })
})

describe('predictFolderShadow', () => {
  it('is a no-op without a trained model and writes nothing', async () => {
    const { db, meta } = createFakeDb()
    await expect(predictFolderShadow(makeEnv(db), 'user-1', { noteId: 'n1', title: 't', content: 'c' })).resolves.toBeNull()
    expect([...meta.keys()]).toEqual([])
  })

  it('is a no-op for a user whose account has no model (isolation)', async () => {
    const { db, meta } = createFakeDb({
      'folder-classifier:model:router-l1:user-1': JSON.stringify(makeModel()),
    })
    await expect(predictFolderShadow(makeEnv(db), 'user-2', { noteId: 'n1', title: 'quantum', content: '' })).resolves.toBeNull()
    expect([...meta.keys()].filter((k) => k.startsWith(SUGGESTION_META_PREFIX))).toEqual([])
  })

  it('records the suggestion in app_meta with would_auto_move above the threshold', async () => {
    const { db, meta } = createFakeDb({
      'folder-classifier:model:router-l1:user-1': JSON.stringify(makeModel()),
    })
    const suggestion = await predictFolderShadow(makeEnv(db), 'user-1', { noteId: 'n1', title: 'quantum', content: 'ledger' })
    expect(suggestion).not.toBeNull()
    expect(suggestion!.suggested_folder).toBe('01 Concepts')
    expect(suggestion!.confidence).toBeGreaterThanOrEqual(0.8)
    expect(suggestion!.would_auto_move).toBe(true)
    expect(suggestion!.top3.length).toBeGreaterThan(0)
    expect(suggestion!.model_version).toBe(1)
    expect(typeof suggestion!.predicted_at).toBe('string')
    const stored = JSON.parse(meta.get(`${SUGGESTION_META_PREFIX}n1`)!) as FolderShadowSuggestion
    expect(stored.suggested_folder).toBe('01 Concepts')
    expect(stored.threshold).toBe(0.8)
    expect(stored.would_auto_move).toBe(true)
    expect(stored.body_subfolder).toBeUndefined()
  })

  it('keeps would_auto_move false below the threshold', async () => {
    const { db, meta } = createFakeDb({
      'folder-classifier:model:router-l1:user-1': JSON.stringify(makeModel({ temperature: 6 })),
    })
    const suggestion = await predictFolderShadow(makeEnv(db), 'user-1', { noteId: 'n2', title: 'quantum', content: '' })
    expect(suggestion!.confidence).toBeLessThan(0.8)
    expect(suggestion!.would_auto_move).toBe(false)
    expect((JSON.parse(meta.get(`${SUGGESTION_META_PREFIX}n2`)!) as FolderShadowSuggestion).would_auto_move).toBe(false)
  })

  it('adds body_subfolder when the router says 07 Body and a body-l2 model exists', async () => {
    const bodyModel = makeModel({
      task: 'body-l2',
      labels: ['골반·허리', '전신교정'],
      vocab: ['운동'],
      idf: [1],
      weights: [[3], [-3]],
      bias: [0, 0],
    })
    const { db, meta } = createFakeDb({
      'folder-classifier:model:router-l1:user-1': JSON.stringify(makeModel()),
      'folder-classifier:model:body-l2:user-1': JSON.stringify(bodyModel),
    })
    const suggestion = await predictFolderShadow(makeEnv(db), 'user-1', { noteId: 'n3', title: '운동', content: '루틴' })
    expect(suggestion!.suggested_folder).toBe(BODY_L1_LABEL)
    expect(suggestion!.body_subfolder).toBe('골반·허리')
    expect((JSON.parse(meta.get(`${SUGGESTION_META_PREFIX}n3`)!) as FolderShadowSuggestion).body_subfolder).toBe('골반·허리')
  })

  it('never throws on database failures or empty state', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const throwing = {
        prepare() {
          throw new Error('d1 down')
        },
      }
      await expect(
        predictFolderShadow(makeEnv(throwing as unknown as D1Database), 'user-1', { noteId: 'n4', title: 't', content: 'c' }),
      ).resolves.toBeNull()
      const { db, meta } = createFakeDb({ 'folder-classifier:model:router-l1:user-1': JSON.stringify(makeModel()) })
      await expect(predictFolderShadow(makeEnv(db), 'user-1', { noteId: 'n5', title: '', content: '' })).resolves.toBeNull()
      expect(meta.has(`${SUGGESTION_META_PREFIX}n5`)).toBe(false)
    } finally {
      warn.mockRestore()
    }
  })
})

describe('Clef decision-model integration', () => {
  function clefAnswer(choice: string, probabilities: Record<string, number>, confidence = 0.5, inputTokens = 900) {
    return {
      model: 'clef-2',
      answers: { folder: { type: 'choice', choice, probabilities, confidence } },
      usage: { input_tokens: inputTokens, output_tokens: 0 },
    }
  }

  it('routes through clef-2 when CLEF_MODEL=clef-2 and stores the suggestion', async () => {
    const { db, meta } = createFakeDb()
    const run = vi.fn().mockResolvedValue(
      clefAnswer('f0', { f0: 0.91, f1: 0.04, f2: 0.02, f3: 0.01, f4: 0.01, f5: 0.01 }, 0.24, 912),
    )
    const env = { DB: db, CLEF_MODEL: 'clef-2', AI: { run } } as never
    const suggestion = await predictFolderShadow(env, 'user-1', { noteId: 'c1', title: 'quantum', content: 'ledger' })
    expect(run).toHaveBeenCalledTimes(1)
    const [modelId, payload] = run.mock.calls[0] as [
      string,
      { model: string; state: string; questions: { folder: { type: string; criteria: Record<string, string> } } },
    ]
    expect(modelId).toBe('@cf/cloudflare/clef-2')
    expect(payload.model).toBe('clef-2')
    expect(payload.state).toBe('quantum\n\nledger')
    expect(payload.questions.folder.type).toBe('choice')
    expect(Object.keys(payload.questions.folder.criteria)).toHaveLength(6)
    expect(payload.questions.folder.criteria.f0).toContain('01 Concepts')
    expect(suggestion).not.toBeNull()
    expect(suggestion!.suggested_folder).toBe('01 Concepts')
    expect(suggestion!.confidence).toBe(0.91)
    expect(suggestion!.top3[0]).toEqual({ folder: '01 Concepts', p: 0.91 })
    expect(suggestion!.threshold).toBe(0.8)
    expect(suggestion!.would_auto_move).toBe(true)
    expect(suggestion!.engine).toBe('clef-2')
    expect(suggestion!.clef_confidence).toBe(0.24)
    expect(suggestion!.clef_input_tokens).toBe(912)
    expect(suggestion!.body_subfolder).toBeUndefined()
    expect(suggestion!.tfidf_baseline).toBeUndefined()
    const stored = JSON.parse(meta.get(`${SUGGESTION_META_PREFIX}c1`)!) as FolderShadowSuggestion
    expect(stored.engine).toBe('clef-2')
    expect(stored.suggested_folder).toBe('01 Concepts')
    expect(stored.clef_input_tokens).toBe(912)
  })

  it('switches to clef-flash with the matching model id and selector', async () => {
    const { db } = createFakeDb()
    const run = vi.fn().mockResolvedValue(clefAnswer('f1', { f1: 0.62, f0: 0.38 }, 0.18, 480))
    const env = { DB: db, CLEF_MODEL: 'clef-flash', AI: { run } } as never
    const suggestion = await predictFolderShadow(env, 'user-1', { noteId: 'c2', title: 'paper', content: 'study' })
    expect(run.mock.calls[0][0]).toBe('@cf/cloudflare/clef-flash')
    expect(run.mock.calls[0][1]).toMatchObject({ model: 'clef-flash' })
    expect(suggestion!.suggested_folder).toBe('02 Papers')
    expect(suggestion!.confidence).toBe(0.62)
    expect(suggestion!.would_auto_move).toBe(false)
    expect(suggestion!.engine).toBe('clef-flash')
  })

  it('does not call Workers AI when CLEF_MODEL is unset and keeps the TF-IDF engine', async () => {
    const { db } = createFakeDb({ 'folder-classifier:model:router-l1:user-1': JSON.stringify(makeModel()) })
    const run = vi.fn()
    const env = { DB: db, AI: { run } } as never
    const suggestion = await predictFolderShadow(env, 'user-1', { noteId: 'c3', title: 'quantum', content: '' })
    expect(run).not.toHaveBeenCalled()
    expect(suggestion!.suggested_folder).toBe('01 Concepts')
    expect(suggestion!.engine).toBe('tfidf')
    expect(suggestion!.fallback_from).toBeUndefined()
  })

  it('ignores an unsupported CLEF_MODEL value and warns', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const { db } = createFakeDb({ 'folder-classifier:model:router-l1:user-1': JSON.stringify(makeModel()) })
      const run = vi.fn()
      const env = { DB: db, CLEF_MODEL: 'clef-omni', AI: { run } } as never
      const suggestion = await predictFolderShadow(env, 'user-1', { noteId: 'c3b', title: 'quantum', content: '' })
      expect(run).not.toHaveBeenCalled()
      expect(suggestion!.engine).toBe('tfidf')
      expect(suggestion!.fallback_from).toBeUndefined()
      expect(warn).toHaveBeenCalled()
    } finally {
      warn.mockRestore()
    }
  })

  it('falls back to the TF-IDF artifact when the Clef call throws (quota or outage)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const { db, meta } = createFakeDb({ 'folder-classifier:model:router-l1:user-1': JSON.stringify(makeModel()) })
      const run = vi.fn().mockRejectedValue(new Error('3040: Workers AI free allocation exceeded'))
      const env = { DB: db, CLEF_MODEL: 'clef-2', AI: { run } } as never
      const suggestion = await predictFolderShadow(env, 'user-1', { noteId: 'c4', title: 'quantum', content: 'ledger' })
      expect(run).toHaveBeenCalledTimes(1)
      expect(suggestion!.engine).toBe('tfidf')
      expect(suggestion!.fallback_from).toBe('clef-2')
      expect(suggestion!.suggested_folder).toBe('01 Concepts')
      expect(suggestion!.tfidf_baseline).toBeUndefined()
      expect((JSON.parse(meta.get(`${SUGGESTION_META_PREFIX}c4`)!) as FolderShadowSuggestion).fallback_from).toBe('clef-2')
    } finally {
      warn.mockRestore()
    }
  })

  it('falls back to TF-IDF when the Clef answer is malformed', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const { db } = createFakeDb({ 'folder-classifier:model:router-l1:user-1': JSON.stringify(makeModel()) })
      const run = vi.fn().mockResolvedValue({ answers: { folder: { type: 'choice', choice: 'f99', probabilities: {}, confidence: 0.9 } } })
      const env = { DB: db, CLEF_MODEL: 'clef-flash', AI: { run } } as never
      const suggestion = await predictFolderShadow(env, 'user-1', { noteId: 'c4b', title: 'quantum', content: 'ledger' })
      expect(suggestion!.engine).toBe('tfidf')
      expect(suggestion!.fallback_from).toBe('clef-flash')
      expect(warn).toHaveBeenCalled()
    } finally {
      warn.mockRestore()
    }
  })

  it('falls back to TF-IDF when CLEF_MODEL is set but env.AI is missing', async () => {
    const { db } = createFakeDb({ 'folder-classifier:model:router-l1:user-1': JSON.stringify(makeModel()) })
    const env = { DB: db, CLEF_MODEL: 'clef-2' } as never
    const suggestion = await predictFolderShadow(env, 'user-1', { noteId: 'c4c', title: 'quantum', content: '' })
    expect(suggestion!.engine).toBe('tfidf')
    expect(suggestion!.fallback_from).toBe('clef-2')
  })

  it('returns null and writes nothing when Clef fails and no TF-IDF artifact exists', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const { db, meta } = createFakeDb()
      const run = vi.fn().mockRejectedValue(new Error('AI down'))
      const env = { DB: db, CLEF_MODEL: 'clef-2', AI: { run } } as never
      await expect(predictFolderShadow(env, 'user-1', { noteId: 'c5', title: 'quantum', content: '' })).resolves.toBeNull()
      expect([...meta.keys()]).toEqual([])
    } finally {
      warn.mockRestore()
    }
  })

  it('does not call Clef for an empty state', async () => {
    const { db, meta } = createFakeDb()
    const run = vi.fn()
    const env = { DB: db, CLEF_MODEL: 'clef-2', AI: { run } } as never
    await expect(predictFolderShadow(env, 'user-1', { noteId: 'c5b', title: '', content: '' })).resolves.toBeNull()
    expect(run).not.toHaveBeenCalled()
    expect([...meta.keys()]).toEqual([])
  })

  it('uses artifact labels for the question and records the TF-IDF baseline', async () => {
    const { db } = createFakeDb({ 'folder-classifier:model:router-l1:user-1': JSON.stringify(makeModel()) })
    const run = vi.fn().mockResolvedValue(clefAnswer('f0', { f0: 0.9, f1: 0.1 }, 0.2, 800))
    const env = { DB: db, CLEF_MODEL: 'clef-2', AI: { run } } as never
    const suggestion = await predictFolderShadow(env, 'user-1', { noteId: 'c7', title: 'quantum', content: 'ledger' })
    const payload = run.mock.calls[0][1] as { questions: { folder: { criteria: Record<string, string> } } }
    expect(Object.keys(payload.questions.folder.criteria)).toEqual(['f0', 'f1'])
    expect(payload.questions.folder.criteria.f0).toContain('01 Concepts')
    expect(suggestion!.tfidf_baseline!.suggested_folder).toBe('01 Concepts')
    expect(suggestion!.tfidf_baseline!.confidence).toBeGreaterThan(0.8)
  })

  it('asks a second Clef question for the 07 Body sub-folder and sums input tokens', async () => {
    const { db } = createFakeDb({ 'folder-classifier:model:router-l1:user-1': JSON.stringify(makeModel()) })
    const run = vi
      .fn()
      .mockResolvedValueOnce(clefAnswer('f1', { f1: 0.93, f0: 0.07 }, 0.3, 700))
      .mockResolvedValueOnce({
        model: 'clef-2',
        answers: {
          folder: {
            type: 'choice',
            choice: 'f1',
            probabilities: { f0: 0.05, f1: 0.8, f2: 0.05, f3: 0.03, f4: 0.03, f5: 0.02, f6: 0.02 },
            confidence: 0.4,
          },
        },
        usage: { input_tokens: 650, output_tokens: 0 },
      })
    const env = { DB: db, CLEF_MODEL: 'clef-2', AI: { run } } as never
    const suggestion = await predictFolderShadow(env, 'user-1', { noteId: 'c6', title: '운동', content: '루틴' })
    expect(run).toHaveBeenCalledTimes(2)
    const first = run.mock.calls[0][1] as { questions: { folder: { instructions: string } } }
    const second = run.mock.calls[1] as [
      string,
      { model: string; questions: { folder: { instructions: string; criteria: Record<string, string> } } },
    ]
    expect(second[0]).toBe('@cf/cloudflare/clef-2')
    expect(second[1].model).toBe('clef-2')
    expect(Object.keys(second[1].questions.folder.criteria)).toHaveLength(7)
    expect(second[1].questions.folder.criteria.f1).toContain('골반·허리')
    expect(second[1].questions.folder.instructions).not.toBe(first.questions.folder.instructions)
    expect(suggestion!.suggested_folder).toBe('07 Body')
    expect(suggestion!.body_subfolder).toBe('골반·허리')
    expect(suggestion!.clef_input_tokens).toBe(1350)
    expect(suggestion!.engine).toBe('clef-2')
    expect(suggestion!.tfidf_baseline!.suggested_folder).toBe('07 Body')
  })

  it('keeps the router suggestion when the body-l2 Clef call fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const { db } = createFakeDb({ 'folder-classifier:model:router-l1:user-1': JSON.stringify(makeModel()) })
      const run = vi
        .fn()
        .mockResolvedValueOnce(clefAnswer('f1', { f1: 0.93, f0: 0.07 }, 0.3, 700))
        .mockRejectedValueOnce(new Error('body call failed'))
      const env = { DB: db, CLEF_MODEL: 'clef-2', AI: { run } } as never
      const suggestion = await predictFolderShadow(env, 'user-1', { noteId: 'c6b', title: '운동', content: '루틴' })
      expect(suggestion!.suggested_folder).toBe('07 Body')
      expect(suggestion!.body_subfolder).toBeUndefined()
      expect(suggestion!.clef_input_tokens).toBe(700)
      expect(suggestion!.engine).toBe('clef-2')
      expect(warn).toHaveBeenCalled()
    } finally {
      warn.mockRestore()
    }
  })
})
