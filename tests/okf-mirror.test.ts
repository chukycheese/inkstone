import { describe, expect, it } from 'vitest'
// @ts-expect-error plain .mjs helper module shared with the CLI script
import {
  assignFileName,
  balanceFences,
  buildFolderPathMap,
  buildIndexContent,
  buildLogContent,
  convertLocalMdLinks,
  convertWikiLinks,
  demoteShallowHeadings,
  deriveDescription,
  encodeMdLinkPath,
  firstWikilinkTarget,
  inferType,
  okfFrontmatter,
  parseFolderRules,
  parseWikiMarkersHead,
  percentEncodeFragment,
  pickFolderRule,
  relativeLinkPath,
  sanitizeFileStem,
  slugifySegment,
} from '../scripts/export-okf-mirror.mjs'

describe('sanitizeFileStem', () => {
  it('keeps CJK and spaces, drops path-hostile characters', () => {
    expect(sanitizeFileStem('LLM Wiki Lint Report — 2026-12-23')).toBe('LLM Wiki Lint Report — 2026-12-23')
    expect(sanitizeFileStem('RAG: 개요/기초')).toBe('RAG 개요 기초')
    expect(sanitizeFileStem('a*b?c"d<e|f')).toBe('a b c d e f')
    expect(sanitizeFileStem('Node.js v1.2')).toBe('Node.js v1.2')
  })

  it('returns untitled for empty input and avoids reserved stems', () => {
    expect(sanitizeFileStem('')).toBe('untitled')
    expect(sanitizeFileStem('///')).toBe('untitled')
    expect(sanitizeFileStem('index')).toBe('index-note')
    expect(sanitizeFileStem('log')).toBe('log-note')
    expect(sanitizeFileStem('INDEX')).toBe('INDEX-note')
  })

  it('caps length at 100 chars and trims trailing dots', () => {
    expect(sanitizeFileStem('x'.repeat(140)).length).toBeLessThanOrEqual(100)
    expect(sanitizeFileStem('title...')).toBe('title')
  })
})

describe('link path encoding', () => {
  it('percent-encodes spaces, CJK and parens but keeps slashes', () => {
    expect(encodeMdLinkPath('wiki/concepts/Foo Bar.md')).toBe('wiki/concepts/Foo%20Bar.md')
    expect(encodeMdLinkPath('wiki/concepts/한글 제목.md')).toBe('wiki/concepts/%ED%95%9C%EA%B8%80%20%EC%A0%9C%EB%AA%A9.md')
    expect(encodeMdLinkPath('wiki/patterns/CI (2026).md')).toBe('wiki/patterns/CI%20%282026%29.md')
  })

  it('keeps RFC 3986 fragment characters readable', () => {
    expect(percentEncodeFragment('section-1')).toBe('section-1')
    expect(percentEncodeFragment('a b(c)')).toBe('a%20b%28c%29')
  })
})

describe('balanceFences', () => {
  it('appends a closing fence for odd fence openers', () => {
    expect(balanceFences('text\n```js\nconst a = 1\n')).toBe('text\n```js\nconst a = 1\n```\n')
  })

  it('leaves balanced fences untouched', () => {
    const src = 'text\n```js\nconst a = 1\n```\ntail'
    expect(balanceFences(src)).toBe(src)
  })

  it('tracks tilde fences separately', () => {
    expect(balanceFences('```js\n~~~\ncode\n')).toBe('```js\n~~~\ncode\n```\n')
  })
})

describe('demoteShallowHeadings', () => {
  it('pushes h1-h3 down to h4 and leaves deeper headings alone', () => {
    expect(demoteShallowHeadings('# T\n## A\n### B\n#### C\n##### D')).toBe('#### T\n#### A\n#### B\n#### C\n##### D')
  })

  it('does not touch #hashtag-like or code text', () => {
    expect(demoteShallowHeadings('##no-space\nnormal line')).toBe('##no-space\nnormal line')
  })
})

