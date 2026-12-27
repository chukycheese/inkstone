import { useEffect, useId, useState } from 'react'
import { ArrowUpRight, ChevronDown, Sparkles } from 'lucide-react'
import type { RelatedNote } from '@shared/types'
import { api } from '../../lib/api'
import { cn } from '../../lib/cn'
import { useBreakpoint } from '../../lib/hooks'
import { t } from '../../lib/i18n'
import { useNotes } from '../../store/notes'

interface RelatedState {
  noteId: string
  related: RelatedNote[]
  loaded: boolean
}

export function RelatedNotesPanel({ noteId }: { noteId: string }) {
  const isMobile = useBreakpoint() === 'mobile'
  const [expandedPref, setExpandedPref] = useState<{ noteId: string; value: boolean } | null>(null)
  const [state, setState] = useState<RelatedState>({ noteId: '', related: [], loaded: false })
  const listId = useId()
  const openNote = useNotes((s) => s.openNote)
  const rev = useNotes((s) => s.notes[noteId]?.rev ?? 0)

  const pref = expandedPref?.noteId === noteId ? expandedPref.value : null
  const expanded = pref ?? !isMobile
  const related = state.noteId === noteId ? state.related : []
  const loaded = state.noteId === noteId && state.loaded

  useEffect(() => {
    if (!expanded) return
    const controller = new AbortController()
    let cancelled = false
    api.notes
      .related(noteId, controller.signal)
      .then((res) => {
        if (!cancelled) setState({ noteId, related: res.related, loaded: true })
      })
      .catch(() => {
        if (!cancelled) setState({ noteId, related: [], loaded: true })
      })
    return () => {
      cancelled = true
      controller.abort()
    }
  }, [noteId, rev, expanded])

  if (loaded && related.length === 0) return null

  return (
    <section
      data-related-notes
      data-expanded={expanded}
      aria-label={t('workspace.related_notes')}
      className="shrink-0 border-t border-[var(--border-subtle)] bg-[var(--bg-base)]"
    >
      <button
        type="button"
        aria-expanded={expanded}
        aria-controls={expanded ? listId : undefined}
        onClick={() => setExpandedPref({ noteId, value: !expanded })}
        className="flex w-full items-center gap-1.5 px-3 py-1.5 text-left text-[10.5px] font-semibold tracking-[0.06em] text-[var(--text-quaternary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-secondary)] focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[var(--accent)]"
      >
        <Sparkles size={11} className="shrink-0" />
        <span>{t('workspace.related_notes')}</span>
        {loaded && <span className="tabular">· {related.length}</span>}
        <ChevronDown
          size={12}
          className={cn('ml-auto shrink-0 transition-transform', expanded && 'rotate-180')}
        />
      </button>
      {expanded && (
        <div id={listId} className="grid max-h-[32vh] gap-1.5 overflow-y-auto px-3 pb-2 sm:grid-cols-3">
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
      )}
    </section>
  )
}
