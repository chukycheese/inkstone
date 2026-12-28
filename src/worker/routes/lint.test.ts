import { describe, expect, it } from 'vitest'
import {
  DISTILL_SOURCE_MARKER,
  pendingDistillLength,
  renderReportMarkdown,
  scanDeprecated,
  scanEdges,
  scanTrust,
  type LintReport,
} from './lint'

describe('pendingDistillLength (CKCZ-31)', () => {
  it('measures the body after the marker without reading content', () => {
    const markerLen = DISTILL_SOURCE_MARKER.length
    // Marker at the very start: everything after it counts.
    expect(pendingDistillLength(100, 1)).toBe(100 - markerLen)
    // instr() is 1-based: pos 11 skips 10 chars plus the marker.
    expect(pendingDistillLength(100, 11)).toBe(100 - 10 - markerLen)
  })

  it('falls back to the full length when the marker position is missing', () => {
    expect(pendingDistillLength(100, 0)).toBe(100)
    expect(pendingDistillLength(100, -5)).toBe(100)
  })

  it('clamps garbage to zero instead of going negative', () => {
    expect(pendingDistillLength(5, 100)).toBe(0)
    expect(pendingDistillLength(0, 1)).toBe(0)
    expect(pendingDistillLength(-3, 1)).toBe(0)
    expect(pendingDistillLength(Number.NaN, 1)).toBe(0)
  })
})

function reportWith(orphans: Array<{ note_id: string; title: string; updated_at: number }>): LintReport {
  return {
    generated_at: Date.UTC(2026, 10, 19),
    total_notes: 1,
    total_words: 10,
    uncategorized: 0,
    by_folder: [],
    pending_distill: [],
    broken_notes: [],
    orphan_notes: orphans,
    unresolved_links: 0,
    unresolved_top: [],
    trust: { human_reviewed: 0, machine_confirmed: 0, unverified: 0, reports_excluded: 0 },
    trust_stale: [],
    trust_stale_total: 0,
    deprecated: { total: 0, broken: [], self_loops: [], cycles: [], chains: [] },
    edges: { total: 0, broken: [] },
    ai_budget: { day: '2026-11-19', used: 0, cap: 30, remaining: 30 },
    search_budget: { day: '2026-11-19', used: 0, cap: 500, remaining: 500 },
    sync_polls: { day: '2026-11-19', count: 0 },
  }
}

describe('renderReportMarkdown orphan links (CKCZ-49)', () => {
  const orphan = (title: string) => ({ note_id: 'n1', title, updated_at: 0 })

  it('links a title that survives the wikilink parser', () => {
    const markdown = renderReportMarkdown(reportWith([orphan('The product loop')]))
    expect(markdown).toContain('- [[The product loop]]')
  })

  it('does not emit a broken link when the title contains a pipe', () => {
    const markdown = renderReportMarkdown(reportWith([orphan('The product loop | Confidence by Spotify')]))
    expect(markdown).not.toContain('[[')
    expect(markdown).toContain('- The product loop | Confidence by Spotify')
  })

  it('flattens a newline title onto one plain-text line', () => {
    const markdown = renderReportMarkdown(
      reportWith([orphan('Source: Data Makes Our Future\nhttps://share.google/rC6Qb9wfCUTYN8MK6')]),
    )
    expect(markdown).not.toContain('[[')
    expect(markdown).toContain('- Source: Data Makes Our Future https://share.google/rC6Qb9wfCUTYN8MK6')
  })

  it('labels an empty title instead of rendering [[ ]]', () => {
    const markdown = renderReportMarkdown(reportWith([orphan('')]))
    expect(markdown).not.toContain('[[')
    expect(markdown).toContain('- _(제목 없음)_')
  })
})

describe('renderReportMarkdown unresolved backlog (CKCZ-49)', () => {
  it('lists the most referenced missing targets without creating links', () => {
    const report = reportWith([])
    report.unresolved_links = 27
    report.unresolved_top = [{ title: 'semantic layer', count: 16 }, { title: '요가', count: 13 }]

    const markdown = renderReportMarkdown(report)

    expect(markdown).toContain('## 미해결 위키링크 — 27건')
    expect(markdown).toContain('- semantic layer ×16')
    expect(markdown).toContain('- 요가 ×13')
    expect(markdown).not.toContain('[[semantic layer]]')
  })
})

