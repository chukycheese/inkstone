import { describe, expect, it, vi } from 'vitest'
import {
  CLEF_BODY_INSTRUCTIONS,
  CLEF_MODELS,
  CLEF_QUESTION_ID,
  CLEF_ROUTER_INSTRUCTIONS,
  DEFAULT_CLEF_L1_LABELS,
  DEFAULT_CLEF_L2_LABELS,
  WORKERS_AI_FREE_NEURONS_PER_DAY,
  buildClefFolderMapping,
  buildClefRequest,
  classifyWithClef,
  estimateClefTokens,
  estimateClefUsage,
  parseClefChoiceResponse,
  resolveClefModel,
} from './clef-folder-classifier'

function l1Mapping() {
  const mapping = buildClefFolderMapping(DEFAULT_CLEF_L1_LABELS)
  if (!mapping) throw new Error('mapping should exist')
  return mapping
}

describe('CLEF_MODELS', () => {
  it('pairs each Worker model id with its matching selector', () => {
    expect(CLEF_MODELS['clef-2']).toMatchObject({
      id: '@cf/cloudflare/clef-2',
      selector: 'clef-2',
      contextTokens: 65_536,
      neuronsPerMillionTokens: 21_818,
      usdPerMillionTokens: 0.24,
    })
    expect(CLEF_MODELS['clef-flash']).toMatchObject({
      id: '@cf/cloudflare/clef-flash',
      selector: 'clef-flash',
      contextTokens: 24_576,
      neuronsPerMillionTokens: 3_455,
      usdPerMillionTokens: 0.038,
    })
    expect(CLEF_MODELS['clef-2'].id.endsWith(CLEF_MODELS['clef-2'].selector)).toBe(true)
    expect(CLEF_MODELS['clef-flash'].id.endsWith(CLEF_MODELS['clef-flash'].selector)).toBe(true)
    expect(/^\s*clef-2\s*$/.test(CLEF_MODELS['clef-2'].selector)).toBe(true)
    expect(/^\s*(clef|clef-flash)\s*$/.test(CLEF_MODELS['clef-flash'].selector)).toBe(true)
  })
})

describe('resolveClefModel', () => {
  it('accepts the selector names and Worker model ids case-insensitively', () => {
    expect(resolveClefModel('clef-2')).toBe('clef-2')
    expect(resolveClefModel(' CLEF-FLASH ')).toBe('clef-flash')
    expect(resolveClefModel('@cf/cloudflare/clef-2')).toBe('clef-2')
    expect(resolveClefModel('@cf/cloudflare/clef-flash')).toBe('clef-flash')
  })

  it('returns null for unset, off or unknown values', () => {
    expect(resolveClefModel(undefined)).toBeNull()
    expect(resolveClefModel('')).toBeNull()
    expect(resolveClefModel('off')).toBeNull()
    expect(resolveClefModel('clef-omni')).toBeNull()
    expect(resolveClefModel(42)).toBeNull()
  })
})

describe('buildClefFolderMapping', () => {
  it('maps labels to f0.. option ids with folder name and description', () => {
    const mapping = l1Mapping()
    expect(Object.keys(mapping.criteria)).toEqual(['f0', 'f1', 'f2', 'f3', 'f4', 'f5'])
    expect(mapping.optionLabels.f0).toBe('01 Concepts')
    expect(mapping.criteria.f0).toBe('01 Concepts — 기술·AI·데이터 개념 정리 노트')
    expect(mapping.optionLabels.f3).toBe('07 Body')
    expect(Object.keys(buildClefFolderMapping(DEFAULT_CLEF_L2_LABELS)!.criteria)).toHaveLength(7)
  })

  it('dedupes labels and falls back to the label for undescribed folders', () => {
    const mapping = buildClefFolderMapping([' 01 Concepts ', '01 Concepts', '04 Projects'])
    expect(mapping!.optionLabels).toEqual({ f0: '01 Concepts', f1: '04 Projects' })
    expect(mapping!.criteria.f1).toBe('04 Projects')
  })

  it('rejects fewer than 2 or more than 255 options', () => {
    expect(buildClefFolderMapping(['01 Concepts'])).toBeNull()
    expect(buildClefFolderMapping([])).toBeNull()
    const tooMany = Array.from({ length: 256 }, (_, i) => `folder-${i}`)
    expect(buildClefFolderMapping(tooMany)).toBeNull()
  })
})

describe('buildClefRequest', () => {
  it('builds a clef-2 choice question with model selector matching the id', () => {
    const mapping = l1Mapping()
    const payload = buildClefRequest('clef-2', 'quantum note', CLEF_ROUTER_INSTRUCTIONS, mapping)
    expect(payload.model).toBe('clef-2')
    expect(payload.state).toBe('quantum note')
    expect(payload.questions[CLEF_QUESTION_ID]).toEqual({
      type: 'choice',
      instructions: CLEF_ROUTER_INSTRUCTIONS,
      criteria: mapping.criteria,
    })
  })

  it('uses the clef-flash selector for clef-flash', () => {
    const payload = buildClefRequest('clef-flash', 'body note', CLEF_BODY_INSTRUCTIONS, l1Mapping())
    expect(payload.model).toBe('clef-flash')
    expect(payload.questions.folder.instructions).toBe(CLEF_BODY_INSTRUCTIONS)
  })
})

