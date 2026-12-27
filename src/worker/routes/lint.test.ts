import { describe, expect, it } from 'vitest'
import {
  DISTILL_SOURCE_MARKER,
  pendingDistillLength,
  renderReportMarkdown,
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
