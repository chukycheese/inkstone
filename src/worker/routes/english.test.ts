import { Hono } from 'hono'
import { describe, expect, it, vi } from 'vitest'
import type { AppBindings } from '../env'
import { errorResponse } from '../lib/errors'
import { englishRoutes } from './english'

function createTestApp(db: D1Database, ai?: Ai) {
  const app = new Hono<AppBindings>()
  app.onError((err, c) => errorResponse(c, err))
  app.use('*', async (c, next) => {
    c.set('userId', 'user-1')
    c.env = { DB: db, AI: ai } as AppBindings['Bindings']
    await next()
  })
  app.route('/api/english', englishRoutes)
  return app
}

function makeMockDb() {
  const submissions = new Map<string, {
    id: string
    user_id: string
    note_id: string
    study_mode: 'weekday' | 'weekend'
    answer: string
    word_count: number
    feedback_json: string | null
    graded_at: number | null
    created_at: number
  }>()
  const meta = new Map<string, string>()

  const db = {
    prepare(sql: string) {
      return {
        bind(...args: unknown[]) {
          return {
            first: async <T,>() => {
              if (sql.includes('FROM app_meta')) {
                const val = meta.get(String(args[0]))
                return (val !== undefined ? { value: val } : null) as T
              }
              if (sql.includes('FROM notes n') && sql.includes('WHERE n.id = ?1')) {
                if (args[0] === '01ARZ3NDEKTSV4RRFFQ69G5FAV' && args[1] === 'user-1') {
                  return {
                    id: '01ARZ3NDEKTSV4RRFFQ69G5FAV',
                    title: '[Weekday] Clean Energy',
                    content: '## Passage\nSolar costs fell.\n## Question\nWhy does solar adoption matter?',
                    updated_at: 1000,
                    folder_name: '10 English',
                  } as T
                }
                return null as T
              }
              if (sql.includes('FROM english_study_submissions') && sql.includes('WHERE id = ?1')) {
                const row = submissions.get(String(args[0]))
                if (!row || row.user_id !== args[1]) return null as T
                return row as T
              }
              return null as T
            },
            all: async <T,>() => {
              if (sql.includes('FROM english_study_submissions')) {
                const list = [...submissions.values()]
                  .filter((r) => r.user_id === args[0] && r.note_id === args[1])
                  .sort((a, b) => b.created_at - a.created_at)
                return { results: list as T[] }
              }
              return { results: [] as T[] }
            },
            run: async () => {
              if (sql.includes('INSERT INTO english_study_submissions')) {
                const [id, user_id, note_id, study_mode, answer, word_count, created_at] = args as [
                  string, string, string, 'weekday' | 'weekend', string, number, number,
                ]
                submissions.set(id, {
                  id,
                  user_id,
                  note_id,
                  study_mode,
                  answer,
                  word_count,
                  feedback_json: null,
                  graded_at: null,
                  created_at,
                })
              } else if (sql.includes('UPDATE english_study_submissions')) {
                const [feedback_json, graded_at, id, user_id] = args as [string, number, string, string]
                const row = submissions.get(id)
                if (row && row.user_id === user_id) {
                  row.feedback_json = feedback_json
                  row.graded_at = graded_at
                }
              } else if (sql.includes('INSERT INTO app_meta')) {
                meta.set(String(args[0]), String(args[1]))
              }
              return { meta: { changes: 1 } }
            },
          }
        },
      }
    },
  } as unknown as D1Database

  return { db, submissions }
}

describe('englishRoutes', () => {
  it('fetches study document, submits answer, and grades with Workers AI', async () => {
    const { db } = makeMockDb()
    const aiRun = vi.fn(async () => ({
      response: JSON.stringify({
        overallScore: 90,
        summary: 'Strong, clear paragraph.',
        expressionAccuracy: { score: 90, feedback: 'Accurate.', corrections: [] },
        naturalness: { score: 90, feedback: 'Natural.', suggestions: [] },
        improvedExamples: ['Solar adoption matters because falling costs accelerate clean energy transitions.'],
        rubricNotes: 'Directly addressed the prompt.',
      }),
    }))

    const app = createTestApp(db, { run: aiRun } as unknown as Ai)

    const getRes = await app.request('/api/english/study/01ARZ3NDEKTSV4RRFFQ69G5FAV')
    expect(getRes.status).toBe(200)
    const getBody = await getRes.json() as { document: { topic: string }; submissions: unknown[] }
    expect(getBody.document.topic).toBe('Clean Energy')
    expect(getBody.submissions).toEqual([])

    const postRes = await app.request('/api/english/study/01ARZ3NDEKTSV4RRFFQ69G5FAV/submissions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        answer: 'Solar adoption matters because clean energy lowers emissions.',
        mode: 'weekday',
      }),
    })
    expect(postRes.status).toBe(201)
    const postBody = await postRes.json() as {
      gradingStatus: string
      submission: { id: string; wordCount: number; feedback: { overallScore: number } | null }
    }
    expect(postBody.gradingStatus).toBe('graded')
    expect(postBody.submission.wordCount).toBe(8)
    expect(postBody.submission.feedback?.overallScore).toBe(90)
  })

  it('saves submission and allows retrying grading when AI is initially skipped', async () => {
    const { db } = makeMockDb()
    const aiRun = vi.fn(async () => ({
      response: JSON.stringify({
        overallScore: 82,
        summary: 'Good essay structure.',
        expressionAccuracy: { score: 80, feedback: 'Solid.', corrections: [] },
        naturalness: { score: 84, feedback: 'Natural.', suggestions: [] },
        improvedExamples: [],
        rubricNotes: 'Meets criteria.',
      }),
    }))
    const app = createTestApp(db, { run: aiRun } as unknown as Ai)

    const postRes = await app.request('/api/english/study/01ARZ3NDEKTSV4RRFFQ69G5FAV/submissions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ answer: 'Draft essay response.', mode: 'weekend', grade: false }),
    })
    expect(postRes.status).toBe(201)
    const postBody = await postRes.json() as {
      gradingStatus: string
      submission: { id: string; feedback: unknown }
    }
    expect(postBody.gradingStatus).toBe('skipped')
    expect(postBody.submission.feedback).toBeNull()

    const gradeRes = await app.request(`/api/english/submissions/${postBody.submission.id}/grade`, {
      method: 'POST',
    })
    expect(gradeRes.status).toBe(200)
    const gradeBody = await gradeRes.json() as {
      gradingStatus: string
      submission: { feedback: { overallScore: number } | null }
    }
    expect(gradeBody.gradingStatus).toBe('graded')
    expect(gradeBody.submission.feedback?.overallScore).toBe(82)
  })
})