describe('wikilink conversion', () => {
  const resolve = (key: string) =>
    ({
      'target note': 'wiki/concepts/Target Note.md',
      '한글 노트': 'wiki/concepts/한글 노트.md',
    })[key] ?? null

  it('converts resolvable wikilinks to percent-encoded relative markdown links', () => {
    expect(convertWikiLinks('see [[Target Note|the note]] now', resolve))
      .toBe('see [the note](wiki/concepts/Target%20Note.md) now')
    expect(convertWikiLinks('see [[Target Note]] now', resolve))
      .toBe('see [Target Note](wiki/concepts/Target%20Note.md) now')
  })

  it('preserves section anchors in the href', () => {
    expect(convertWikiLinks('[[Target Note#Section|sec]]', resolve))
      .toBe('[sec](wiki/concepts/Target%20Note.md#Section)')
  })

  it('downgrades unresolvable targets to plain text (no broken links)', () => {
    expect(convertWikiLinks('gone [[Missing Note]] here', resolve)).toBe('gone Missing Note here')
    expect(convertWikiLinks('alias [[Missing Note|label]] here', resolve)).toBe('alias label here')
  })

  it('unescapes table pipes inside wikilinks (lint table invariant)', () => {
    expect(convertWikiLinks('| [[Target Note\\|alias]] |', resolve)).toBe('| [alias](wiki/concepts/Target%20Note.md) |')
  })

  it('skips fenced code and image embeds', () => {
    const src = '```md\n[[Target Note]]\n```\n![[image.png]] [[Target Note]]'
    expect(convertWikiLinks(src, resolve)).toBe('```md\n[[Target Note]]\n```\n![[image.png]] [Target Note](wiki/concepts/Target%20Note.md)')
  })

  it('leaves pure anchors alone and degrades block refs to plain text', () => {
    expect(convertWikiLinks('[[#section]] and [[^block]]', resolve)).toBe('[[#section]] and ^block')
  })
})

describe('relativeLinkPath', () => {
  it('resolves against the source note directory (lint §6 rule)', () => {
    expect(relativeLinkPath('wiki/concepts', 'wiki/concepts/Foo Bar.md')).toBe('Foo Bar.md')
    expect(relativeLinkPath('wiki/concepts', 'wiki/sources/Foo.md')).toBe('../sources/Foo.md')
    expect(relativeLinkPath('wiki/entities/data', 'wiki/concepts/Foo.md')).toBe('../../concepts/Foo.md')
    expect(relativeLinkPath('wiki/concepts', 'index.md')).toBe('../../index.md')
    expect(relativeLinkPath('', 'wiki/concepts/Foo.md')).toBe('wiki/concepts/Foo.md')
  })
})

describe('convertLocalMdLinks', () => {
  const paths: Record<string, string> = {
    'wiki/concepts/devops.md': 'wiki/concepts/DevOps.md',
    'devops.md': 'wiki/concepts/DevOps.md',
    '가동성.md': 'wiki/concepts/가동성.md',
  }
  const resolveHref = (decoded: string) => paths[decoded.toLowerCase()] ?? null

  it('rewrites resolvable local links to file-relative encoded paths', () => {
    expect(convertLocalMdLinks('[DevOps](wiki/concepts/DevOps.md)', resolveHref, 'wiki/entities/ai-agents'))
      .toBe('[DevOps](../../concepts/DevOps.md)')
    expect(convertLocalMdLinks('[가동성](%EA%B0%80%EB%8F%99%EC%84%B1.md)', resolveHref, 'wiki/concepts'))
      .toBe('[가동성](%EA%B0%80%EB%8F%99%EC%84%B1.md)')
  })

  it('downgrades unresolvable local .md links to plain label text', () => {
    expect(convertLocalMdLinks('see [README](./README.md) first', resolveHref, 'wiki/entities/tools'))
      .toBe('see README first')
  })

  it('keeps external urls, anchors, images and non-md targets untouched', () => {
    const src = '[x](https://a.com/b.md) [y](#sec) [z](img.png) ![i](pic.md)'
    expect(convertLocalMdLinks(src, resolveHref, 'wiki/concepts')).toBe(src)
  })

  it('downgrades titled local links and preserves titles when resolvable', () => {
    expect(convertLocalMdLinks('[t](a.md "title")', resolveHref, 'wiki/concepts')).toBe('t')
    expect(convertLocalMdLinks('[DevOps](wiki/concepts/DevOps.md "docs")', resolveHref, 'wiki/concepts'))
      .toBe('[DevOps](DevOps.md "docs")')
  })

  it('skips fenced code', () => {
    const src = '```md\n[DevOps](wiki/concepts/DevOps.md)\n```'
    expect(convertLocalMdLinks(src, resolveHref, 'wiki/concepts')).toBe(src)
  })
})