describe('renderReportMarkdown trust sections (issue #30)', () => {
  it('renders the trust grade summary with the lint-report exclusion', () => {
    const report = reportWith([])
    report.trust = { human_reviewed: 2, machine_confirmed: 3, unverified: 41, reports_excluded: 4 }

    const markdown = renderReportMarkdown(report)

    expect(markdown).toContain('## 신뢰 등급 (trust) — human-reviewed 2 / machine-confirmed 3 / unverified 41')
    expect(markdown).toContain('- 마커 없는 노트는 unverified로 집계하며, lint 보고서 4건은 제외합니다.')
  })

  it('lists stale verifications as a sample under the full count', () => {
    const report = reportWith([])
    report.trust_stale_total = 7
    report.trust_stale = [
      { note_id: 'n1', title: 'The product loop', verified_at: '2026-10-01', updated_at: Date.UTC(2026, 11, 9) },
      { note_id: 'n2', title: 'Odd | title', verified_at: '2026-09-30', updated_at: Date.UTC(2026, 11, 8) },
    ]

    const markdown = renderReportMarkdown(report)

    expect(markdown).toContain('## 오래된 검증 (verified_at < updated_at) — 7건')
    expect(markdown).toContain('- [[The product loop]] — verified_at 2026-10-01')
    expect(markdown).toContain('- Odd | title — verified_at 2026-09-30')
    expect(markdown).not.toContain('[[Odd | title]]')
  })
})

// Minimal D1 stand-in: scanTrust runs one head-slice SELECT and reads the rows.
function createTrustDb(rows: Array<{ id: string; title: string; updated_at: number; head: string }>) {
  const stmt = {
    bind() {
      return stmt
    },
    async all() {
      return { results: rows }
    },
  }
  return { prepare: () => stmt } as unknown as D1Database
}

describe('scanTrust (issue #30)', () => {
  const day = Date.UTC(2026, 11, 10)
  const rows = [
    {
      id: 'a',
      title: 'Reviewed note',
      updated_at: day,
      head: '## Wiki\n\n> status: distilled\n> trust: human-reviewed\n> verified_at: 2026-12-11',
    },
    {
      id: 'b',
      title: 'Stale machine note',
      updated_at: day,
      head: '## Wiki\n\n> status: distilled\n> trust: machine-confirmed\n> verified_at: 2026-11-01',
    },
    { id: 'c', title: 'Raw capture', updated_at: day, head: '# 제목\n\n본문만 있는 노트' },
    {
      id: 'd',
      title: 'LLM Wiki Lint Report — 2026-12-10',
      updated_at: day,
      head: '# LLM Wiki Lint Report\n\n> status: lint',
    },
    {
      id: 'e',
      title: 'Docs note',
      updated_at: day,
      head: '# 마커 문서\n\n```markdown\n> trust: human-reviewed\n> verified_at: 2020-01-01\n```\n\n본문',
    },
  ]

  it('counts grades, excludes lint reports, and lists stale verifications', async () => {
    const { summary, stale, staleTotal } = await scanTrust(createTrustDb(rows), 'u1')

    expect(summary).toEqual({ human_reviewed: 1, machine_confirmed: 1, unverified: 2, reports_excluded: 1 })
    expect(staleTotal).toBe(1)
    expect(stale).toEqual([
      { note_id: 'b', title: 'Stale machine note', verified_at: '2026-11-01', updated_at: day },
    ])
  })

  it('caps the stale sample at 15 while keeping the full count', async () => {
    const staleRows = Array.from({ length: 20 }, (_, i) => ({
      id: `s${i}`,
      title: `stale ${i}`,
      updated_at: day,
      head: '> trust: machine-confirmed\n> verified_at: 2026-01-01',
    }))
    const { summary, stale, staleTotal } = await scanTrust(createTrustDb(staleRows), 'u1')

    expect(summary.machine_confirmed).toBe(20)
    expect(staleTotal).toBe(20)
    expect(stale).toHaveLength(15)
  })
})

// Minimal D1 stand-in for the report scans: the title scan and the candidate
// scan (recognisable by its substr/instr prefilter) are answered from two
// canned row lists. Shared by the deprecated and edge scan tests.
function createScanDb(
  titles: Array<{ id: string; title: string }>,
  candidates: Array<{ id: string; title: string; head: string }>,
) {
  const db = {
    prepare(sql: string) {
      const rows = sql.includes('substr(content') ? candidates : titles
      const stmt = {
        bind() {
          return stmt
        },
        async all() {
          return { results: rows }
        },
      }
      return stmt
    },
  }
  return db as unknown as D1Database
}

const deprecatedHead = (target: string | null) =>
  target
    ? `## Wiki\n\n> status: distilled\n> status: deprecated\n> superseded_by: [[${target}]]`
    : '## Wiki\n\n> status: distilled\n> status: deprecated'

