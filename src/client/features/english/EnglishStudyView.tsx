import { useEffect, useMemo, useState } from 'react'
import { ArrowLeft, BookOpen, CheckCircle2, FileText, RefreshCw, Send, Sparkles } from 'lucide-react'
import type {
  EnglishGradingFeedback,
  EnglishGradingStatus,
  EnglishStudyDocument,
  EnglishStudyMode,
  EnglishSubmission,
} from '@shared/types'
import { Button, Spinner } from '../../components/primitives'
import { Segmented } from '../../components/form'
import { api, ApiError } from '../../lib/api'
import { cn } from '../../lib/cn'
import { t } from '../../lib/i18n'
import { fullTime } from '../../lib/time'
import { useSession } from '../../store/session'
import { useUi } from '../../store/ui'

function countWords(text: string): number {
  const trimmed = text.trim()
  return trimmed ? trimmed.split(/\s+/).filter(Boolean).length : 0
}

function draftStorageKey(userId: string | undefined, noteId: string): string {
  return `inkstone:english-draft:${userId ?? 'anon'}:${noteId}`
}

function readDraft(userId: string | undefined, noteId: string): string {
  try {
    return localStorage.getItem(draftStorageKey(userId, noteId)) ?? ''
  } catch {
    return ''
  }
}

function writeDraft(userId: string | undefined, noteId: string, value: string): void {
  try {
    const key = draftStorageKey(userId, noteId)
    if (value) localStorage.setItem(key, value)
    else localStorage.removeItem(key)
  } catch {
    return
  }
}

function gradingStatusMessage(status: EnglishGradingStatus): string | null {
  if (status === 'budget_exceeded') return t('english.grading_budget_exceeded')
  if (status === 'unconfigured') return t('english.grading_unconfigured')
  if (status === 'failed') return t('english.grading_failed')
  return null
}

