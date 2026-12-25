import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mergeSettings, mergeSettingsPatch } from '@shared/constants'
import type { NoteSummary } from '@shared/types'
import { initI18n, t } from '../../lib/i18n'
import { api } from '../../lib/api'
import { useNotes } from '../../store/notes'
import { useSession } from '../../store/session'
import { useUi } from '../../store/ui'
import { Workspace } from './Workspace'

vi.mock('../../editor/CodeEditor', () => ({
  DeferredCodeEditor: ({ live, value }: { live: boolean; value: string }) =>
    createElement('div', { 'data-editor-live': String(live) }, value),
}))
vi.mock('../preview/Preview', () => ({
  Preview: ({ editable = true }: { editable?: boolean }) =>
    createElement('div', { 'data-test-preview': true, 'data-preview-editable': String(editable) }),
}))

let root: Root
let container: HTMLDivElement
let mobile = false
let restoreSession: () => void
const note: NoteSummary = {
  id: 'render-toggle-note', title: 'Example', excerpt: '', folderId: null, tags: [],
  isPinned: false, isStarred: false, isArchived: false, wordCount: 2, charCount: 12,
  rev: 1, position: 0, createdAt: 1, updatedAt: 1, deletedAt: null,
}

beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: !mobile && query.startsWith('(min-width:'),
    addEventListener: vi.fn(), removeEventListener: vi.fn(),
  }))
  await initI18n()
  vi.spyOn(api.notes, 'related').mockResolvedValue({ related: [], mode: 'fallback' })
  mobile = false
  const previous = useSession.getState()
  restoreSession = () => useSession.setState(previous)
  useSession.setState({
    settings: mergeSettings({}),
    updateSettings: async (patch) => {
      useSession.setState({ settings: mergeSettingsPatch(useSession.getState().settings, patch) })
    },
  })
  useNotes.setState({ notes: { [note.id]: note }, contents: { [note.id]: '# Source\n\n**Markdown**' }, folders: [], tags: [] })
  useUi.setState({ activeNoteId: note.id, mobilePane: 'editor', outlineOpen: false, backlinksOpen: false })
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})

afterEach(async () => {
  await act(() => root.unmount())
  container.remove()
  restoreSession()
  vi.unstubAllGlobals()
})

function toggle() {
  const button = container.querySelector<HTMLButtonElement>('[role="switch"]')!
  expect(button.getAttribute('aria-label')).toBe(t('workspace.live_preview'))
  return button
}

