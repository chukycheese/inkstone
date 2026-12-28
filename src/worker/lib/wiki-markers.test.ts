import { describe, expect, it } from 'vitest'
import { DEFAULT_TRUST_MARKER, isStaleVerification, parseWikiMarkers, supersededTarget } from './wiki-markers'

const NO_DEPRECATION = { deprecated: false, supersededBy: null }

describe('parseWikiMarkers', () => {
  it('falls back to unverified without any marker', () => {
    expect(parseWikiMarkers('')).toEqual({ trust: 'unverified', verifiedAt: null, ...NO_DEPRECATION })
    expect(parseWikiMarkers(null)).toEqual({ trust: 'unverified', verifiedAt: null, ...NO_DEPRECATION })
    expect(parseWikiMarkers('# Just a note\n\nplain body')).toEqual({ trust: 'unverified', verifiedAt: null, ...NO_DEPRECATION })
  })

  it('recognises every trust grade in the Wiki marker block', () => {
    for (const trust of ['unverified', 'machine-confirmed', 'human-reviewed'] as const) {
      const content = `## Wiki\n\n> status: distilled\n> trust: ${trust}\n\n> TL;DR: 요약`
      expect(parseWikiMarkers(content).trust).toBe(trust)
    }
  })

  it('parses verified_at in both allowed formats and ignores malformed ones', () => {
    expect(parseWikiMarkers('> trust: human-reviewed\n> verified_at: 2026-12-01').verifiedAt).toBe('2026-12-01')
    expect(parseWikiMarkers('> verified_at: 2026-12-01T09:30:00Z').verifiedAt).toBe('2026-12-01T09:30:00Z')
    expect(parseWikiMarkers('> verified_at: 2026-12-01 09:30:00').verifiedAt).toBeNull()
    expect(parseWikiMarkers('> verified_at: 2026-13-01').verifiedAt).toBeNull()
    expect(parseWikiMarkers('> verified_at: yesterday').verifiedAt).toBeNull()
  })

  it('ignores marker strings inside fenced code blocks', () => {
    const content = [
      '# 마커 규율',
      '',
      '```markdown',
      '> trust: human-reviewed',
      '> verified_at: 2020-01-01',
      '```',
      '',
      '> trust: machine-confirmed',
    ].join('\n')
    expect(parseWikiMarkers(content)).toEqual({ trust: 'machine-confirmed', verifiedAt: null, ...NO_DEPRECATION })
  })

  it('ignores marker-shaped lines that are not top-level blockquotes', () => {
    expect(parseWikiMarkers('| `> trust: human-reviewed` | 설명 |').trust).toBe('unverified')
    expect(parseWikiMarkers('> > trust: human-reviewed').trust).toBe('unverified')
    expect(parseWikiMarkers('- > trust: human-reviewed').trust).toBe('unverified')
  })

  it('ignores unknown trust values instead of trusting them', () => {
    expect(parseWikiMarkers('> trust: verified-by-god').trust).toBe('unverified')
  })

  it('only scans the head window of the note', () => {
    const deepMarker = ['## Wiki', ...Array.from({ length: 20 }, () => '본문 줄'), '> trust: human-reviewed'].join('\n')
    expect(parseWikiMarkers(deepMarker).trust).toBe('unverified')
  })

  it('keeps the first trust marker when several appear', () => {
    const content = '> trust: human-reviewed\n> trust: machine-confirmed'
    expect(parseWikiMarkers(content).trust).toBe('human-reviewed')
  })

  it('exposes the default marker exactly as distill writes it', () => {
    expect(DEFAULT_TRUST_MARKER).toBe('> trust: unverified')
  })
})