describe('scanDeprecated (issue #31)', () => {
  const titles = (names: string[]) => names.map((title, i) => ({ id: `n${i}`, title }))

  it('counts deprecated notes and leaves healthy replacements alone', async () => {
    const db = createScanDb(titles(['Old note', 'New note']), [
      { id: 'n0', title: 'Old note', head: deprecatedHead('New note') },
    ])
    const summary = await scanDeprecated(db, 'u1')
    expect(summary).toEqual({ total: 1, broken: [], self_loops: [], cycles: [], chains: [] })
  })

  it('flags broken targets whose title no note carries', async () => {
    const db = createScanDb(titles(['Old note']), [
      { id: 'n0', title: 'Old note', head: deprecatedHead('Missing note') },
    ])
    const summary = await scanDeprecated(db, 'u1')
    expect(summary.total).toBe(1)
    expect(summary.broken).toEqual([{ note_id: 'n0', title: 'Old note', target: 'Missing note' }])
  })

  it('matches targets case- and space-insensitively like wikilinks do', async () => {
    const db = createScanDb(titles(['Semantic Layer']), [
      { id: 'n0', title: 'Old note', head: deprecatedHead('semantic  layer') },
    ])
    const summary = await scanDeprecated(db, 'u1')
    expect(summary.broken).toEqual([])
    expect(summary.total).toBe(1)
  })

  it('flags a note that names itself as its own replacement', async () => {
    const db = createScanDb(titles(['Loop note']), [
      { id: 'n0', title: 'Loop note', head: deprecatedHead('loop NOTE') },
    ])
    const summary = await scanDeprecated(db, 'u1')
    expect(summary.self_loops).toEqual([{ note_id: 'n0', title: 'Loop note', target: 'loop NOTE' }])
    expect(summary.broken).toEqual([])
    expect(summary.cycles).toEqual([])
  })

  it('detects a two-note cycle once, from either end', async () => {
    const db = createScanDb(titles(['A', 'B']), [
      { id: 'n0', title: 'A', head: deprecatedHead('B') },
      { id: 'n1', title: 'B', head: deprecatedHead('A') },
    ])
    const summary = await scanDeprecated(db, 'u1')
    expect(summary.total).toBe(2)
    expect(summary.cycles).toEqual([{ nodes: ['A', 'B'] }])
    expect(summary.chains).toEqual([])
  })

  it('reports a multi-hop chain from its head with the current note last', async () => {
    const db = createScanDb(titles(['A', 'B', 'C']), [
      { id: 'n0', title: 'A', head: deprecatedHead('B') },
      { id: 'n1', title: 'B', head: deprecatedHead('C') },
      { id: 'n2', title: 'C', head: '> status: distilled' },
    ])
    const summary = await scanDeprecated(db, 'u1')
    expect(summary.total).toBe(2)
    expect(summary.chains).toEqual([{ note_id: 'n0', title: 'A', path: ['A', 'B', 'C'] }])
    expect(summary.cycles).toEqual([])
  })

  it('stops a chain at a deprecated note without a target and never flags single hops', async () => {
    const db = createScanDb(titles(['A', 'B', 'C']), [
      { id: 'n0', title: 'A', head: deprecatedHead('B') },
      { id: 'n1', title: 'B', head: deprecatedHead('C') },
      { id: 'n2', title: 'C', head: deprecatedHead(null) },
    ])
    const summary = await scanDeprecated(db, 'u1')
    expect(summary.chains).toEqual([{ note_id: 'n0', title: 'A', path: ['A', 'B', 'C'] }])
  })

  it('does not count fenced marker documentation as deprecated', async () => {
    const db = createScanDb(titles(['Docs']), [
      { id: 'n0', title: 'Docs', head: '# 마커 규율\n\n```markdown\n> status: deprecated\n> superseded_by: [[A]]\n```' },
    ])
    const summary = await scanDeprecated(db, 'u1')
    expect(summary.total).toBe(0)
    expect(summary.broken).toEqual([])
  })
})

const edgeHead = (markers: string[]) => `## Wiki\n\n${markers.join('\n')}`

