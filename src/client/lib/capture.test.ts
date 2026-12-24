import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('./api', () => ({
  CLIENT_ID: 'test-client',
  ApiError: class ApiError extends Error {
    constructor(
      readonly status: number,
      readonly code: string,
      message: string,
    ) {
      super(message)
      this.name = 'ApiError'
    }
  },
  api: { capture: { url: vi.fn() } },
}))
vi.mock('./db', () => ({
  localDb: {},
  publishBroadcast: vi.fn(),
}))

import { api } from './api'
import { publishBroadcast } from './db'
import { initI18n } from './i18n'
import { useUi } from '../store/ui'
import { captureFromClipboard, captureText, extractUrl } from './capture'

const captureUrl = vi.mocked(api.capture.url)

function stubClipboard(readText: () => Promise<string>): void {
  Object.defineProperty(navigator, 'clipboard', { value: { readText }, configurable: true })
}

function lastToast() {
  const toasts = useUi.getState().toasts
  return toasts[toasts.length - 1]
}

beforeEach(async () => {
  vi.clearAllMocks()
  await initI18n()
})

afterEach(() => {
  Reflect.deleteProperty(navigator, 'clipboard')
  useUi.setState({ toasts: [] })
})

describe('extractUrl', () => {
  it('returns a bare URL unchanged', () => {
    expect(extractUrl('https://example.com/p/abc?x=1')).toBe('https://example.com/p/abc?x=1')
  })

  it('pulls the first URL out of prose and trims trailing punctuation', () => {
    expect(extractUrl('Check this out: https://example.com/a, please.')).toBe('https://example.com/a')
  })

  it('keeps balanced parentheses in wiki-style URLs', () => {
    expect(extractUrl('(see https://en.wikipedia.org/wiki/Foo_(bar))')).toBe(
      'https://en.wikipedia.org/wiki/Foo_(bar)',
    )
  })

  it('returns null when the clipboard has no link', () => {
    expect(extractUrl('just some thoughts')).toBeNull()
    expect(extractUrl('')).toBeNull()
    expect(extractUrl(null)).toBeNull()
  })
})

describe('captureFromClipboard', () => {
  it('asks for manual paste when the clipboard is unreadable', async () => {
    stubClipboard(() => Promise.reject(new Error('denied')))
    const outcome = await captureFromClipboard()
    expect(outcome).toMatchObject({ status: 'needs-manual', reason: 'unavailable' })
    expect(captureUrl).not.toHaveBeenCalled()
    expect(useUi.getState().toasts).toHaveLength(0)
  })

  it('asks for manual paste when the clipboard is empty', async () => {
    stubClipboard(() => Promise.resolve('  \n '))
    const outcome = await captureFromClipboard()
    expect(outcome).toMatchObject({ status: 'needs-manual', reason: 'empty' })
    expect(captureUrl).not.toHaveBeenCalled()
    expect(useUi.getState().toasts).toHaveLength(0)
  })

  it('reports no-url without opening a dialog or toast when there is no link', async () => {
    stubClipboard(() => Promise.resolve('plain text only'))
    const outcome = await captureFromClipboard()
    expect(outcome.status).toBe('no-url')
    expect(captureUrl).not.toHaveBeenCalled()
    expect(useUi.getState().toasts).toHaveLength(0)
  })

  it('one-tap captures the URL, broadcasts a local write, and reports success quietly', async () => {
    stubClipboard(() => Promise.resolve('https://example.com/post/1'))
    captureUrl.mockResolvedValue({
      ok: true,
      note: { id: 'note-1', title: 'Example', url: 'https://app.example.com/n/note-1', rev: 1, folder_id: null },
    })
    const outcome = await captureFromClipboard()
    expect(captureUrl).toHaveBeenCalledWith({ url: 'https://example.com/post/1' })
    expect(publishBroadcast).toHaveBeenCalledWith({ type: 'local-write', clientId: 'test-client' })
    expect(outcome.status).toBe('captured')
    expect(outcome.noteId).toBe('note-1')
    expect(outcome.noteTitle).toBe('Example')
    expect(useUi.getState().toasts).toHaveLength(0)
  })

  it('reports failures as a danger toast', async () => {
    stubClipboard(() => Promise.resolve('https://example.com/x'))
    captureUrl.mockRejectedValue(new Error('MCP writes are disabled'))
    const outcome = await captureFromClipboard()
    expect(outcome.status).toBe('failed')
    expect(lastToast()?.tone).toBe('danger')
  })
})

describe('captureText', () => {
  it('captures the first URL from manually pasted text', async () => {
    captureUrl.mockResolvedValue({
      ok: true,
      note: { id: 'note-2', title: 'Manual', url: 'https://app.example.com/n/note-2', rev: 1, folder_id: null },
    })
    const outcome = await captureText('Look: https://example.com/manual, thanks')
    expect(captureUrl).toHaveBeenCalledWith({ url: 'https://example.com/manual' })
    expect(outcome).toMatchObject({ status: 'captured', noteId: 'note-2', noteTitle: 'Manual' })
    expect(useUi.getState().toasts).toHaveLength(0)
  })

  it('returns no-url for pasted text without a link and skips the API', async () => {
    const outcome = await captureText('not a link')
    expect(outcome.status).toBe('no-url')
    expect(captureUrl).not.toHaveBeenCalled()
    expect(useUi.getState().toasts).toHaveLength(0)
  })
})
