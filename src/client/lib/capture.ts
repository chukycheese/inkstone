/** CKCZ-83: one-tap clipboard capture for the web app (session auth, no API key setup). */
import { api, CLIENT_ID } from './api'
import { publishBroadcast } from './db'
import { t } from './i18n'
import { useUi } from '../store/ui'

const URL_PATTERN = /https?:\/\/[^\s<>"'`]+/i

export type ClipboardCaptureStatus = 'captured' | 'needs-manual' | 'no-url' | 'failed'

export interface ClipboardCaptureOutcome {
  status: ClipboardCaptureStatus
  reason?: 'unavailable' | 'empty'
  noteId?: string
  noteTitle?: string
}

/**
 * Extracts the first http(s) URL from arbitrary clipboard text, trimming the
 * trailing punctuation prose picks up. A closing parenthesis is only dropped
 * when unbalanced, so wiki URLs like /wiki/Foo_(bar) survive.
 */
export function extractUrl(text: string | null | undefined): string | null {
  if (!text) return null
  const match = URL_PATTERN.exec(text)
  if (!match?.[0]) return null
  let url = match[0]
  let end = url.length
  while (end > 0 && '.,;:!?'.includes(url[end - 1]!)) end--
  if (url[end - 1] === ')') {
    const opens = (url.slice(0, end).match(/\(/g) ?? []).length
    const closes = (url.slice(0, end).match(/\)/g) ?? []).length
    if (closes > opens) end--
  }
  url = url.slice(0, end)
  return url.length > 'https://'.length ? url : null
}

async function captureUrl(url: string): Promise<ClipboardCaptureOutcome> {
  try {
    const result = await api.capture.url({ url })
    publishBroadcast({ type: 'local-write', clientId: CLIENT_ID })
    const note = result.note
    return { status: 'captured', noteId: note.id, noteTitle: note.title }
  } catch (error) {
    useUi.getState().toast({
      title: t('capture.capture_failed'),
      description: error instanceof Error && error.message ? error.message : undefined,
      tone: 'danger',
    })
    return { status: 'failed' }
  }
}

/**
 * One-tap capture: reads the clipboard, captures the first URL through the
 * same server pipeline the iOS shortcut uses (jina enrichment, MCP write
 * gate). When the browser cannot read the clipboard or it is empty, callers
 * open the manual paste dialog instead. Only a real capture failure falls
 * back to the shared error toast. Never throws - UI callers only need to
 * clear their busy state.
 */
export async function captureFromClipboard(): Promise<ClipboardCaptureOutcome> {
  let text: string | null
  try {
    text = await navigator.clipboard.readText()
  } catch {
    return { status: 'needs-manual', reason: 'unavailable' }
  }
  if (!text || !text.trim()) return { status: 'needs-manual', reason: 'empty' }
  const url = extractUrl(text)
  if (!url) return { status: 'no-url' }
  return captureUrl(url)
}

/** Manual fallback: captures the first URL from text the user pasted themselves. */
export async function captureText(text: string): Promise<ClipboardCaptureOutcome> {
  const url = extractUrl(text)
  if (!url) return { status: 'no-url' }
  return captureUrl(url)
}
