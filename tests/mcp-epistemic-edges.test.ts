import { beforeEach, describe, expect, it } from 'vitest'
import { SCHEMA_STATEMENTS } from '../src/worker/db/schema'
import { exploreMcpGraph } from '../src/worker/mcp/library'
import { getMcpNoteContext } from '../src/worker/mcp/retrieval'
import { SqliteD1 } from './helpers/sqlite-d1'

const USER = 'user-1'
const ORIGIN = 'https://x.test'

let db: SqliteD1

beforeEach(() => {
  db = new SqliteD1()
  for (const statement of SCHEMA_STATEMENTS) db.exec(statement)
})

function insertNote(id: string, title: string, content: string, updatedAt = 0): void {
  db.db.prepare(
    `INSERT INTO notes (id, user_id, title, title_key, content, excerpt, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, '', 0, ?)`,
  ).run(id, USER, title, title.toLowerCase(), content, updatedAt)
}

function insertLink(sourceNoteId: string, targetTitle: string, targetNoteId: string | null): void {
  db.db.prepare(
    `INSERT INTO links (user_id, source_note_id, target_key, target_title, target_note_id)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(USER, sourceNoteId, targetTitle.trim().toLowerCase(), targetTitle, targetNoteId)
}

// get_note_context only needs loadMcpNote's row plus the two link pages; a
// single stub statement serves both link queries (same minimal shape as the
// deprecated-hint tests).
function contextDb(content: string, outgoing: Array<Record<string, unknown>> = []) {
  const row = {
    id: 'n1',
    user_id: USER,
    folder_id: null,
    title: 'Root note',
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
      return { results: outgoing }
    },
  }
  return { prepare: () => stmt } as unknown as D1Database
}

describe('get_note_context epistemic edges (issue #32)', () => {
  const edgedHead = '## Wiki\n\n> edge: EXTENDS [[Beta note]]\n> edge: CONTRADICTS [[Gamma]]\n\n> TL;DR: 요약'

  it('exposes declared edges as epistemic_edges on the note object', async () => {
    const result = await getMcpNoteContext(contextDb(edgedHead), USER, ORIGIN, 'n1')
    expect((result.note as Record<string, unknown>).epistemic_edges).toEqual([
      { type: 'EXTENDS', target: 'Beta note' },
      { type: 'CONTRADICTS', target: 'Gamma' },
    ])
  })

  it('omits epistemic_edges entirely for notes without edges', async () => {
    const result = await getMcpNoteContext(contextDb('> status: distilled\n\n본문'), USER, ORIGIN, 'n1')
    expect('epistemic_edges' in (result.note as Record<string, unknown>)).toBe(false)
  })

  it('stamps the matching relation on outgoing links only', async () => {
    const result = await getMcpNoteContext(contextDb(edgedHead, [
      { referenced_title: 'beta  NOTE', id: 'n2', title: 'Beta Note', excerpt: '', updated_at: 5 },
      { referenced_title: 'Gamma', id: 'n3', title: 'Gamma', excerpt: '', updated_at: 4 },
      { referenced_title: 'Delta', id: 'n4', title: 'Delta', excerpt: '', updated_at: 3 },
    ]), USER, ORIGIN, 'n1')
    const outgoing = result.outgoing as Array<Record<string, unknown>>
    expect(outgoing[0]).toMatchObject({ title: 'Beta Note', relation: 'EXTENDS' })
    expect(outgoing[1]).toMatchObject({ title: 'Gamma', relation: 'CONTRADICTS' })
    expect('relation' in outgoing[2]!).toBe(false)
  })

  it('ignores edge examples documented inside fences', async () => {
    const documented = '# 규율\n\n```markdown\n> edge: EXTENDS [[A]]\n```\n\n본문'
    const result = await getMcpNoteContext(contextDb(documented), USER, ORIGIN, 'n1')
    expect('epistemic_edges' in (result.note as Record<string, unknown>)).toBe(false)
  })
})

describe('explore_note_graph relations (issue #32)', () => {
  // The links query has no ORDER BY, so edge order follows the query plan;
  // assertions sort by source+target to stay order-independent.
  const sorted = (edges: Array<Record<string, unknown>>) =>
    [...edges].sort((a, b) => `${a.source}${a.target}`.localeCompare(`${b.source}${b.target}`))

  it('annotates edges whose source note declared a relation toward the target', async () => {
    insertNote('a1', 'Alpha', '## Wiki\n\n> edge: EXTENDS [[Beta]]\n> edge: CORROBORATES [[Gamma]]\n\n본문')
    insertNote('b1', 'Beta', '링크 없음')
    insertNote('c1', 'Gamma', '링크 없음')
    insertLink('a1', 'Beta', 'b1')
    insertLink('a1', 'Gamma', 'c1')

    const result = await exploreMcpGraph(db as unknown as D1Database, USER, ORIGIN, 'a1')
    expect(sorted(result.edges as Array<Record<string, unknown>>)).toEqual([
      { source: 'a1', target: 'b1', relation: 'EXTENDS' },
      { source: 'a1', target: 'c1', relation: 'CORROBORATES' },
    ])
  })

  it('leaves links without a matching declaration unchanged', async () => {
    insertNote('a1', 'Alpha', '## Wiki\n\n> edge: EXTENDS [[Beta]]\n\n본문')
    insertNote('b1', 'Beta', '링크 없음')
    insertNote('c1', 'Gamma', '링크 없음')
    insertLink('a1', 'Beta', 'b1')
    insertLink('a1', 'Gamma', 'c1')

    const result = await exploreMcpGraph(db as unknown as D1Database, USER, ORIGIN, 'a1')
    expect(sorted(result.edges as Array<Record<string, unknown>>)).toEqual([
      { source: 'a1', target: 'b1', relation: 'EXTENDS' },
      { source: 'a1', target: 'c1' },
    ])
  })

  it('matches targets case- and whitespace-insensitively', async () => {
    insertNote('a1', 'Alpha', '> edge: EXTENDS [[beta note]]')
    insertNote('b1', 'Beta Note', '링크 없음')
    insertLink('a1', 'Beta Note', 'b1')

    const result = await exploreMcpGraph(db as unknown as D1Database, USER, ORIGIN, 'a1')
    expect(result.edges).toEqual([{ source: 'a1', target: 'b1', relation: 'EXTENDS' }])
  })

  it('does not copy the relation onto links in the other direction', async () => {
    insertNote('a1', 'Alpha', '> edge: EXTENDS [[Beta]]')
    insertNote('b1', 'Beta', '[[Alpha]]')
    insertLink('a1', 'Beta', 'b1')
    insertLink('b1', 'Alpha', 'a1')

    const result = await exploreMcpGraph(db as unknown as D1Database, USER, ORIGIN, 'a1')
    expect(sorted(result.edges as Array<Record<string, unknown>>)).toEqual([
      { source: 'a1', target: 'b1', relation: 'EXTENDS' },
      { source: 'b1', target: 'a1' },
    ])
  })

  it('ignores edge examples documented inside fences', async () => {
    insertNote('a1', 'Alpha', '# 규율\n\n```markdown\n> edge: EXTENDS [[Beta]]\n```\n\n본문')
    insertNote('b1', 'Beta', '링크 없음')
    insertLink('a1', 'Beta', 'b1')

    const result = await exploreMcpGraph(db as unknown as D1Database, USER, ORIGIN, 'a1')
    expect(result.edges).toEqual([{ source: 'a1', target: 'b1' }])
  })
})
