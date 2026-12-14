import type { EnglishStudyDocument, EnglishStudyMode } from '@shared/types'
import { folderAccessSql, noteAccessSql } from '../db/shared'
import { weekdayOfDay } from './kst-time'
import { VOCAB_FOLDER_NAME_LOWER, VOCAB_NOTE_TITLES, daysSinceStart } from './vocab-push'

export const WEEKDAY_DEFAULT_WORDS = { min: 40, max: 120 } as const
export const WEEKEND_DEFAULT_WORDS = { min: 200, max: 350 } as const

const WEEKDAY_DEFAULT_RUBRIC =
  'Write one concise, cohesive paragraph answering the prompt. Evaluated on expression accuracy, natural phrasing, and direct relevance to the question.'

const WEEKEND_DEFAULT_RUBRIC =
  'Write a well-structured multi-paragraph essay with a clear position, supporting reasons, and examples. Evaluated on expression accuracy, naturalness, coherence, and depth.'

export interface StudyCandidateMeta {
  id: string
  folderId: string | null
  folderName: string | null
  title: string
  excerpt: string
  updatedAt: number
}

interface FrontmatterData {
  meta: Record<string, string>
  body: string
}

export function targetStudyModeForDay(day: string): EnglishStudyMode {
  const wd = weekdayOfDay(day)
  return wd === 0 || wd === 6 ? 'weekend' : 'weekday'
}

export function countEnglishWords(text: string): number {
  const trimmed = text.trim()
  if (!trimmed) return 0
  return trimmed.split(/\s+/).filter(Boolean).length
}

