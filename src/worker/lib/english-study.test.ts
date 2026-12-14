import { describe, expect, it } from 'vitest'
import {
  buildStudyPushPayload,
  countEnglishWords,
  loadStudyDocumentById,
  parseStudyDocument,
  selectStudyDocumentForDay,
  targetStudyModeForDay,
} from './english-study'
import { buildWordPush, type VocabWord } from './vocab-push'

describe('targetStudyModeForDay', () => {
  it('returns weekday for Mon-Fri and weekend for Sat-Sun', () => {
    expect(targetStudyModeForDay('2026-12-14')).toBe('weekday')
    expect(targetStudyModeForDay('2026-12-18')).toBe('weekday')
    expect(targetStudyModeForDay('2026-12-19')).toBe('weekend')
    expect(targetStudyModeForDay('2026-12-20')).toBe('weekend')
  })
})

describe('parseStudyDocument', () => {
  it('parses frontmatter and structured markdown sections', () => {
    const content = [
      '---',
      'mode: weekend',
      'topic: Urban Green Spaces',
      'min_words: 180',
      'max_words: 320',
      '---',
      '## Passage',
      'Cities are investing in urban parks to reduce heat islands.',
      '',
      '## Question',
      'Should governments prioritize public parks over commercial development?',
      '',
      '## Rubric',
      'Evaluate thesis clarity, evidence, and natural academic tone.',
      '',
      '## Key Expressions',
      '- mitigate heat islands',
      '- strike a balance between',
    ].join('\n')

    const doc = parseStudyDocument('01ARZ3NDEKTSV4RRFFQ69G5FAV', '[Weekend] Urban Parks', content, 1000)
    expect(doc.mode).toBe('weekend')
    expect(doc.topic).toBe('Urban Green Spaces')
    expect(doc.passage).toBe('Cities are investing in urban parks to reduce heat islands.')
    expect(doc.question).toBe('Should governments prioritize public parks over commercial development?')
    expect(doc.rubric).toBe('Evaluate thesis clarity, evidence, and natural academic tone.')
    expect(doc.keyExpressions).toEqual(['mitigate heat islands', 'strike a balance between'])
    expect(doc.targetWords).toEqual({ min: 180, max: 320 })
  })

  it('falls back cleanly when no explicit headings exist', () => {
    const content = [
      'Remote work has reshaped how teams collaborate across time zones.',
      '',
      'Q: What is one major benefit and one challenge of remote work?',
    ].join('\n')

    const doc = parseStudyDocument('note-1', '[Weekday] Remote Work', content, 500)
    expect(doc.mode).toBe('weekday')
    expect(doc.topic).toBe('Remote Work')
    expect(doc.passage).toBe('Remote work has reshaped how teams collaborate across time zones.')
    expect(doc.question).toBe('What is one major benefit and one challenge of remote work?')
    expect(doc.targetWords).toEqual({ min: 40, max: 120 })
  })
})

describe('buildStudyPushPayload & buildWordPush', () => {
  it('links push payload directly to the individual study document', () => {
    const doc = parseStudyDocument(
      '01ARZ3NDEKTSV4RRFFQ69G5FAV',
      'AI Regulation',
      '## Passage\nAI is evolving fast.\n## Question\nHow should governments regulate AI safety?',
    )
    const payload = buildStudyPushPayload(doc, '2026-12-14')
    expect(payload.noteId).toBe('01ARZ3NDEKTSV4RRFFQ69G5FAV')
    expect(payload.url).toBe('/study/01ARZ3NDEKTSV4RRFFQ69G5FAV?day=2026-12-14')
    expect(payload.title).toContain('AI Regulation')
    expect(payload.body).toContain('How should governments regulate AI safety?')
  })

  it('links word push to study document when provided', () => {
    const doc = parseStudyDocument(
      '01ARZ3NDEKTSV4RRFFQ69G5FAV',
      'AI Regulation',
      '## Question\nDiscuss AI safety.',
    )
    const words: VocabWord[] = [
      { word: 'mitigate', meaning: '완화하다', example: 'Mitigate risks.', noteId: 'vocab-1', noteTitle: 'IELTS 기출 단어' },
    ]
    const push = buildWordPush(words, '2026-12-14', 0, doc)
    expect(push?.noteId).toBe('01ARZ3NDEKTSV4RRFFQ69G5FAV')
    expect(push?.url).toBe('/study/01ARZ3NDEKTSV4RRFFQ69G5FAV?day=2026-12-14')
    expect(push?.body).toContain('Discuss AI safety.')
    expect(push?.body).toContain('mitigate')
  })
})

describe('countEnglishWords', () => {
  it('counts words accurately', () => {
    expect(countEnglishWords('')).toBe(0)
    expect(countEnglishWords('   ')).toBe(0)
    expect(countEnglishWords('One two, three!')).toBe(3)
  })
})

describe('D1 study document selection', () => {
  it('selects weekday vs weekend document and scopes queries cleanly', async () => {
    const recordedSql: string[] = []
    const db = {
      prepare(sql: string) {
        recordedSql.push(sql)
        return {
          bind(..._args: unknown[]) {
            return {
              first: async <T,>() => {
                if (sql.includes('FROM folders f') && sql.includes('lower(f.name)')) {
                  return { id: 'folder-10-eng', name: '10 English' } as T
                }
                if (sql.includes('WHERE n.id = ?1')) {
                  return {
                    id: 'note-weekend',
                    title: '[Weekend] Climate Policy',
                    content: '## Passage\nClimate change.\n## Question\nWrite an essay on carbon tax.',
                    updated_at: 200,
                    folder_name: '10 English',
                  } as T
                }
                return null as T
              },
              all: async <T,>() => {
                if (sql.includes('f.parent_id = ?1')) {
                  return { results: [] as T[] }
                }
                if (sql.includes('FROM notes n')) {
                  return {
                    results: [
                      {
                        id: 'note-weekday',
                        folder_id: 'folder-10-eng',
                        title: '[Weekday] Daily Habit',
                        excerpt: 'Short paragraph',
                        updated_at: 100,
                      },
                      {
                        id: 'note-weekend',
                        folder_id: 'folder-10-eng',
                        title: '[Weekend] Climate Policy',
                        excerpt: 'Essay prompt',
                        updated_at: 200,
                      },
                    ] as T[],
                  }
                }
                return { results: [] as T[] }
              },
            }
          },
        }
      },
    } as unknown as D1Database

    const doc = await selectStudyDocumentForDay(db, 'user-1', '2026-12-19')
    expect(doc?.noteId).toBe('note-weekend')
    expect(doc?.mode).toBe('weekend')
    expect(recordedSql.some((s) => s.includes('deleted_at IS NULL'))).toBe(true)

    const loaded = await loadStudyDocumentById(db, 'user-1', 'note-weekend')
    expect(loaded?.question).toBe('Write an essay on carbon tax.')
  })
})