describe('parseClefChoiceResponse', () => {
  const mapping = l1Mapping()

  it('maps choice id, probabilities, confidence and usage back to folder labels', () => {
    const parsed = parseClefChoiceResponse(
      {
        model: 'clef-2',
        answers: {
          folder: {
            type: 'choice',
            choice: 'f3',
            probabilities: { f0: 0.05, f1: 0.02, f2: 0.03, f3: 0.86, f4: 0.02, f5: 0.02 },
            confidence: 0.31,
          },
        },
        usage: { input_tokens: 912, output_tokens: 0 },
      },
      mapping,
    )
    expect(parsed).not.toBeNull()
    expect(parsed!.label).toBe('07 Body')
    expect(parsed!.confidence).toBe(0.86)
    expect(parsed!.modelConfidence).toBe(0.31)
    expect(parsed!.inputTokens).toBe(912)
    expect(parsed!.top3).toEqual([
      { folder: '07 Body', p: 0.86 },
      { folder: '01 Concepts', p: 0.05 },
      { folder: '05 Resources', p: 0.03 },
    ])
  })

  it('accepts a label as the choice value and ignores unknown option ids', () => {
    const parsed = parseClefChoiceResponse(
      {
        answers: {
          folder: {
            type: 'choice',
            choice: '02 Papers',
            probabilities: { '02 Papers': 0.7, f0: 0.3, bogus: 0.9 },
          },
        },
      },
      mapping,
    )
    expect(parsed!.label).toBe('02 Papers')
    expect(parsed!.confidence).toBe(0.7)
    expect(parsed!.top3).toEqual([
      { folder: '02 Papers', p: 0.7 },
      { folder: '01 Concepts', p: 0.3 },
    ])
    expect(parsed!.inputTokens).toBeNull()
  })

  it('falls back to the answer confidence statistic when the chosen probability is missing', () => {
    const parsed = parseClefChoiceResponse(
      {
        answers: {
          folder: { type: 'choice', choice: 'f0', probabilities: { f1: 0.4 }, confidence: 0.62 },
        },
      },
      mapping,
    )
    expect(parsed!.label).toBe('01 Concepts')
    expect(parsed!.confidence).toBe(0.62)
    expect(parsed!.top3).toEqual([
      { folder: '01 Concepts', p: 0.62 },
      { folder: '02 Papers', p: 0.4 },
    ])
  })

  it('rounds mapped probabilities to 4 decimals', () => {
    const parsed = parseClefChoiceResponse(
      {
        answers: {
          folder: { type: 'choice', choice: 'f0', probabilities: { f0: 0.123456, f1: 0.876544 }, confidence: 0.5 },
        },
      },
      mapping,
    )
    expect(parsed!.confidence).toBe(0.1235)
    expect(parsed!.top3).toEqual([
      { folder: '02 Papers', p: 0.8765 },
      { folder: '01 Concepts', p: 0.1235 },
    ])
  })

  it('rejects malformed or non-choice answers', () => {
    expect(parseClefChoiceResponse(null, mapping)).toBeNull()
    expect(parseClefChoiceResponse({ answers: {} }, mapping)).toBeNull()
    expect(parseClefChoiceResponse({ answers: { folder: { type: 'score', score: 1 } } }, mapping)).toBeNull()
    expect(
      parseClefChoiceResponse(
        { answers: { folder: { type: 'choice', choice: 'unknown-option', probabilities: { f0: 1 }, confidence: 1 } } },
        mapping,
      ),
    ).toBeNull()
    expect(
      parseClefChoiceResponse(
        { answers: { folder: { type: 'choice', choice: 'f0', probabilities: { f0: 'high' }, confidence: 'x' } } },
        mapping,
      ),
    ).toBeNull()
    expect(parseClefChoiceResponse({ answers: { other: { type: 'choice', choice: 'f0', probabilities: { f0: 1 } } } }, mapping)).toBeNull()
  })
})