function parseFrontmatter(content: string): FrontmatterData {
  const normalized = content.replace(/\r\n/g, '\n')
  if (!normalized.startsWith('---\n')) return { meta: {}, body: normalized }
  const end = normalized.indexOf('\n---\n', 4)
  if (end === -1) return { meta: {}, body: normalized }
  const rawBlock = normalized.slice(4, end)
  const meta: Record<string, string> = {}
  for (const line of rawBlock.split('\n')) {
    const colon = line.indexOf(':')
    if (colon <= 0) continue
    const key = line.slice(0, colon).trim().toLowerCase()
    const val = line.slice(colon + 1).trim().replace(/^["']|["']$/g, '')
    if (key && val) meta[key] = val
  }
  return { meta, body: normalized.slice(end + 5) }
}

export function inferStudyMode(
  ...hints: Array<string | null | undefined>
): EnglishStudyMode | null {
  const combined = hints.filter(Boolean).join(' ').toLowerCase()
  if (!combined) return null
  if (/(?:\bweekend\b|\bessay\b|주말|에세이)/.test(combined)) return 'weekend'
  if (/(?:\bweekday\b|\bparagraph\b|\bshort\b|평일|단문)/.test(combined)) return 'weekday'
  return null
}

function cleanTopicTitle(title: string): string {
  return title
    .replace(/^\s*\[(?:weekday|weekend|essay|paragraph|평일|주말)\]\s*/i, '')
    .trim() || title.trim() || 'English Study'
}

function normalizeHeadingKey(heading: string): string {
  return heading.toLowerCase().replace(/[^a-z0-9가-힣]+/g, '')
}

function classifySection(heading: string): 'passage' | 'question' | 'rubric' | 'expressions' | null {
  const key = normalizeHeadingKey(heading)
  if (['passage', 'reading', 'context', 'background', 'article', '지문', '본문', '읽기'].includes(key)) {
    return 'passage'
  }
  if (['question', 'questions', 'prompt', 'writingprompt', 'task', '질문', '문제', '과제'].includes(key)) {
    return 'question'
  }
  if (['rubric', 'criteria', 'grading', 'gradingcriteria', 'evaluation', '채점기준', '평가기준'].includes(key)) {
    return 'rubric'
  }
  if (['vocabulary', 'vocab', 'keyexpressions', 'expressions', 'usefulexpressions', '핵심표현', '어휘'].includes(key)) {
    return 'expressions'
  }
  return null
}

function parseExpressions(raw: string): string[] {
  return raw
    .split('\n')
    .map((line) => line.replace(/^\s*(?:[-*]|\d+\.)\s*/, '').trim())
    .filter((line) => line.length > 0 && !/^[-|:\s]+$/.test(line))
    .slice(0, 12)
}

function parseWordBound(value: string | undefined, fallback: number): number {
  if (!value) return fallback
  const n = Number.parseInt(value, 10)
  return Number.isFinite(n) && n > 0 ? n : fallback
}

export function parseStudyDocument(
  noteId: string,
  title: string,
  content: string,
  updatedAt = 0,
  folderHint?: string | null,
): EnglishStudyDocument {
  const { meta, body } = parseFrontmatter(content)
  const mode =
    inferStudyMode(meta.mode, meta.type, meta.track, meta.schedule, folderHint, title) ??
    'weekday'

  const sections: Record<'passage' | 'question' | 'rubric' | 'expressions' | 'other', string[]> = {
    passage: [],
    question: [],
    rubric: [],
    expressions: [],
    other: [],
  }

  let current: keyof typeof sections = 'other'
  let sawHeading = false
  for (const line of body.split('\n')) {
    const headingMatch = /^#{2,3}\s+(.+?)\s*$/.exec(line)
    if (headingMatch) {
      const classified = classifySection(headingMatch[1]!)
      if (classified) {
        current = classified
        sawHeading = true
        continue
      }
    }
    sections[current].push(line)
  }

  let passage = sections.passage.join('\n').trim()
  let question = sections.question.join('\n').trim() || (meta.question ?? meta.prompt ?? '').trim()
  const rubricText = sections.rubric.join('\n').trim() || (meta.rubric ?? '').trim()
  const keyExpressions = parseExpressions(sections.expressions.join('\n'))
  const otherText = sections.other.join('\n').trim()

  if (!passage && otherText) {
    if (!sawHeading && !question) {
      const paragraphs = otherText.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean)
      const qLineIdx = paragraphs.findIndex((p) => /^(?:q:|question:|prompt:|질문:)/i.test(p))
      if (qLineIdx >= 0) {
        question = paragraphs[qLineIdx]!.replace(/^(?:q:|question:|prompt:|질문:)\s*/i, '').trim()
        passage = paragraphs.filter((_, idx) => idx !== qLineIdx).join('\n\n')
      } else if (paragraphs.length > 1) {
        question = paragraphs[paragraphs.length - 1]!
        passage = paragraphs.slice(0, -1).join('\n\n')
      } else {
        passage = otherText
      }
    } else {
      passage = otherText
    }
  }

  const topic = (meta.topic ?? '').trim() || cleanTopicTitle(title)
  if (!question) {
    question = mode === 'weekend'
      ? `Write a structured essay responding to "${topic}".`
      : `Write a short paragraph summarizing your thoughts on "${topic}".`
  }

  const defaults = mode === 'weekend' ? WEEKEND_DEFAULT_WORDS : WEEKDAY_DEFAULT_WORDS
  const min = parseWordBound(meta.min_words ?? meta.minwords, defaults.min)
  const max = Math.max(min, parseWordBound(meta.max_words ?? meta.maxwords, defaults.max))

  return {
    noteId,
    title,
    topic,
    mode,
    passage,
    question,
    rubric: rubricText || (mode === 'weekend' ? WEEKEND_DEFAULT_RUBRIC : WEEKDAY_DEFAULT_RUBRIC),
    keyExpressions,
    targetWords: { min, max },
    updatedAt,
  }
}

export interface StudyPushContent {
  title: string
  body: string
  noteId: string
  url: string
}

export function buildStudyPushPayload(doc: EnglishStudyDocument, day: string): StudyPushContent {
  const modeLabel = doc.mode === 'weekend' ? '주말 에세이' : '오늘의 영어'
  const preview = doc.question.replace(/\s+/g, ' ').trim().slice(0, 180)
  const rangeLabel = `${doc.targetWords.min}–${doc.targetWords.max} words`
  return {
    title: `${modeLabel} · ${doc.topic}`,
    body: `${preview}\n(${rangeLabel}) 탭해서 바로 작성하고 AI 첨삭 받기`,
    noteId: doc.noteId,
    url: `/study/${doc.noteId}?day=${encodeURIComponent(day)}`,
  }
}

export async function loadStudyCandidates(
  db: D1Database,
  userId: string,
): Promise<StudyCandidateMeta[]> {
  const root = await db.prepare(
    `SELECT f.id, f.name FROM folders f
      WHERE ${folderAccessSql('f', '?1')} AND f.deleted_at IS NULL AND lower(f.name) = ?2
      ORDER BY f.position ASC LIMIT 1`,
  ).bind(userId, VOCAB_FOLDER_NAME_LOWER).first<{ id: string; name: string }>()
  if (!root) return []

  const { results: childFolders } = await db.prepare(
    `SELECT f.id, f.name FROM folders f
      WHERE f.parent_id = ?1 AND f.deleted_at IS NULL`,
  ).bind(root.id).all<{ id: string; name: string }>()

  const folderNames = new Map<string, string>([[root.id, root.name]])
  for (const child of childFolders) folderNames.set(child.id, child.name)
  const folderIds = [...folderNames.keys()]
  const placeholders = folderIds.map((_, i) => `?${i + 4}`).join(', ')

  const { results } = await db.prepare(
    `SELECT n.id, n.folder_id, n.title, n.excerpt, n.updated_at FROM notes n
      WHERE ${noteAccessSql('n', '?1')}
        AND n.deleted_at IS NULL
        AND n.is_archived = 0
        AND n.title != ?2
        AND n.title != ?3
        AND n.folder_id IN (${placeholders})
      ORDER BY n.title ASC, n.id ASC`,
  ).bind(userId, VOCAB_NOTE_TITLES[0], VOCAB_NOTE_TITLES[1], ...folderIds)
    .all<{ id: string; folder_id: string | null; title: string; excerpt: string; updated_at: number }>()

  return results.map((row) => ({
    id: row.id,
    folderId: row.folder_id,
    folderName: row.folder_id ? (folderNames.get(row.folder_id) ?? null) : null,
    title: row.title,
    excerpt: row.excerpt,
    updatedAt: row.updated_at,
  }))
}

export async function loadStudyDocumentById(
  db: D1Database,
  userId: string,
  noteId: string,
): Promise<EnglishStudyDocument | null> {
  const row = await db.prepare(
    `SELECT n.id, n.title, n.content, n.updated_at, f.name AS folder_name
       FROM notes n
       LEFT JOIN folders f ON f.id = n.folder_id AND f.deleted_at IS NULL
      WHERE n.id = ?1 AND ${noteAccessSql('n', '?2')} AND n.deleted_at IS NULL
      LIMIT 1`,
  ).bind(noteId, userId).first<{
    id: string
    title: string
    content: string
    updated_at: number
    folder_name: string | null
  }>()
  if (!row) return null
  return parseStudyDocument(row.id, row.title, row.content, row.updated_at, row.folder_name)
}

export async function selectStudyDocumentForDay(
  db: D1Database,
  userId: string,
  day: string,
): Promise<EnglishStudyDocument | null> {
  const candidates = await loadStudyCandidates(db, userId)
  if (candidates.length === 0) return null
  const targetMode = targetStudyModeForDay(day)
  const matching = candidates.filter((item) => {
    const inferred = inferStudyMode(item.folderName, item.title, item.excerpt)
    return inferred === targetMode
  })
  const pool = matching.length > 0 ? matching : candidates
  const chosen = pool[daysSinceStart(day) % pool.length]!
  return loadStudyDocumentById(db, userId, chosen.id)
}
