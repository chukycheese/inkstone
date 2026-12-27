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
let mobile = false

beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: !mobile && query.startsWith('(min-width:'),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }))
  mobile = false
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

  it('starts collapsed on mobile without requesting related notes, and fetches when expanded', async () => {
    mobile = true
    const relatedSpy = vi.spyOn(api.notes, 'related').mockResolvedValue({
      mode: 'fallback',
      related: [
        { id: 'rel-1', title: 'Related to note-active', excerpt: 'Snippet', updatedAt: 100, score: 0.8 },
        { id: 'rel-2', title: 'Second related note', excerpt: 'More', updatedAt: 90, score: 0.7 },
      ],
    })

    await act(async () => {
      root.render(createElement(RelatedNotesPanel, { noteId: activeNote.id }))
    })

    expect(relatedSpy).not.toHaveBeenCalled()
    const panel = container.querySelector('[data-related-notes]')!
    expect(panel.getAttribute('data-expanded')).toBe('false')
    const toggleButton = panel.querySelector<HTMLButtonElement>('button[aria-expanded]')!
    expect(toggleButton).toBeTruthy()
    expect(toggleButton.getAttribute('aria-expanded')).toBe('false')
    expect(toggleButton.textContent).toContain('Related notes')
    expect(toggleButton.textContent).not.toContain('·')
    expect(toggleButton.getAttribute('aria-controls')).toBeNull()
    expect(panel.textContent).not.toContain('Related to note-active')

    await act(async () => {
      toggleButton.click()
    })
    expect(relatedSpy).toHaveBeenCalledTimes(1)
    expect(relatedSpy).toHaveBeenLastCalledWith(activeNote.id, expect.any(AbortSignal))
    expect(toggleButton.getAttribute('aria-expanded')).toBe('true')
    expect(panel.getAttribute('data-expanded')).toBe('true')
    expect(toggleButton.textContent).toContain('· 2')
    const listId = toggleButton.getAttribute('aria-controls')!
    expect(listId).toBeTruthy()
    expect(container.querySelector(`[id="${listId}"]`)?.textContent).toContain('Related to note-active')
    expect(container.querySelector(`[id="${listId}"]`)?.textContent).toContain('Second related note')

    await act(async () => {
      toggleButton.click()
    })
    expect(toggleButton.getAttribute('aria-expanded')).toBe('false')
    expect(toggleButton.getAttribute('aria-controls')).toBeNull()
    expect(container.querySelector(`[id="${listId}"]`)).toBeNull()

    await act(async () => {
      toggleButton.click()
    })
    expect(relatedSpy).toHaveBeenCalledTimes(2)
    expect(container.querySelector(`[id="${listId}"]`)?.textContent).toContain('Related to note-active')
  })

  it('does not re-fetch while collapsed when the note rev changes, and refreshes when expanded again', async () => {
    const relatedSpy = vi.spyOn(api.notes, 'related').mockResolvedValue({
      mode: 'fallback',
      related: [{ id: 'rel-1', title: 'Related to note-active', excerpt: 'Snippet', updatedAt: 100, score: 0.8 }],
    })

    await act(async () => {
      root.render(createElement(RelatedNotesPanel, { noteId: activeNote.id }))
    })
    expect(relatedSpy).toHaveBeenCalledTimes(1)
    const toggleButton = container.querySelector<HTMLButtonElement>('button[aria-expanded]')!

    await act(async () => {
      toggleButton.click()
    })
    expect(container.querySelector('[data-related-notes]')?.getAttribute('data-expanded')).toBe('false')

    await act(async () => {
      useNotes.setState((state) => ({
        cursor: state.cursor + 1,
        notes: {
          ...state.notes,
          [activeNote.id]: { ...activeNote, rev: 2 },
        },
      }))
    })
    expect(relatedSpy).toHaveBeenCalledTimes(1)

    await act(async () => {
      toggleButton.click()
    })
    expect(relatedSpy).toHaveBeenCalledTimes(2)
    expect(relatedSpy).toHaveBeenLastCalledWith(activeNote.id, expect.any(AbortSignal))
    expect(container.querySelector('[data-related-notes]')?.textContent).toContain('Related to note-active')
  })

  it('shows the toggle header without a count until the first expanded request resolves', async () => {
    mobile = true
    let resolveRelated!: (value: {
      mode: 'fallback'
      related: Array<{ id: string; title: string; excerpt: string; updatedAt: number; score: number }>
    }) => void
    const pending = new Promise<{ mode: 'fallback'; related: Array<{ id: string; title: string; excerpt: string; updatedAt: number; score: number }> }>((resolve) => {
      resolveRelated = resolve
    })
    vi.spyOn(api.notes, 'related').mockReturnValue(pending)

    await act(async () => {
      root.render(createElement(RelatedNotesPanel, { noteId: activeNote.id }))
    })
    const panel = container.querySelector('[data-related-notes]')!
    const toggleButton = panel.querySelector<HTMLButtonElement>('button[aria-expanded]')!
    expect(toggleButton.textContent).toContain('Related notes')
    expect(toggleButton.textContent).not.toContain('·')

    await act(async () => {
      toggleButton.click()
    })
    expect(panel.getAttribute('data-expanded')).toBe('true')
    expect(toggleButton.textContent).not.toContain('·')
    const listId = toggleButton.getAttribute('aria-controls')!
    expect(container.querySelector(`[id="${listId}"]`)?.textContent).not.toContain('Related to note-active')

    await act(async () => {
      resolveRelated({
        mode: 'fallback',
        related: [{ id: 'rel-1', title: 'Related to note-active', excerpt: 'Snippet', updatedAt: 100, score: 0.8 }],
      })
      await pending
    })
    expect(toggleButton.textContent).toContain('· 1')
    expect(container.querySelector(`[id="${listId}"]`)?.textContent).toContain('Related to note-active')
  })

  it('hides the panel once an expanded request returns no related notes', async () => {
    mobile = true
    vi.spyOn(api.notes, 'related').mockResolvedValue({ mode: 'fallback', related: [] })

    await act(async () => {
      root.render(createElement(RelatedNotesPanel, { noteId: activeNote.id }))
    })
    const toggleButton = container.querySelector<HTMLButtonElement>('button[aria-expanded]')!
    expect(toggleButton).toBeTruthy()

    await act(async () => {
      toggleButton.click()
    })
    expect(container.querySelector('[data-related-notes]')).toBeNull()
  })

  it('starts expanded on desktop, collapses on toggle, and resets to the viewport default when the note changes', async () => {
    const relatedSpy = vi.spyOn(api.notes, 'related').mockResolvedValue({
      mode: 'fallback',
      related: [{ id: 'rel-1', title: 'Related to note-active', excerpt: 'Snippet', updatedAt: 100, score: 0.8 }],
    })

    await act(async () => {
      root.render(createElement(RelatedNotesPanel, { noteId: activeNote.id }))
    })
    const toggleButton = container.querySelector<HTMLButtonElement>('button[aria-expanded]')!
    expect(toggleButton.getAttribute('aria-expanded')).toBe('true')
    expect(container.querySelector('[data-related-notes]')?.textContent).toContain('Related to note-active')

    await act(async () => {
      toggleButton.click()
    })
    expect(toggleButton.getAttribute('aria-expanded')).toBe('false')

    await act(async () => {
      root.render(createElement(RelatedNotesPanel, { noteId: otherNote.id }))
    })
    expect(relatedSpy).toHaveBeenCalledTimes(2)
    expect(container.querySelector('[data-related-notes]')?.getAttribute('data-expanded')).toBe('true')
  })

  it('renders nothing when there are no related notes', async () => {
    vi.spyOn(api.notes, 'related').mockResolvedValue({ mode: 'fallback', related: [] })

    await act(async () => {
      root.render(createElement(RelatedNotesPanel, { noteId: activeNote.id }))
    })
    expect(container.querySelector('[data-related-notes]')).toBeNull()
  })
})