describe('classifyWithClef', () => {
  const mapping = l1Mapping()

  it('calls env.AI.run with the model id and payload and returns the parsed prediction', async () => {
    const run = vi.fn().mockResolvedValue({
      model: 'clef-2',
      answers: {
        folder: { type: 'choice', choice: 'f4', probabilities: { f4: 0.77, f0: 0.23 }, confidence: 0.1 },
      },
      usage: { input_tokens: 800, output_tokens: 0 },
    })
    const parsed = await classifyWithClef({ AI: { run } }, 'clef-2', 'english note', CLEF_ROUTER_INSTRUCTIONS, mapping)
    expect(run).toHaveBeenCalledTimes(1)
    expect(run).toHaveBeenCalledWith(
      '@cf/cloudflare/clef-2',
      expect.objectContaining({ model: 'clef-2', state: 'english note' }),
    )
    expect(parsed!.label).toBe('10 English')
    expect(parsed!.confidence).toBe(0.77)
  })

  it('uses the clef-flash model id and selector when clef-flash is selected', async () => {
    const run = vi.fn().mockResolvedValue({
      answers: { folder: { type: 'choice', choice: 'f0', probabilities: { f0: 1 }, confidence: 1 } },
    })
    await classifyWithClef({ AI: { run } }, 'clef-flash', 'note', CLEF_ROUTER_INSTRUCTIONS, mapping)
    expect(run.mock.calls[0][0]).toBe('@cf/cloudflare/clef-flash')
    expect(run.mock.calls[0][1]).toMatchObject({ model: 'clef-flash' })
  })

  it('returns null without calling AI when the binding is absent or state is empty', async () => {
    expect(await classifyWithClef({}, 'clef-2', 'note', CLEF_ROUTER_INSTRUCTIONS, mapping)).toBeNull()
    const run = vi.fn()
    expect(await classifyWithClef({ AI: { run } }, 'clef-2', '   ', CLEF_ROUTER_INSTRUCTIONS, mapping)).toBeNull()
    expect(run).not.toHaveBeenCalled()
  })

  it('returns null and warns when Workers AI throws or returns an invalid answer', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const quota = vi.fn().mockRejectedValue(new Error('3040: Workers AI free allocation exceeded'))
      await expect(
        classifyWithClef({ AI: { run: quota } }, 'clef-2', 'note', CLEF_ROUTER_INSTRUCTIONS, mapping),
      ).resolves.toBeNull()
      const garbage = vi.fn().mockResolvedValue({ answers: { folder: { type: 'choice', choice: 'f99' } } })
      await expect(
        classifyWithClef({ AI: { run: garbage } }, 'clef-flash', 'note', CLEF_ROUTER_INSTRUCTIONS, mapping),
      ).resolves.toBeNull()
      expect(warn).toHaveBeenCalled()
    } finally {
      warn.mockRestore()
    }
  })
})

describe('token and neuron estimate', () => {
  it('counts Hangul as heavier than ASCII per character', () => {
    const korean = estimateClefTokens('한'.repeat(150))
    const ascii = estimateClefTokens('a'.repeat(150))
    expect(korean).toBe(100)
    expect(ascii).toBe(38)
    expect(estimateClefTokens('')).toBe(0)
  })

  it('estimates one L1 classification from the real request JSON and the free daily budget', () => {
    const state = '한'.repeat(1200)
    const payload = buildClefRequest('clef-2', state, CLEF_ROUTER_INSTRUCTIONS, l1Mapping())
    const estimate = estimateClefUsage('clef-2', payload)
    expect(estimate.inputTokens).toBeGreaterThan(900)
    expect(estimate.inputTokens).toBeLessThan(1100)
    expect(estimate.neurons).toBeCloseTo((estimate.inputTokens * 21_818) / 1_000_000, 10)
    expect(estimate.notesPerDayFree).toBe(Math.floor(WORKERS_AI_FREE_NEURONS_PER_DAY / estimate.neurons))
    expect(estimate.notesPerDayFree).toBeGreaterThan(400)
    expect(estimate.notesPerDayFree).toBeLessThan(600)
  })

  it('clef-flash fits far more notes per free day than clef-2', () => {
    const state = '한'.repeat(1200)
    const clef2 = estimateClefUsage('clef-2', buildClefRequest('clef-2', state, CLEF_ROUTER_INSTRUCTIONS, l1Mapping()))
    const flash = estimateClefUsage('clef-flash', buildClefRequest('clef-flash', state, CLEF_ROUTER_INSTRUCTIONS, l1Mapping()))
    expect(flash.inputTokens).toBe(clef2.inputTokens)
    expect(flash.neurons).toBeLessThan(clef2.neurons)
    expect(flash.notesPerDayFree).toBeGreaterThan(clef2.notesPerDayFree * 5)
    expect(Math.floor((WORKERS_AI_FREE_NEURONS_PER_DAY / 21_818) * 1_000_000)).toBeGreaterThan(458_000)
  })

  it('grows with the folder list size and the state length', () => {
    const small = estimateClefUsage('clef-2', buildClefRequest('clef-2', '한'.repeat(500), CLEF_ROUTER_INSTRUCTIONS, l1Mapping()))
    const bigCriteria = buildClefFolderMapping([...DEFAULT_CLEF_L1_LABELS, ...DEFAULT_CLEF_L2_LABELS])!
    const bigger = estimateClefUsage('clef-2', buildClefRequest('clef-2', '한'.repeat(500), CLEF_ROUTER_INSTRUCTIONS, bigCriteria))
    const longer = estimateClefUsage('clef-2', buildClefRequest('clef-2', '한'.repeat(1200), CLEF_ROUTER_INSTRUCTIONS, l1Mapping()))
    expect(bigger.inputTokens).toBeGreaterThan(small.inputTokens)
    expect(longer.inputTokens).toBeGreaterThan(small.inputTokens)
  })
})