describe('parseWikiMarkers deprecation (issue #31)', () => {
  it('flags a note carrying the deprecated status marker', () => {
    const content = '## Wiki\n\n> status: distilled\n> status: deprecated\n> superseded_by: [[New note]]\n\n> TL;DR: 옛 요약'
    expect(parseWikiMarkers(content)).toEqual({
      trust: 'unverified',
      verifiedAt: null,
      deprecated: true,
      supersededBy: 'New note',
    })
  })

  it('stays non-deprecated for other status values and unmarked notes', () => {
    expect(parseWikiMarkers('> status: distilled').deprecated).toBe(false)
    expect(parseWikiMarkers('> status: lint').deprecated).toBe(false)
    expect(parseWikiMarkers('> status: answer').deprecated).toBe(false)
    expect(parseWikiMarkers('# plain body').deprecated).toBe(false)
  })

  it('ignores deprecated markers inside fences, tables and nested quotes', () => {
    const content = [
      '# 마커 규율',
      '',
      '```markdown',
      '> status: deprecated',
      '> superseded_by: [[A]]',
      '```',
      '',
      '| `> status: deprecated` | 설명 |',
      '> > status: deprecated',
      '- > status: deprecated',
      '',
      '> status: answer',
    ].join('\n')
    expect(parseWikiMarkers(content)).toEqual({ trust: 'unverified', verifiedAt: null, deprecated: false, supersededBy: null })
  })

  it('resolves the target before the pipe alias and strips section anchors', () => {
    expect(parseWikiMarkers('> superseded_by: [[New note|새 노트]]').supersededBy).toBe('New note')
    expect(parseWikiMarkers('> superseded_by: [[New note#개요]]').supersededBy).toBe('New note')
    expect(parseWikiMarkers('> superseded_by:  [[  spaced  note  ]]  ').supersededBy).toBe('spaced  note')
  })

  it('takes the first wikilink when the value mentions several', () => {
    expect(parseWikiMarkers('> superseded_by: [[A]] 이후 [[B]]로 통합').supersededBy).toBe('A')
  })

  it('leaves superseded_by null for prose, pure anchors and empty brackets', () => {
    expect(parseWikiMarkers('> superseded_by: 대체 노트 아직 없음').supersededBy).toBeNull()
    expect(parseWikiMarkers('> superseded_by: #개요').supersededBy).toBeNull()
    expect(parseWikiMarkers('> superseded_by: [[ ]]').supersededBy).toBeNull()
    expect(parseWikiMarkers('> superseded_by: [[#개요]]').supersededBy).toBeNull()
  })

  it('does not let superseded_by or deprecation markers leak past the head window', () => {
    const deepMarker = ['## Wiki', ...Array.from({ length: 20 }, () => '본문 줄'), '> status: deprecated', '> superseded_by: [[A]]'].join('\n')
    expect(parseWikiMarkers(deepMarker)).toEqual({ trust: 'unverified', verifiedAt: null, deprecated: false, supersededBy: null })
  })

  it('keeps the first parseable superseded_by when several appear', () => {
    expect(parseWikiMarkers('> superseded_by: [[A]]\n> superseded_by: [[B]]').supersededBy).toBe('A')
  })
})

describe('supersededTarget (issue #31)', () => {
  it('returns null for values without a wikilink', () => {
    expect(supersededTarget('')).toBeNull()
    expect(supersededTarget('폐기됨')).toBeNull()
    expect(supersededTarget('[not a wiki link]')).toBeNull()
  })

  it('rejects anchor-only targets', () => {
    expect(supersededTarget('[[#개요]]')).toBeNull()
    expect(supersededTarget('[[^block-id]]')).toBeNull()
  })

  it('returns the target part before the alias separator', () => {
    expect(supersededTarget('[[대상|별명]]')).toBe('대상')
  })
})

describe('isStaleVerification', () => {
  const updatedAt = Date.UTC(2026, 11, 10, 13, 0, 0)

  it('is stale only when verification is on a strictly earlier day', () => {
    expect(isStaleVerification('2026-12-09', updatedAt)).toBe(true)
    expect(isStaleVerification('2026-12-09T23:59:59Z', updatedAt)).toBe(true)
  })

  it('treats same-day edits conservatively as fresh', () => {
    expect(isStaleVerification('2026-12-10', updatedAt)).toBe(false)
    expect(isStaleVerification('2026-12-10T08:00:00Z', updatedAt)).toBe(false)
  })

  it('is fresh when verified after the last edit', () => {
    expect(isStaleVerification('2026-12-11', updatedAt)).toBe(false)
  })

  it('never flags missing or malformed input', () => {
    expect(isStaleVerification(null, updatedAt)).toBe(false)
    expect(isStaleVerification(undefined, updatedAt)).toBe(false)
    expect(isStaleVerification('', updatedAt)).toBe(false)
    expect(isStaleVerification('not-a-date', updatedAt)).toBe(false)
    expect(isStaleVerification('2026-12-09', undefined)).toBe(false)
    expect(isStaleVerification('2026-12-09', 0)).toBe(false)
    expect(isStaleVerification('2026-12-09', Number.NaN)).toBe(false)
  })
})
