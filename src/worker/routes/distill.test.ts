import { describe, expect, it } from 'vitest'
import { buildWikiSectionBody, gateCandidate } from './distill'

const SOURCE_MARKER = 'Markdown Content:'
const BODY = SOURCE_MARKER + '\n\n' + '본문'.repeat(400)

describe('buildWikiSectionBody (issue #30)', () => {
  it('writes the default unverified trust marker under the status marker', () => {
    const body = buildWikiSectionBody('> TL;DR: 요약')
    expect(body).toBe('> status: distilled\n> trust: unverified\n\n> TL;DR: 요약')
  })

  it('adds the refresh marker after the trust marker when re-distilling', () => {
    const body = buildWikiSectionBody('본문', true)
    expect(body).toBe('> status: distilled\n> trust: unverified\n> refresh: v3\n\n본문')
  })

  it('keeps markers parseable above the LLM markdown', () => {
    const body = buildWikiSectionBody('## 핵심 요점\n\n- 내용', true)
    const header = body.split('\n\n')[0] ?? ''
    expect(header.split('\n')).toEqual(['> status: distilled', '> trust: unverified', '> refresh: v3'])
  })
})

describe('gateCandidate deprecation gate (issue #31)', () => {
  const row = (content: string) => ({ id: 'n1', title: 'Old note', content, rev: 1 })

  it('excludes deprecated notes from re-distill even when already distilled', () => {
    const content = `> status: distilled\n> status: deprecated\n> superseded_by: [[New note]]\n\n## Wiki\n\n요약\n\n---\n\n${BODY}`
    expect(gateCandidate(row(content))).toBe('note is deprecated (superseded by another note)')
    expect(gateCandidate(row(content), true)).toBe('note is deprecated (superseded by another note)')
  })

  it('excludes a deprecated raw capture that was never distilled', () => {
    const content = `> status: deprecated\n> superseded_by: [[New note]]\n\n${BODY}`
    expect(gateCandidate(row(content))).toBe('note is deprecated (superseded by another note)')
  })

  it('ignores deprecated markers documented inside fenced code', () => {
    const content = `\`\`\`markdown\n> status: deprecated\n\`\`\`\n\n${BODY}`
    expect(gateCandidate(row(content))).toBeNull()
  })

  it('still gates refresh on a non-deprecated distilled note as before', () => {
    const content = `> status: distilled\n\n## Wiki\n\n요약\n\n---\n\n${BODY}`
    expect(gateCandidate(row(content))).toBe('note is already distilled')
    expect(gateCandidate(row(content), true)).toBeNull()
  })
})
