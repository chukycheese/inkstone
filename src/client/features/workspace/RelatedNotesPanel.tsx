import { useEffect, useRef, useState } from 'react'
import { ArrowUpRight, Sparkles } from 'lucide-react'
import type { RelatedNote } from '@shared/types'
import { api } from '../../lib/api'
import { t } from '../../lib/i18n'
import { useNotes } from '../../store/notes'

export function RelatedNotesPanel({ noteId }: { noteId: string }) {
  const [related, setRelated] = useState<RelatedNote[]>([])
  const openNote = useNotes((s) => s.openNote)
  const rev = useNotes((s) => s.notes[noteId]?.rev ?? 0)
  const prevNoteIdRef = useRef(noteId)

  useEffect(() => {
    if (prevNoteIdRef.current !== noteId) {
      prevNoteIdRef.current = noteId
      setRelated([])
    }
    const controller = new AbortController()
    let cancelled = false
    api.notes
      .related(noteId, controller.signal)
      .then((res) => {
        if (!cancelled) setRelated(res.related)
      })
      .catch(() => {
        if (!cancelled) setRelated([])
      })
    return () => {
      cancelled = true
      controller.abort()
    }
  }, [noteId, rev])

  if (related.length === 0) return null

  return (
    <section
      data-related-notes
      aria-label={t('workspace.related_notes')}
      className="shrink-0 border-t border-[var(--border-subtle)] bg-[var(--bg-base)] px-3 py-2"
    >
      <div className="mb-1.5 flex items-center gap-1.5 text-[10.5px] font-semibold tracking-[0.06em] text-[var(--text-quaternary)]">
        <Sparkles size={11} />
        <span>{t('workspace.related_notes')}</span>
        <span className="tabular">· {related.length}</span>
      </div>
      <div className="grid gap-1.5 sm:grid-cols-3">
        {related.slice(0, 3).map((item) => (
          <button
            key={item.id}
            type="button"
            onClick={() => void openNote(item.id)}
            className="group flex min-w-0 flex-col rounded-[var(--r-md)] border border-[var(--border-subtle)] bg-[var(--bg-editor)] px-2.5 py-2 text-left transition-colors hover:border-[var(--border-default)] hover:bg-[var(--bg-hover)]"
          >
            <div className="flex items-center gap-1">
              <span className="min-w-0 flex-1 truncate text-[12px] font-medium text-[var(--text-primary)]">
                {item.title || t('common.untitled_note')}
              </span>
              <ArrowUpRight
                size={11}
                className="shrink-0 text-[var(--text-quaternary)] opacity-0 transition-opacity group-hover:opacity-100"
              />
            </div>
            {item.excerpt && (
              <p className="mt-0.5 truncate text-[11px] text-[var(--text-tertiary)]">
                {item.excerpt}
              </p>
            )}
          </button>
        ))}
      </div>
    </section>
  )
}