describe('firstWikilinkTarget', () => {
  it('strips alias and anchors, rejects pure anchors', () => {
    expect(firstWikilinkTarget('[[Real Note|alias]]')).toBe('Real Note')
    expect(firstWikilinkTarget('[[Real Note#sec]]')).toBe('Real Note')
    expect(firstWikilinkTarget('[[#sec]]')).toBeNull()
    expect(firstWikilinkTarget('plain text')).toBeNull()
  })
})

describe('parseWikiMarkersHead', () => {
  it('reads trust, verified_at, deprecation and edges from the head', () => {
    const content = [
      '# Title',
      '',
      '## Wiki',
      '> trust: machine-confirmed',
      '> verified_at: 2026-12-01',
      '> status: deprecated',
      '> superseded_by: [[New Note]]',
      '> edge: extends [[Old Note]]',
      '> edge: bogus [[X]]',
    ].join('\n')
    const m = parseWikiMarkersHead(content)
    expect(m.trust).toBe('machine-confirmed')
    expect(m.verifiedAt).toBe('2026-12-01')
    expect(m.deprecated).toBe(true)
    expect(m.supersededBy).toBe('New Note')
    expect(m.edges).toEqual([
      { type: 'SUPERSEDES', target: 'New Note' },
      { type: 'EXTENDS', target: 'Old Note' },
    ])
  })

  it('ignores markers inside fences and below the head window', () => {
    const fenced = ['```md', '> trust: human-reviewed', '```', 'body'].join('\n')
    expect(parseWikiMarkersHead(fenced).trust).toBe('unverified')
    const deep = [...Array(20).fill('x'), '> trust: human-reviewed'].join('\n')
    expect(parseWikiMarkersHead(deep).trust).toBe('unverified')
  })
})

describe('folder rules', () => {
  it('derives the type from the destination directory', () => {
    expect(inferType('wiki/concepts')).toBe('concept')
    expect(inferType('wiki/sources')).toBe('source-summary')
    expect(inferType('wiki/entities/tools')).toBe('entity')
    expect(inferType('wiki/patterns')).toBe('pattern')
  })

  it('parses explicit map entries with optional type override', () => {
    const rules = parseFolderRules(['10 English=wiki/english:vocab'])
    expect(rules).toEqual([{ segments: ['10 English'], dir: 'wiki/english', type: 'vocab' }])
    expect(parseFolderRules(['07 Body/전신교정=wiki/body'])).toEqual([
      { segments: ['07 Body', '전신교정'], dir: 'wiki/body', type: 'concept' },
    ])
  })

  it('picks the deepest matching prefix', () => {
    const rules = parseFolderRules(['05 Resources=wiki/patterns', '05 Resources/Data=wiki/entities/data'])
    expect(pickFolderRule(['05 Resources'], rules)?.dir).toBe('wiki/patterns')
    expect(pickFolderRule(['05 Resources', 'Data'], rules)?.dir).toBe('wiki/entities/data')
    expect(pickFolderRule(['01 Concepts'], rules)).toBeNull()
  })
})

describe('buildFolderPathMap', () => {
  it('resolves nested folder segments and tolerates cycles', () => {
    const { pathFor } = buildFolderPathMap([
      { id: 'a', parent_id: null, name: '05 Resources' },
      { id: 'b', parent_id: 'a', name: 'Data' },
      { id: 'c', parent_id: 'b', name: 'Data' },
    ])
    expect(pathFor('b')).toEqual(['05 Resources', 'Data'])
    expect(pathFor('c')).toEqual(['05 Resources', 'Data', 'Data'])
    expect(pathFor('missing')).toEqual([])
  })
})

