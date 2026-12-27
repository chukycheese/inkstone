import { describe, expect, it } from 'vitest'
import { DEFAULT_TRUST_MARKER, isStaleVerification, parseWikiMarkers } from './wiki-markers'

describe('parseWikiMarkers', () => {
  it('falls back to unverified without any marker', () => {
    expect(parseWikiMarkers('')).toEqual({ trust: 'unverified', verifiedAt: null })
    expect(parseWikiMarkers(null)).toEqual({ trust: 'unverified', verifiedAt: null })
    expect(parseWikiMarkers('# Just a note\n\nplain body')).toEqual({ trust: 'unverified', verifiedAt: null })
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
    expect(parseWikiMarkers(content)).toEqual({ trust: 'machine-confirmed', verifiedAt: null })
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
