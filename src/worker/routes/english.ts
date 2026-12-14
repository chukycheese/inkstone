import { Hono } from 'hono'
import type {
  EnglishGradingFeedback,
  EnglishGradingStatus,
  EnglishStudyMode,
  EnglishSubmission,
} from '@shared/types'
import type { AppBindings } from '../env'
import { tryConsumeAiBudgetCall } from '../lib/ai-budget'
import { hasChatProvider } from '../lib/ai-chat'
import { gradeEnglishSubmission } from '../lib/english-grading'
import {
  countEnglishWords,
  loadStudyDocumentById,
  selectStudyDocumentForDay,
  targetStudyModeForDay,
} from '../lib/english-study'
import { ApiError } from '../lib/errors'
import { newId } from '../lib/id'
import { toKstDayAndMinutes } from '../lib/kst-time'
import { JSON_BODY_LIMITS, readJson } from '../lib/request'
import { requireAuth } from '../middleware/auth'

export const englishRoutes = new Hono<AppBindings>()

englishRoutes.use('*', requireAuth)

const MAX_ANSWER_LENGTH = 20_000
const SUBMISSION_HISTORY_LIMIT = 10

interface SubmissionRow {
  id: string
  note_id: string
  study_mode: EnglishStudyMode
  answer: string
  word_count: number
  feedback_json: string | null
  graded_at: number | null
  created_at: number
}

function parseFeedbackJson(raw: string | null): EnglishGradingFeedback | null {
  if (!raw) return null
  try {
    return JSON.parse(raw) as EnglishGradingFeedback
  } catch {
    return null
  }
}

function rowToSubmission(row: SubmissionRow): EnglishSubmission {
  return {
    id: row.id,
    noteId: row.note_id,
    mode: row.study_mode,
    answer: row.answer,
    wordCount: row.word_count,
    feedback: parseFeedbackJson(row.feedback_json),
    gradedAt: row.graded_at,
    createdAt: row.created_at,
  }
}

function normalizeMode(raw: unknown, fallback: EnglishStudyMode): EnglishStudyMode {
  return raw === 'weekday' || raw === 'weekend' ? raw : fallback
}

function normalizeDayParam(raw: string | undefined): string {
  if (raw && /^\d{4}-\d{2}-\d{2}$/.test(raw)) return raw
  return toKstDayAndMinutes(new Date()).day
}

async function listSubmissionsForNote(
  db: D1Database,
  userId: string,
  noteId: string,
): Promise<EnglishSubmission[]> {
  const { results } = await db.prepare(
    `SELECT id, note_id, study_mode, answer, word_count, feedback_json, graded_at, created_at
       FROM english_study_submissions
      WHERE user_id = ?1 AND note_id = ?2
      ORDER BY created_at DESC
      LIMIT ?3`,
  ).bind(userId, noteId, SUBMISSION_HISTORY_LIMIT).all<SubmissionRow>()
  return results.map(rowToSubmission)
}

async function runGradingForSubmission(
  env: AppBindings['Bindings'],
  userId: string,
  submission: EnglishSubmission,
  doc: Awaited<ReturnType<typeof loadStudyDocumentById>>,
): Promise<{ submission: EnglishSubmission; gradingStatus: EnglishGradingStatus }> {
  if (!doc) return { submission, gradingStatus: 'failed' }
  if (!hasChatProvider(env)) return { submission, gradingStatus: 'unconfigured' }

  const budget = await tryConsumeAiBudgetCall(env.DB, userId, 'english-grade')
  if (!budget.allowed) return { submission, gradingStatus: 'budget_exceeded' }

  const feedback = await gradeEnglishSubmission(env, doc, submission.answer, submission.mode)
  if (!feedback) return { submission, gradingStatus: 'failed' }

  const gradedAt = Date.now()
  await env.DB.prepare(
    `UPDATE english_study_submissions
        SET feedback_json = ?1, graded_at = ?2
      WHERE id = ?3 AND user_id = ?4`,
  ).bind(JSON.stringify(feedback), gradedAt, submission.id, userId).run()

  return {
    submission: { ...submission, feedback, gradedAt },
    gradingStatus: 'graded',
  }
}

englishRoutes.get('/today', async (c) => {
  const userId = c.get('userId')
  const day = normalizeDayParam(c.req.query('day'))
  const mode = targetStudyModeForDay(day)
  const document = await selectStudyDocumentForDay(c.env.DB, userId, day)
  const submissions = document
    ? await listSubmissionsForNote(c.env.DB, userId, document.noteId)
    : []
  return c.json({ day, mode, document, submissions })
})

englishRoutes.get('/study/:noteId', async (c) => {
  const userId = c.get('userId')
  const noteId = c.req.param('noteId').trim()
  if (!noteId) throw ApiError.badRequest('missing noteId')
  const document = await loadStudyDocumentById(c.env.DB, userId, noteId)
  if (!document) throw ApiError.notFound('Study document not found')
  const submissions = await listSubmissionsForNote(c.env.DB, userId, noteId)
  return c.json({ document, submissions })
})

englishRoutes.post('/study/:noteId/submissions', async (c) => {
  const userId = c.get('userId')
  const noteId = c.req.param('noteId').trim()
  if (!noteId) throw ApiError.badRequest('missing noteId')

  const document = await loadStudyDocumentById(c.env.DB, userId, noteId)
  if (!document) throw ApiError.notFound('Study document not found')

  const body = await readJson<{ answer?: unknown; mode?: unknown; grade?: unknown }>(
    c,
    JSON_BODY_LIMITS.note,
  )
  const answer = typeof body.answer === 'string' ? body.answer.trim() : ''
  if (!answer) throw ApiError.badRequest('answer is required')
  if (answer.length > MAX_ANSWER_LENGTH) throw ApiError.badRequest('answer is too long')

  const mode = normalizeMode(body.mode, document.mode)
  const wordCount = countEnglishWords(answer)
  const id = newId()
  const createdAt = Date.now()

  await c.env.DB.prepare(
    `INSERT INTO english_study_submissions
       (id, user_id, note_id, study_mode, answer, word_count, feedback_json, graded_at, created_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, NULL, NULL, ?7)`,
  ).bind(id, userId, noteId, mode, answer, wordCount, createdAt).run()

  const baseSubmission: EnglishSubmission = {
    id,
    noteId,
    mode,
    answer,
    wordCount,
    feedback: null,
    gradedAt: null,
    createdAt,
  }

  if (body.grade === false) {
    return c.json({ submission: baseSubmission, gradingStatus: 'skipped' as const }, 201)
  }

  const graded = await runGradingForSubmission(c.env, userId, baseSubmission, document)
  return c.json(graded, 201)
})

englishRoutes.post('/submissions/:submissionId/grade', async (c) => {
  const userId = c.get('userId')
  const submissionId = c.req.param('submissionId').trim()
  if (!submissionId) throw ApiError.badRequest('missing submissionId')

  const row = await c.env.DB.prepare(
    `SELECT id, note_id, study_mode, answer, word_count, feedback_json, graded_at, created_at
       FROM english_study_submissions
      WHERE id = ?1 AND user_id = ?2
      LIMIT 1`,
  ).bind(submissionId, userId).first<SubmissionRow>()
  if (!row) throw ApiError.notFound('Submission not found')

  const document = await loadStudyDocumentById(c.env.DB, userId, row.note_id)
  if (!document) throw ApiError.notFound('Study document not found')

  const graded = await runGradingForSubmission(c.env, userId, rowToSubmission(row), document)
  return c.json(graded)
})