describe('okfFrontmatter', () => {
  const base = {
    title: 'Note "quoted"',
    type: 'concept',
    description: 'line1\nline2',
    created: '2026-01-02',
    updated: '2026-03-04',
    tags: ['inkstone-mirror', '05-resources'],
    status: 'stable',
    supersededByPath: null,
    verifiedAt: null,
    edges: [],
    generatedBy: 'inkstone-okf-mirror/0.1.0',
    generatedAt: '2026-12-30T00:00:00Z',
  }

  it('emits required OKF v0.3 keys with escaped scalars', () => {
    const fm = okfFrontmatter(base)
    expect(fm).toContain('title: "Note \\"quoted\\""')
    expect(fm).toContain('description: "line1\\nline2"')
    expect(fm).toContain('type: "concept"')
    expect(fm).toContain('status: "stable"')
    expect(fm).toContain('  - "inkstone-mirror"')
    expect(fm).toContain('  at: "2026-12-30T00:00:00Z"')
    expect(fm.startsWith('---\n')).toBe(true)
    expect(fm.endsWith('\n---')).toBe(true)
  })

  it('emits superseded_by only for deprecated notes and edges as x-kc keys', () => {
    const fm = okfFrontmatter({
      ...base,
      status: 'deprecated',
      supersededByPath: '/wiki/concepts/New.md',
      verifiedAt: '2026-12-01',
      edges: [{ type: 'SUPERSEDES', target: 'New' }],
    })
    expect(fm).toContain('status: "deprecated"')
    expect(fm).toContain('superseded_by: "/wiki/concepts/New.md"')
    expect(fm).toContain('x-kc-supersedes: "[[New]]"')
    expect(fm).toContain('  - by: "process:inkstone"')
  })

  it('never emits superseded_by for stable notes even when a path exists', () => {
    const fm = okfFrontmatter({ ...base, supersededByPath: '/wiki/concepts/New.md' })
    expect(fm).not.toContain('superseded_by')
  })
})

describe('deriveDescription', () => {
  it('takes the first prose line, unwrapping wikilinks', () => {
    expect(deriveDescription('# Title\n\n> trust: unverified\n\nUse [[Note|this]] pattern.'))
      .toBe('Use this pattern.')
  })

  it('skips headings, markers, urls and code', () => {
    expect(deriveDescription('> trust: unverified\n```\ncode\n```\nhttps://x.com\n\nReal text.')).toBe('Real text.')
    expect(deriveDescription('')).toBe('')
  })
})

describe('assignFileName', () => {
  it('dedupes case-insensitively per directory', () => {
    const used = new Map()
    expect(assignFileName('wiki/concepts', 'Note', used)).toBe('Note')
    expect(assignFileName('wiki/concepts', 'NOTE', used)).toBe('NOTE-2')
    expect(assignFileName('wiki/sources', 'NOTE', used)).toBe('NOTE')
  })
})

describe('bundle builders', () => {
  const generatedAt = '2026-12-30T00:00:00Z'
  const plan = {
    notes: [
      {
        dir: 'wiki/concepts',
        displayTitle: 'Concept A',
        relPath: 'wiki/concepts/Concept A.md',
        markdown: '---\ntitle: "Concept A"\ntype: "concept"\nstatus: "stable"\ngenerated:\n  by: "inkstone-okf-mirror/0.1.0"\n  at: "2026-12-30T00:00:00Z"\n---\n\n# Concept A\n\nbody [[Concept B]]\n',
      },
      {
        dir: 'wiki/concepts',
        displayTitle: 'Concept B',
        relPath: 'wiki/concepts/Concept B.md',
        markdown: '---\ntitle: "Concept B"\ntype: "concept"\nstatus: "stable"\ngenerated:\n  by: "inkstone-okf-mirror/0.1.0"\n  at: "2026-12-30T00:00:00Z"\n---\n\n# Concept B\n\nbody\n',
      },
    ],
    logGroups: [
      { date: '2026-12-30', notes: [{ displayTitle: 'Lint Report — 2026-12-30', content: '# Report\n\n## Findings\n\nall good' }] },
    ],
    resolveTitle: (key: string) => (key === 'concept b' ? 'wiki/concepts/Concept%20B.md' : null),
  }

  it('index links every note so lint sees no orphans or missing entries', () => {
    const bundle = buildIndexContent({
      title: 'Mirror',
      description: 'test mirror',
      generatedBy: 'inkstone-okf-mirror/0.1.0',
      generatedAt,
      groups: [{ key: 'concepts', notes: plan.notes }],
      logCount: 1,
    })
    expect(bundle).toContain('okf_version: "0.3"')
    expect(bundle).toContain('(wiki/concepts/Concept%20A.md)')
    expect(bundle).toContain('(wiki/concepts/Concept%20B.md)')
    expect(bundle).toContain('[log.md](log.md)')
  })

  it('log.md uses only ## YYYY-MM-DD headings, newest first', () => {
    const log = buildLogContent({ logGroups: plan.logGroups, resolveTitle: plan.resolveTitle })
    const h2s = log.split('\n').filter((l) => /^## /.test(l))
    expect(h2s).toEqual(['## 2026-12-30'])
    expect(log).toContain('### Lint Report — 2026-12-30')
    expect(log).toContain('#### Findings')
    expect(log).not.toMatch(/^## Report$/m)
  })
})
