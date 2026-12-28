import { describe, expect, it } from 'vitest'
import { getMcpNoteContext, readMcpNote } from '../src/worker/mcp/retrieval'

// The hint tests only need loadMcpNote's row (read via first()); the link
// queries behind get_note_context can return empty pages.
function noteDb(content: string) {
  const row = {
    id: 'n1',
    user_id: 'u1',
    folder_id: null,
    title: 'Old note',
    content,
    excerpt: '',
    rev: 1,
    word_count: 3,
    char_count: content.length,
    is_pinned: 0,
    is_starred: 0,
    is_archived: 0,
    position: 0,
    content_hash: '',
    created_at: 0,
    updated_at: 0,
    deleted_at: null,
    tag_names: null,
  }
  const stmt = {
    bind() {
      return stmt
    },
    async first() {
      return row
    },
    async all() {
      return { results: [] }
    },
  }
  return { prepare: () => stmt } as unknown as D1Database
}

describe('deprecated hint in MCP reads (issue #31)', () => {
  const deprecatedHead = '## Wiki\n\n> status: distilled\n> status: deprecated\n> superseded_by: [[New note]]\n\n> TL;DR: 옛 요약'

  it('read_note flags a deprecated note and names its replacement', async () => {
    const result = await readMcpNote(noteDb(deprecatedHead), 'u1', 'https://x.test', { noteId: 'n1' })
    expect(result.deprecated).toBe(true)
    expect(result.superseded_by).toBe('New note')
  })

  it('read_note omits the hint entirely for live notes', async () => {
    const result = await readMcpNote(noteDb('> status: distilled\n\n본문'), 'u1', 'https://x.test', { noteId: 'n1' })
    expect('deprecated' in result).toBe(false)
    expect('superseded_by' in result).toBe(false)
  })

  it('get_note_context carries the same hint on the note object', async () => {
    const result = await getMcpNoteContext(noteDb(deprecatedHead), 'u1', 'https://x.test', 'n1')
    expect((result.note as Record<string, unknown>).deprecated).toBe(true)
    expect((result.note as Record<string, unknown>).superseded_by).toBe('New note')
  })

  it('never hints for notes that merely document the markers in a fence', async () => {
    const documented = '# 마커 규율\n\n```markdown\n> status: deprecated\n> superseded_by: [[A]]\n```\n\n본문'
    const result = await readMcpNote(noteDb(documented), 'u1', 'https://x.test', { noteId: 'n1' })
    expect('deprecated' in result).toBe(false)
  })
})
