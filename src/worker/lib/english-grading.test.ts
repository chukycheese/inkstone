import { describe, expect, it, vi } from 'vitest'
import { buildGradingPrompt, gradeEnglishSubmission, parseGradingFeedback } from './english-grading'
import { parseStudyDocument } from './english-study'

describe('parseGradingFeedback', () => {
  it('parses fenced JSON feedback and normalizes scores', () => {
    const raw = [
      '```json',
      JSON.stringify({
        overallScore: 88,
        summary: 'Clear argument with minor article errors.',
        expressionAccuracy: {
          score: 84,
          feedback: 'Watch article usage before singular nouns.',
          corrections: [
            { original: 'in city', revised: 'in the city', reason: 'Missing definite article' },
          ],
        },
        naturalness: {
          score: 91,
          feedback: 'Smooth transitions and natural collocations.',
          suggestions: ['Try "alleviate congestion" instead of "make traffic less".'],
        },
        improvedExamples: ['Expanding public transit can significantly alleviate urban congestion.'],
        rubricNotes: 'Directly answered the prompt within the target word count.',
      }),
      '```',
    ].join('\n')

    const feedback = parseGradingFeedback(raw)
    expect(feedback).not.toBeNull()
    expect(feedback?.overallScore).toBe(88)
    expect(feedback?.expressionAccuracy.corrections).toHaveLength(1)
    expect(feedback?.naturalness.suggestions).toHaveLength(1)
    expect(feedback?.improvedExamples).toHaveLength(1)
  })

  it('falls back gracefully when model returns plain text', () => {
    const feedback = parseGradingFeedback('Good effort! Try to vary your sentence openings.')
    expect(feedback?.overallScore).toBe(75)
    expect(feedback?.summary).toContain('Good effort!')
  })
})

describe('gradeEnglishSubmission', () => {
  const doc = parseStudyDocument(
    'note-1',
    '[Weekday] Public Transit',
    '## Passage\nMany cities subsidize buses.\n## Question\nShould public transit be free?',
  )

  it('builds prompt and calls Workers AI mock', async () => {
    const prompt = buildGradingPrompt(doc, 'Free transit reduces car dependency.', 'weekday')
    expect(prompt.system).toContain('Weekday short paragraph task')
    expect(prompt.user).toContain('Should public transit be free?')

    const aiRun = vi.fn(async () => ({
      response: JSON.stringify({
        overallScore: 85,
        summary: 'Concise and clear.',
        expressionAccuracy: { score: 85, feedback: 'Accurate grammar.', corrections: [] },
        naturalness: { score: 86, feedback: 'Natural phrasing.', suggestions: [] },
        improvedExamples: ['Making public transit free can meaningfully reduce car dependency.'],
        rubricNotes: 'Well aligned.',
      }),
    }))

    const feedback = await gradeEnglishSubmission(
      { AI: { run: aiRun } as unknown as Ai },
      doc,
      'Free transit reduces car dependency.',
      'weekday',
    )

    expect(aiRun).toHaveBeenCalledTimes(1)
    expect(feedback?.overallScore).toBe(85)
    expect(feedback?.improvedExamples[0]).toContain('reduce car dependency')
  })

  it('returns null when no AI provider is configured', async () => {
    const feedback = await gradeEnglishSubmission({}, doc, 'Test answer.', 'weekday')
    expect(feedback).toBeNull()
  })
})
