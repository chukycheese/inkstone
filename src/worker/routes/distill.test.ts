import { describe, expect, it } from 'vitest'
import { buildWikiSectionBody } from './distill'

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