describe('workspace live rendering toggle', () => {
  it.each([false, true])('switches inline rendering and remembers the choice after remounting (mobile: %s)', async (isMobile) => {
    mobile = isMobile
    await act(() => root.render(createElement(Workspace)))
    expect(toggle().getAttribute('aria-checked')).toBe('true')
    expect(container.querySelector('[data-editor-live="true"]')).not.toBeNull()
    await act(() => toggle().click())
    expect(toggle().getAttribute('aria-checked')).toBe('false')
    expect(container.querySelector('[data-editor-live="false"]')?.textContent).toContain('**Markdown**')
    expect(container.querySelector('[data-test-preview]')).toBeNull()
    await act(() => root.render(null))
    await act(() => root.render(createElement(Workspace)))
    expect(toggle().getAttribute('aria-checked')).toBe('false')
    await act(() => toggle().click())
    expect(container.querySelector('[data-editor-live="true"]')).not.toBeNull()
  })

  it.each([false, true])('keeps split preview and resizer without a rendering toggle (live preview setting: %s)', async (livePreview) => {
    useSession.setState({ settings: mergeSettings({ editor: { livePreview }, preview: { layout: 'split' } }) })
    await act(() => root.render(createElement(Workspace)))
    expect(container.querySelector('[role="switch"]')).toBeNull()
    expect(container.querySelector('[data-test-preview]')).not.toBeNull()
    expect(container.querySelector('[role="separator"]')).not.toBeNull()
    expect(container.querySelector('[data-editor-live="false"]')).not.toBeNull()
    expect(container.querySelector<HTMLElement>('[data-editor-live]')?.parentElement?.style.width).not.toBe('100%')
  })

  it('preserves the editing opt-out when switching to split and back', async () => {
    await act(() => root.render(createElement(Workspace)))
    await act(() => toggle().click())
    await act(() => useSession.getState().updateSettings({ preview: { layout: 'split' } }))
    expect(container.querySelector('[role="switch"]')).toBeNull()
    expect(container.querySelector('[data-test-preview]')).not.toBeNull()
    await act(() => useSession.getState().updateSettings({ preview: { layout: 'live' } }))
    expect(toggle().getAttribute('aria-checked')).toBe('false')
    expect(container.querySelector('[data-editor-live="false"]')).not.toBeNull()
    expect(container.querySelector('[data-test-preview]')).toBeNull()
  })

  it.each([false, true])('allows explicit reading with rendering disabled (mobile: %s)', async (isMobile) => {
    mobile = isMobile
    useSession.setState({ settings: mergeSettings({ editor: { livePreview: false }, preview: { layout: 'preview' } }) })
    useUi.setState({ mobilePane: 'preview' })
    await act(() => root.render(createElement(Workspace)))
    expect(container.querySelector('[role="switch"]')).toBeNull()
    expect(container.querySelector('[data-test-preview]')).not.toBeNull()
  })

  it('keeps inline block editing, title editing, and full-source editor switching accessible on mobile without bottom edit/view tabs', async () => {
    mobile = true
    const editTitle = vi.fn((id: string, title: string) => {
      useNotes.setState((state) => ({
        notes: { ...state.notes, [id]: { ...state.notes[id]!, title } },
      }))
    })
    useNotes.setState({ editTitle })
    useUi.setState({ activeNoteId: note.id, mobilePane: 'preview' })

    await act(() => root.render(createElement(Workspace)))

    const previewEl = container.querySelector('[data-test-preview]')
    expect(previewEl).not.toBeNull()
    expect(previewEl?.getAttribute('data-preview-editable')).toBe('true')

    const titleInput = container.querySelector<HTMLInputElement>(`input[aria-label="${t('workspace.note_title')}"]`)!
    expect(titleInput).toBeTruthy()
    expect(titleInput.readOnly).toBe(false)

    await act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(titleInput, 'Renamed on mobile')
      titleInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(editTitle).toHaveBeenCalledWith(note.id, 'Renamed on mobile')

    const editModeButton = container.querySelector<HTMLButtonElement>(`button[aria-label="${t('workspace.editing_mode')}"]`)!
    expect(editModeButton).toBeTruthy()
    await act(() => editModeButton.click())

    expect(useUi.getState().mobilePane).toBe('editor')
    expect(container.querySelector('[data-editor-live="true"]')).not.toBeNull()
    await act(() => toggle().click())
    expect(container.querySelector('[data-editor-live="false"]')?.textContent).toContain('**Markdown**')

    const readModeButton = container.querySelector<HTMLButtonElement>(`button[aria-label="${t('workspace.reading_mode')}"]`)!
    expect(readModeButton).toBeTruthy()
    await act(() => readModeButton.click())
    expect(useUi.getState().mobilePane).toBe('preview')
    expect(container.querySelector('[data-test-preview]')).not.toBeNull()

    const moreButton = container.querySelector<HTMLButtonElement>(`button[aria-label="${t('common.more_actions')}"]`)!
    await act(() => moreButton.click())
    const menuEditItem = [...document.querySelectorAll<HTMLElement>('[role="menuitem"], [role="menuitemcheckbox"]')].find(
      (item) => item.textContent?.includes(t('workspace.editing_mode')),
    )!
    expect(menuEditItem).toBeTruthy()
    await act(() => menuEditItem.click())
    expect(useUi.getState().mobilePane).toBe('editor')
    expect(container.querySelector('[data-editor-live="false"]')).not.toBeNull()
  })

  it.each([false, true])('starts the related notes panel collapsed only on mobile (mobile: %s)', async (isMobile) => {
    mobile = isMobile
    vi.spyOn(api.notes, 'related').mockResolvedValue({
      mode: 'fallback',
      related: [{ id: 'related-1', title: 'Related note title', excerpt: 'Snippet', updatedAt: 10, score: 0.9 }],
    })

    await act(() => root.render(createElement(Workspace)))

    const panel = container.querySelector('[data-related-notes]')!
    expect(panel).not.toBeNull()
    expect(panel.getAttribute('data-expanded')).toBe(String(!isMobile))
    const toggleButton = panel.querySelector<HTMLButtonElement>('button[aria-expanded]')!
    expect(toggleButton.getAttribute('aria-expanded')).toBe(String(!isMobile))
    if (isMobile) {
      expect(panel.textContent).not.toContain('Related note title')
      await act(() => toggleButton.click())
      expect(panel.getAttribute('data-expanded')).toBe('true')
      expect(panel.textContent).toContain('Related note title')
    }
  })
})