export function EnglishStudyView({
  noteId,
  day,
  onNavigate,
}: {
  noteId: string | null
  day?: string
  onNavigate: (path: string) => void
}) {
  const userId = useSession((s) => s.user?.id)
  const toast = useUi((s) => s.toast)

  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [doc, setDoc] = useState<EnglishStudyDocument | null>(null)
  const [submissions, setSubmissions] = useState<EnglishSubmission[]>([])
  const [selectedSubmissionId, setSelectedSubmissionId] = useState<string | null>(null)

  const [mode, setMode] = useState<EnglishStudyMode>('weekday')
  const [answer, setAnswer] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [retryingId, setRetryingId] = useState<string | null>(null)
  const [statusNotice, setStatusNotice] = useState<string | null>(null)

  useEffect(() => {
    const controller = new AbortController()
    setLoading(true)
    setError(null)
    setStatusNotice(null)

    const load = noteId
      ? api.english.getStudy(noteId, controller.signal)
      : api.english.today(day, controller.signal)

    void load
      .then((res) => {
        if (controller.signal.aborted) return
        setDoc(res.document)
        setSubmissions(res.submissions)
        setSelectedSubmissionId(res.submissions[0]?.id ?? null)
        if (res.document) {
          setMode(res.document.mode)
          setAnswer(readDraft(userId, res.document.noteId))
        }
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return
        if (err instanceof ApiError && err.status === 404) {
          setDoc(null)
          return
        }
        setError(err instanceof Error ? err.message : t('english.load_failed'))
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false)
      })

    return () => controller.abort()
  }, [noteId, day, userId])

  const wordCount = useMemo(() => countWords(answer), [answer])
  const selectedSubmission = useMemo(
    () => submissions.find((item) => item.id === selectedSubmissionId) ?? submissions[0] ?? null,
    [submissions, selectedSubmissionId],
  )

  const handleAnswerChange = (next: string) => {
    setAnswer(next)
    if (doc) writeDraft(userId, doc.noteId, next)
  }

  const handleSubmit = async () => {
    if (!doc || submitting) return
    const trimmed = answer.trim()
    if (!trimmed) {
      toast({ title: t('english.empty_answer'), tone: 'warning' })
      return
    }
    setSubmitting(true)
    setStatusNotice(null)
    try {
      const result = await api.english.submit(doc.noteId, {
        answer: trimmed,
        mode,
        grade: true,
      })
      setSubmissions((prev) => [result.submission, ...prev])
      setSelectedSubmissionId(result.submission.id)
      writeDraft(userId, doc.noteId, '')
      setAnswer('')
      const notice = gradingStatusMessage(result.gradingStatus)
      if (notice) setStatusNotice(notice)
    } catch (err) {
      const msg = err instanceof ApiError ? err.message : t('english.load_failed')
      toast({ title: msg, tone: 'danger' })
    } finally {
      setSubmitting(false)
    }
  }

  const handleRetryGrade = async (submissionId: string) => {
    if (retryingId) return
    setRetryingId(submissionId)
    setStatusNotice(null)
    try {
      const result = await api.english.grade(submissionId)
      setSubmissions((prev) =>
        prev.map((item) => (item.id === result.submission.id ? result.submission : item)),
      )
      const notice = gradingStatusMessage(result.gradingStatus)
      if (notice) setStatusNotice(notice)
    } catch (err) {
      const msg = err instanceof ApiError ? err.message : t('english.grading_failed')
      toast({ title: msg, tone: 'danger' })
    } finally {
      setRetryingId(null)
    }
  }

  if (loading) {
    return (
      <div className="flex h-full items-center justify-center bg-[var(--bg-base)] text-[var(--text-tertiary)]">
        <Spinner size={20} />
      </div>
    )
  }

  if (error || !doc) {
    return (
      <div className="flex h-full flex-col items-center justify-center bg-[var(--bg-base)] px-6 text-center">
        <BookOpen size={28} className="mb-3 text-[var(--text-tertiary)]" />
        <h1 className="text-[17px] font-semibold text-[var(--text-primary)]">
          {error ? t('english.load_failed') : t('english.not_found')}
        </h1>
        <p className="mt-1.5 max-w-md text-[13px] text-[var(--text-secondary)]">
          {error || t('english.not_found_description')}
        </p>
        <Button className="mt-4" variant="secondary" icon={<ArrowLeft size={14} />} onClick={() => onNavigate('/')}>
          {t('english.back_to_notes')}
        </Button>
      </div>
    )
  }

  const targetRange = mode === 'weekend'
    ? (doc.mode === 'weekend' ? doc.targetWords : { min: 200, max: 350 })
    : (doc.mode === 'weekday' ? doc.targetWords : { min: 40, max: 120 })
  const inRange = wordCount >= targetRange.min && wordCount <= targetRange.max

  return (
    <div className="h-full overflow-y-auto bg-[var(--bg-base)] text-[var(--text-primary)]">
      <header className="sticky top-0 z-10 border-b border-[var(--border-subtle)] bg-[var(--bg-base)]/95 backdrop-blur-sm">
        <div className="mx-auto flex max-w-4xl items-center justify-between gap-3 px-4 py-3 sm:px-6">
          <div className="flex min-w-0 items-center gap-2">
            <Button size="sm" variant="ghost" icon={<ArrowLeft size={14} />} onClick={() => onNavigate('/')}>
              {t('english.back_to_notes')}
            </Button>
          </div>
          <div className="flex items-center gap-2">
            <span className="hidden rounded-full bg-[var(--accent-softer)] px-2.5 py-0.5 text-[11.5px] font-medium text-[var(--accent)] sm:inline-flex">
              {doc.mode === 'weekend' ? t('english.mode_weekend') : t('english.mode_weekday')}
            </span>
            <Button
              size="sm"
              variant="secondary"
              icon={<FileText size={13} />}
              onClick={() => onNavigate(`/n/${doc.noteId}`)}
            >
              {t('english.open_in_editor')}
            </Button>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-4xl space-y-6 px-4 py-6 sm:px-6">
        <section className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h1 className="text-[22px] font-semibold tracking-tight text-[var(--text-primary)]">
              {doc.topic}
            </h1>
            <span className="rounded-full border border-[var(--border-default)] px-2.5 py-0.5 text-[11.5px] text-[var(--text-secondary)]">
              {t('english.target_words', { min: targetRange.min, max: targetRange.max })}
            </span>
          </div>

          {doc.passage && (
            <div className="rounded-[var(--r-lg)] border border-[var(--border-default)] bg-[var(--bg-raised)] p-4 sm:p-5">
              <div className="mb-2 text-[11px] font-semibold uppercase tracking-wider text-[var(--text-tertiary)]">
                {t('english.passage_label')}
              </div>
              <div className="whitespace-pre-wrap text-[14.5px] leading-relaxed text-[var(--text-primary)]">
                {doc.passage}
              </div>
            </div>
          )}

          <div className="rounded-[var(--r-lg)] border border-[var(--accent)]/30 bg-[var(--accent-softer)] p-4 sm:p-5">
            <div className="mb-1.5 text-[11px] font-semibold uppercase tracking-wider text-[var(--accent)]">
              {t('english.question_label')}
            </div>
            <div className="whitespace-pre-wrap text-[15px] font-medium leading-relaxed text-[var(--text-primary)]">
              {doc.question}
            </div>
          </div>

          {(doc.rubric || doc.keyExpressions.length > 0) && (
            <div className="grid gap-3 sm:grid-cols-2">
              {doc.rubric && (
                <div className="rounded-[var(--r-md)] border border-[var(--border-subtle)] bg-[var(--bg-raised)] p-3.5 text-[12.5px]">
                  <div className="mb-1 font-semibold text-[var(--text-secondary)]">
                    {t('english.rubric_label')}
                  </div>
                  <p className="leading-relaxed text-[var(--text-secondary)]">{doc.rubric}</p>
                </div>
              )}
              {doc.keyExpressions.length > 0 && (
                <div className="rounded-[var(--r-md)] border border-[var(--border-subtle)] bg-[var(--bg-raised)] p-3.5 text-[12.5px]">
                  <div className="mb-1.5 font-semibold text-[var(--text-secondary)]">
                    {t('english.key_expressions_label')}
                  </div>
                  <ul className="space-y-1 text-[var(--text-secondary)]">
                    {doc.keyExpressions.map((expr, idx) => (
                      <li key={idx}>• {expr}</li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          )}
        </section>

        <section className="space-y-3 rounded-[var(--r-lg)] border border-[var(--border-default)] bg-[var(--bg-raised)] p-4 sm:p-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <label
              htmlFor="english-study-answer"
              className="text-[13px] font-semibold text-[var(--text-primary)]"
            >
              {t('english.your_answer_label')}
            </label>
            <Segmented<EnglishStudyMode>
              value={mode}
              onChange={setMode}
              options={[
                { value: 'weekday', label: t('english.mode_weekday') },
                { value: 'weekend', label: t('english.mode_weekend') },
              ]}
            />
          </div>

          <textarea
            id="english-study-answer"
            value={answer}
            onChange={(event) => handleAnswerChange(event.target.value)}
            rows={mode === 'weekend' ? 10 : 5}
            placeholder={
              mode === 'weekend' ? t('english.weekend_placeholder') : t('english.weekday_placeholder')
            }
            className="w-full resize-y rounded-[var(--r-md)] border border-[var(--border-default)] bg-[var(--bg-base)] p-3 text-[14px] leading-relaxed text-[var(--text-primary)] placeholder:text-[var(--text-tertiary)] focus:border-[var(--accent)] focus:outline-none"
          />

          <div className="flex flex-wrap items-center justify-between gap-3">
            <span
              className={cn(
                'text-[12px]',
                inRange ? 'text-[var(--accent)] font-medium' : 'text-[var(--text-secondary)]',
              )}
            >
              {t('english.word_count', { count: wordCount })} ·{' '}
              {t('english.target_words', { min: targetRange.min, max: targetRange.max })}
            </span>
            <Button
              variant="primary"
              loading={submitting}
              disabled={submitting || !answer.trim()}
              icon={<Send size={14} />}
              onClick={() => void handleSubmit()}
            >
              {submitting ? t('english.submitting') : t('english.submit_and_grade')}
            </Button>
          </div>

          {statusNotice && (
            <div className="rounded-[var(--r-md)] border border-[var(--border-default)] bg-[var(--bg-base)] px-3 py-2 text-[12.5px] text-[var(--text-secondary)]">
              {statusNotice}
            </div>
          )}
        </section>

        {selectedSubmission && (
          <section className="space-y-4">
            <SubmissionFeedbackCard
              submission={selectedSubmission}
              retrying={retryingId === selectedSubmission.id}
              onRetry={() => void handleRetryGrade(selectedSubmission.id)}
            />

            {submissions.length > 1 && (
              <div className="space-y-2">
                <div className="text-[12px] font-semibold text-[var(--text-secondary)]">
                  {t('english.history_label')}
                </div>
                <div className="flex flex-wrap gap-2">
                  {submissions.map((item) => {
                    const active = item.id === selectedSubmission.id
                    return (
                      <button
                        key={item.id}
                        type="button"
                        onClick={() => setSelectedSubmissionId(item.id)}
                        className={cn(
                          'rounded-[var(--r-md)] border px-3 py-1.5 text-left text-[12px] transition-colors',
                          active
                            ? 'border-[var(--accent)] bg-[var(--accent-softer)] text-[var(--accent)]'
                            : 'border-[var(--border-default)] bg-[var(--bg-raised)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]',
                        )}
                      >
                        <span>{fullTime(item.createdAt)}</span>
                        <span className="ml-2 opacity-80">
                          ({t('english.word_count', { count: item.wordCount })})
                        </span>
                        {item.feedback && (
                          <span className="ml-2 font-semibold">
                            {t('english.overall_score', { score: item.feedback.overallScore })}
                          </span>
                        )}
                      </button>
                    )
                  })}
                </div>
              </div>
            )}
          </section>
        )}
      </main>
    </div>
  )
}

function SubmissionFeedbackCard({
  submission,
  retrying,
  onRetry,
}: {
  submission: EnglishSubmission
  retrying: boolean
  onRetry: () => void
}) {
  const feedback = submission.feedback

  return (
    <div className="space-y-4 rounded-[var(--r-lg)] border border-[var(--border-default)] bg-[var(--bg-raised)] p-4 sm:p-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Sparkles size={16} className="text-[var(--accent)]" />
          <h2 className="text-[15px] font-semibold text-[var(--text-primary)]">
            {t('english.feedback_title')}
          </h2>
        </div>
        {feedback ? (
          <span className="inline-flex items-center gap-1 rounded-full bg-[var(--accent-softer)] px-3 py-0.5 text-[13px] font-semibold text-[var(--accent)]">
            <CheckCircle2 size={13} />
            {t('english.overall_score', { score: feedback.overallScore })}
          </span>
        ) : (
          <Button
            size="sm"
            variant="secondary"
            loading={retrying}
            disabled={retrying}
            icon={<RefreshCw size={13} />}
            onClick={onRetry}
          >
            {t('english.retry_grade')}
          </Button>
        )}
      </div>

      <div className="rounded-[var(--r-md)] border border-[var(--border-subtle)] bg-[var(--bg-base)] p-3 text-[13px] leading-relaxed text-[var(--text-secondary)]">
        <div className="whitespace-pre-wrap">{submission.answer}</div>
      </div>

      {!feedback ? (
        <p className="text-[13px] text-[var(--text-secondary)]">{t('english.grading_pending')}</p>
      ) : (
        <FeedbackDetails feedback={feedback} />
      )}
    </div>
  )
}

function FeedbackDetails({ feedback }: { feedback: EnglishGradingFeedback }) {
  return (
    <div className="space-y-4 text-[13.5px]">
      <p className="leading-relaxed text-[var(--text-primary)]">{feedback.summary}</p>

      <div className="grid gap-3 sm:grid-cols-2">
        <div className="rounded-[var(--r-md)] border border-[var(--border-subtle)] bg-[var(--bg-base)] p-3.5">
          <div className="mb-1.5 flex items-center justify-between font-semibold text-[var(--text-primary)]">
            <span>{t('english.expression_accuracy')}</span>
            <span className="text-[var(--accent)]">
              {t('english.overall_score', { score: feedback.expressionAccuracy.score })}
            </span>
          </div>
          <p className="text-[12.5px] leading-relaxed text-[var(--text-secondary)]">
            {feedback.expressionAccuracy.feedback}
          </p>
          {feedback.expressionAccuracy.corrections.length > 0 && (
            <div className="mt-2.5 space-y-2">
              <div className="text-[11.5px] font-semibold uppercase tracking-wider text-[var(--text-tertiary)]">
                {t('english.corrections_label')}
              </div>
              {feedback.expressionAccuracy.corrections.map((item, idx) => (
                <div
                  key={idx}
                  className="rounded-[var(--r-sm)] border border-[var(--border-subtle)] bg-[var(--bg-raised)] p-2 text-[12px]"
                >
                  <div className="line-through text-[var(--text-tertiary)]">{item.original}</div>
                  <div className="font-medium text-[var(--accent)]">{item.revised}</div>
                  <div className="mt-0.5 text-[11.5px] text-[var(--text-secondary)]">{item.reason}</div>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="rounded-[var(--r-md)] border border-[var(--border-subtle)] bg-[var(--bg-base)] p-3.5">
          <div className="mb-1.5 flex items-center justify-between font-semibold text-[var(--text-primary)]">
            <span>{t('english.naturalness')}</span>
            <span className="text-[var(--accent)]">
              {t('english.overall_score', { score: feedback.naturalness.score })}
            </span>
          </div>
          <p className="text-[12.5px] leading-relaxed text-[var(--text-secondary)]">
            {feedback.naturalness.feedback}
          </p>
          {feedback.naturalness.suggestions.length > 0 && (
            <div className="mt-2.5 space-y-1">
              <div className="text-[11.5px] font-semibold uppercase tracking-wider text-[var(--text-tertiary)]">
                {t('english.suggestions_label')}
              </div>
              <ul className="space-y-1 text-[12px] text-[var(--text-secondary)]">
                {feedback.naturalness.suggestions.map((item, idx) => (
                  <li key={idx}>• {item}</li>
                ))}
              </ul>
            </div>
          )}
        </div>
      </div>

      {feedback.improvedExamples.length > 0 && (
        <div className="rounded-[var(--r-md)] border border-[var(--border-subtle)] bg-[var(--bg-base)] p-3.5">
          <div className="mb-1.5 font-semibold text-[var(--text-primary)]">
            {t('english.improved_examples')}
          </div>
          <div className="space-y-2 text-[13px] leading-relaxed text-[var(--text-secondary)]">
            {feedback.improvedExamples.map((example, idx) => (
              <p key={idx} className="rounded-[var(--r-sm)] bg-[var(--bg-raised)] p-2.5">
                {example}
              </p>
            ))}
          </div>
        </div>
      )}

      {feedback.rubricNotes && (
        <div className="rounded-[var(--r-md)] border border-[var(--border-subtle)] bg-[var(--bg-base)] p-3.5">
          <div className="mb-1 font-semibold text-[var(--text-primary)]">
            {t('english.rubric_notes')}
          </div>
          <p className="text-[12.5px] leading-relaxed text-[var(--text-secondary)]">
            {feedback.rubricNotes}
          </p>
        </div>
      )}
    </div>
  )
}
