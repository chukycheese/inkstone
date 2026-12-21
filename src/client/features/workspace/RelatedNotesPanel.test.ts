import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { NoteSummary } from '@shared/types'
import { api } from '../../lib/api'
import { initI18n } from '../../lib/i18n'
import { useNotes } from '../../store/notes'
import { RelatedNotesPanel } from './RelatedNotesPanel'

const activeNote: NoteSummary = {
  id: 'note-active',
  title: 'Active Note',
  excerpt: '',
  folderId: null,
  tags: [],
  isPinned: false,
  isStarred: false,
  isArchived: false,
  wordCount: 3,
  charCount: 15,
  rev: 1,
  position: 0,
  createdAt: 1,
  updatedAt: 1,
  deletedAt: null,
}

const otherNote: NoteSummary = {
  ...activeNote,
  id: 'note-other',
  title: 'Other Note',
}

const originalNotes = useNotes.getState()
let root: Root
let container: HTMLDivElement

beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  await initI18n()
  useNotes.setState({
    ...originalNotes,
    cursor: 10,
    notes: {
      [activeNote.id]: activeNote,
      [otherNote.id]: otherNote,
    },
  })
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})

afterEach(async () => {
  await act(() => root.unmount())
  container.remove()
  useNotes.setState(originalNotes, true)
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('RelatedNotesPanel', () => {
  it('does not re-fetch related notes when unrelated sync cursor updates occur, and refreshes when active note rev or id changes', async () => {
    const relatedSpy = vi.spyOn(api.notes, 'related').mockImplementation(async (id) => ({
      mode: 'fallback',
      related: [
        {
          id: `rel-for-${id}`,
          title: `Related to ${id}`,
          excerpt: 'Snippet',
          updatedAt: 100,
          score: 0.8,
        },
      ],
    }))

    await act(async () => {
      root.render(createElement(RelatedNotesPanel, { noteId: activeNote.id }))
    })
    expect(relatedSpy).toHaveBeenCalledTimes(1)
    expect(relatedSpy).toHaveBeenLastCalledWith(activeNote.id, expect.any(AbortSignal))
    expect(container.querySelector('[data-related-notes]')?.textContent).toContain('Related to note-active')

    await act(async () => {
      useNotes.setState((state) => ({
        cursor: state.cursor + 1,
        notes: {
          ...state.notes,
          [otherNote.id]: { ...otherNote, rev: 2, updatedAt: 50 },
        },
      }))
    })
    await act(async () => {
      useNotes.setState((state) => ({ cursor: state.cursor + 5 }))
    })
    expect(relatedSpy).toHaveBeenCalledTimes(1)

    await act(async () => {
      useNotes.setState((state) => ({
        cursor: state.cursor + 1,
        notes: {
          ...state.notes,
          [activeNote.id]: { ...activeNote, rev: 2 },
        },
      }))
    })
    expect(relatedSpy).toHaveBeenCalledTimes(2)

    await act(async () => {
      root.render(createElement(RelatedNotesPanel, { noteId: otherNote.id }))
    })
    expect(relatedSpy).toHaveBeenCalledTimes(3)
    expect(relatedSpy).toHaveBeenLastCalledWith(otherNote.id, expect.any(AbortSignal))
    expect(container.querySelector('[data-related-notes]')?.textContent).toContain('Related to note-other')
  })
})