describe('scanEdges (issue #32)', () => {
  it('counts declared edges and leaves healthy targets alone', async () => {
    const db = createScanDb([{ id: 'n0', title: 'Old note' }, { id: 'n1', title: 'New note' }], [
      { id: 'n0', title: 'Old note', head: edgeHead(['> edge: SUPERSEDES [[New note]]']) },
    ])
    expect(await scanEdges(db, 'u1')).toEqual({ total: 1, broken: [] })
  })

  it('adds the derived SUPERSEDES edge when a superseded_by rides along', async () => {
    const db = createScanDb([{ id: 'n0', title: 'Old note' }, { id: 'n1', title: 'New note' }], [
      { id: 'n0', title: 'Old note', head: edgeHead(['> edge: COMPLEMENTS [[New note]]', '> superseded_by: [[New note]]']) },
    ])
    expect(await scanEdges(db, 'u1')).toEqual({ total: 2, broken: [] })
  })

  it('lists broken targets as a sample with type and target', async () => {
    const db = createScanDb([{ id: 'n0', title: 'Old note' }], [
      {
        id: 'n0',
        title: 'Old note',
        head: edgeHead(['> edge: EXTENDS [[Missing note]]', '> edge: CONTRADICTS [[ Ghost ]]', '> superseded_by: [[Nowhere]]']),
      },
    ])
    const summary = await scanEdges(db, 'u1')
    expect(summary.total).toBe(3)
    expect(summary.broken).toEqual([
      { note_id: 'n0', title: 'Old note', type: 'EXTENDS', target: 'Missing note' },
      { note_id: 'n0', title: 'Old note', type: 'CONTRADICTS', target: 'Ghost' },
      { note_id: 'n0', title: 'Old note', type: 'SUPERSEDES', target: 'Nowhere' },
    ])
  })

  it('matches targets case- and space-insensitively like wikilinks do', async () => {
    const db = createScanDb([{ id: 'n1', title: 'Semantic Layer' }], [
      { id: 'n0', title: 'Old note', head: edgeHead(['> edge: CORROBORATES [[semantic  layer]]']) },
    ])
    const summary = await scanEdges(db, 'u1')
    expect(summary).toEqual({ total: 1, broken: [] })
  })

  it('does not count fenced marker documentation as edges', async () => {
    const db = createScanDb([{ id: 'n0', title: 'Docs' }], [
      { id: 'n0', title: 'Docs', head: '# 규율\n\n```markdown\n> edge: EXTENDS [[A]]\n```' },
    ])
    expect(await scanEdges(db, 'u1')).toEqual({ total: 0, broken: [] })
  })
})

describe('renderReportMarkdown broken edge section (issue #32)', () => {
  it('renders the broken edge targets with their relation type', () => {
    const report = reportWith([])
    report.edges = { total: 2, broken: [{ note_id: 'n1', title: 'The product loop', type: 'EXTENDS', target: 'Missing note' }] }
    const markdown = renderReportMarkdown(report)
    expect(markdown).toContain('## 깨진 엣지 대상 (edge) — 1건 (전체 엣지 2)')
    expect(markdown).toContain('- [[The product loop]] — EXTENDS → 대상 없음: Missing note')
  })

  it('omits the section entirely for a wiki without broken edges', () => {
    expect(renderReportMarkdown(reportWith([]))).not.toContain('깨진 엣지 대상')
  })
})

describe('renderReportMarkdown deprecated section (issue #31)', () => {
  it('renders the total even when nothing else is wrong', () => {
    const report = reportWith([])
    report.deprecated = { total: 2, broken: [], self_loops: [], cycles: [], chains: [] }
    const markdown = renderReportMarkdown(report)
    expect(markdown).toContain('## 폐기·대체 체인 (deprecated) — 2건')
  })

  it('lists broken targets, self loops, cycles and chains with hints', () => {
    const report = reportWith([])
    report.deprecated = {
      total: 4,
      broken: [{ note_id: 'n1', title: 'Old note', target: 'Missing note' }],
      self_loops: [{ note_id: 'n2', title: 'Loop note', target: 'Loop note' }],
      cycles: [{ nodes: ['A', 'B'] }],
      chains: [{ note_id: 'n3', title: 'Chain head', path: ['Chain head', 'Middle', 'Current note'] }],
    }
    const markdown = renderReportMarkdown(report)
    expect(markdown).toContain('### 깨진 대체 대상 (superseded_by) — 1건')
    expect(markdown).toContain('- [[Old note]] → 대상 없음: Missing note')
    expect(markdown).not.toContain('[[Missing note]]')
    expect(markdown).toContain('### 자기 자신 대체 — 1건')
    expect(markdown).toContain('- [[Loop note]] → 자기 자신')
    expect(markdown).toContain('### 순환 대체 체인 — 1건')
    expect(markdown).toContain('- [[A]] → [[B]] → [[A]]')
    expect(markdown).toContain('### 다단계 대체 체인 — 1건')
    expect(markdown).toContain('- [[Chain head]] → [[Middle]] → [[Current note]] (최종 현행: [[Current note]])')
  })

  it('keeps the section quiet when there are no deprecated notes', () => {
    const markdown = renderReportMarkdown(reportWith([]))
    expect(markdown).toContain('## 폐기·대체 체인 (deprecated) — 0건')
    expect(markdown).not.toContain('### 깨진 대체 대상')
  })
})
