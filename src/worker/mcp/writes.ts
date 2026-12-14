import { LIMITS } from '@shared/constants'
import { countText, deriveExcerpt, deriveTitle } from '@shared/markdown-utils'
import { truncateText, utf8ByteLength } from '@shared/text-utils'
import type { Note } from '@shared/types'
import { NOTE_COLUMNS_FULL, toNote, type NoteRow } from '../db/rows'
import { FTS_NOTE_MATCH_SQL } from '../db/fts'
import { buildNoteDerivedStatements, LINK_TARGET_SUBQUERY } from '../db/writes'
import type { Env } from '../env'
import { sha256Hex } from '../lib/encoding'
import { ApiError } from '../lib/errors'
import { deterministicId, isValidId, newId } from '../lib/id'
import { broadcastUserCursor } from '../lib/notify'
import { assertContentSize } from '../lib/request'
import { embedTextUnchanged, enqueueNoteIndex } from './ai-search'
import { runIdempotent } from './operations'
import { noteAccessSql, noteWriteAccessSql } from '../db/shared'
import { buildOutline } from './retrieval'

export type NoteEditOperation = 'replace' | 'replace_section' | 'append' | 'prepend' | 'replace_all'

export interface McpWriteContext {
  env: Env
  userId: string
  ftsEnabled: boolean
  executionCtx: ExecutionContext
}

export async function createMcpNote(
  context: McpWriteContext,
  input: {
    operationId: string
    noteId?: string
    title?: string
    content?: string
    folderId?: string | null
  },
): Promise<Note> {
  const id = input.noteId ?? newId()
  if (!isValidId(id)) throw ApiError.badRequest('note_id must be a valid Inkstone note id')
  return runIdempotent({
    db: context.env.DB,
    userId: context.userId,
    operationId: input.operationId,
    tool: 'create_note',
    request: input,
    recovery: { noteId: id },
    recover: async (recovery) => {
      const noteId = typeof recovery?.noteId === 'string' ? recovery.noteId : ''
      return noteId ? loadNoteOrNull(context.env.DB, context.userId, noteId) : null
    },
    execute: async () => {
      const content = input.content ?? ''
      assertContentSize(content)
      const title = resolveTitle(input.title ?? deriveTitle(content))
      const folderId = await resolveFolderId(context.env.DB, context.userId, input.folderId ?? null)
      const collision = await context.env.DB.prepare(`SELECT user_id FROM notes WHERE id = ?1`)
        .bind(id)
        .first<{ user_id: string }>()
      if (collision) throw ApiError.conflict('This note id is already in use')
      return insertNewNote(context, { id, folderId, title, content })
    },
  })
}

export type UpsertMcpNoteAction = 'created' | 'updated' | 'unchanged'

export interface UpsertMcpNoteResult {
  note: Note
  action: UpsertMcpNoteAction
  folderId: string | null
}

export async function upsertMcpNote(
  context: McpWriteContext,
  input: {
    operationId: string
    noteId?: string
    syncKey?: string
    title?: string
    content: string
    folderId?: string | null
    folderPath?: string | null
  },
): Promise<UpsertMcpNoteResult> {
  if (input.noteId !== undefined && !isValidId(input.noteId)) {
    throw ApiError.badRequest('note_id must be a valid Inkstone note id')
  }
  return runIdempotent({
    db: context.env.DB,
    userId: context.userId,
    operationId: input.operationId,
    tool: 'upsert_note',
    request: input,
    execute: async () => {
      assertContentSize(input.content)
      const title = resolveTitle(input.title ?? deriveTitle(input.content))
      const hash = await sha256Hex(input.content)
      const folderId = input.folderPath
        ? await ensureFolderPath(context, input.folderPath)
        : await resolveFolderId(context.env.DB, context.userId, input.folderId ?? null)

      const targetId = input.noteId
        ?? (input.syncKey
          ? await deterministicId(`note:${context.userId}:${input.syncKey.trim().toLowerCase()}`)
          : await deterministicId(`note:${context.userId}:${folderId ?? 'root'}:${title.toLowerCase()}`))

      const byId = await context.env.DB.prepare(
        `SELECT ${NOTE_COLUMNS_FULL} FROM notes n WHERE n.id = ?1 AND n.user_id = ?2`,
      ).bind(targetId, context.userId).first<NoteRow>()

      if (byId) {
        let activeRow = byId
        if (activeRow.deleted_at !== null) {
          const restoredAt = Math.max(Date.now(), activeRow.updated_at + 1)
          const nextRev = activeRow.rev + 1
          await context.env.DB.prepare(
            `UPDATE notes SET deleted_at = NULL, updated_at = ?1, rev = ?2
              WHERE id = ?3 AND user_id = ?4 AND rev = ?5 AND deleted_at IS NOT NULL`,
          ).bind(restoredAt, nextRev, activeRow.id, context.userId, activeRow.rev).run()
          activeRow = await loadOwnedNoteRow(context.env.DB, context.userId, activeRow.id)
        }
        if (
          activeRow.content_hash === hash
          && activeRow.title === title
          && activeRow.folder_id === folderId
        ) {
          return { note: toNote(activeRow), action: 'unchanged' as const, folderId }
        }
        const updated = await patchNote(context, activeRow, { title, content: input.content, folderId })
        return { note: updated, action: 'updated' as const, folderId }
      }

      const collision = await context.env.DB.prepare(`SELECT user_id FROM notes WHERE id = ?1`)
        .bind(targetId)
        .first<{ user_id: string }>()
      if (collision) throw ApiError.conflict('This note id is already in use')

      const byTitle = await context.env.DB.prepare(
        `SELECT ${NOTE_COLUMNS_FULL} FROM notes n
          WHERE n.user_id = ?1 AND n.folder_id IS ?2 AND lower(n.title) = lower(?3) AND n.deleted_at IS NULL
          ORDER BY n.updated_at DESC LIMIT 1`,
      ).bind(context.userId, folderId, title).first<NoteRow>()

      if (byTitle) {
        if (
          byTitle.content_hash === hash
          && byTitle.title === title
          && byTitle.folder_id === folderId
        ) {
          return { note: toNote(byTitle), action: 'unchanged' as const, folderId }
        }
        const updated = await patchNote(context, byTitle, { title, content: input.content, folderId })
        return { note: updated, action: 'updated' as const, folderId }
      }

      const note = await insertNewNote(context, {
        id: targetId,
        folderId,
        title,
        content: input.content,
      })
      return { note, action: 'created' as const, folderId }
    },
  })
}

async function insertNewNote(
  context: McpWriteContext,
  input: { id: string; folderId: string | null; title: string; content: string },
): Promise<Note> {
  const now = Date.now()
  const excerpt = deriveExcerpt(input.content)
  const { words, chars } = countText(input.content)
  const hash = await sha256Hex(input.content)
  const insert = context.env.DB.prepare(
    `INSERT INTO notes (id, user_id, folder_id, title, content, excerpt, rev, word_count, char_count,
       is_pinned, is_starred, is_archived, position, content_hash, created_at, updated_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, 1, ?7, ?8, 0, 0, 0, ?9, ?10, ?11, ?11)`,
  ).bind(
    input.id,
    context.userId,
    input.folderId,
    input.title,
    input.content,
    excerpt,
    words,
    chars,
    now,
    hash,
    now,
  )
  const derived = buildNoteDerivedStatements({
    db: context.env.DB,
    userId: context.userId,
    noteId: input.id,
    title: input.title,
    content: input.content,
    ftsEnabled: context.ftsEnabled,
    expectedRev: 1,
    expectedContentHash: hash,
    expectedTitle: input.title,
    expectedUpdatedAt: now,
  }).statements
  const change = context.env.DB.prepare(
    `INSERT INTO changes (user_id, entity, entity_id, op, at)
     SELECT ?1, 'note', ?2, 'upsert', ?3
      WHERE EXISTS (SELECT 1 FROM notes
        WHERE id = ?2 AND user_id = ?1 AND rev = 1 AND content_hash = ?4)`,
  ).bind(context.userId, input.id, now, hash)
  await context.env.DB.batch([insert, ...derived, change])
  const note = await loadNote(context.env.DB, context.userId, input.id)
  await enqueueNoteIndex(context.env.DB, context.userId, input.id, 'embed')
  await afterMutation(context)
  return note
}

export async function ensureFolderPath(
  context: McpWriteContext,
  folderPath: string,
): Promise<string | null> {
  const segments = folderPath
    .split('/')
    .map((segment) => segment.trim())
    .filter(Boolean)
  if (!segments.length) return null
  if (segments.length > LIMITS.folderDepthMax) {
    throw ApiError.badRequest(`Folder nesting cannot exceed ${LIMITS.folderDepthMax} levels`)
  }

  let parentId: string | null = null
  for (const name of segments) {
    if (name.length > LIMITS.folderNameMaxLength) {
      throw ApiError.badRequest('Folder name is too long')
    }
    const existing: { id: string } | null = await context.env.DB.prepare(
      `SELECT id FROM folders
        WHERE user_id = ?1 AND parent_id IS ?2 AND lower(name) = lower(?3) AND deleted_at IS NULL
        LIMIT 1`,
    ).bind(context.userId, parentId, name).first<{ id: string }>()
    if (existing) {
      parentId = existing.id
      continue
    }

    const id = newId()
    const now = Date.now()
    const inserted = await context.env.DB.prepare(
      `INSERT INTO folders (id, user_id, parent_id, name, icon, color, position, created_at, updated_at)
       SELECT ?1, ?2, ?3, ?4, NULL, NULL,
         COALESCE(MAX(position), 0) + 1000, ?5, ?5 FROM folders
        WHERE user_id = ?2 AND parent_id IS ?3 AND deleted_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM folders
            WHERE user_id = ?2 AND parent_id IS ?3 AND lower(name) = lower(?4) AND deleted_at IS NULL)`,
    ).bind(id, context.userId, parentId, name, now).run()

    if (inserted.meta.changes) {
      await context.env.DB.prepare(
        `INSERT INTO changes (user_id, entity, entity_id, op, at) VALUES (?1, 'folder', ?2, 'upsert', ?3)`,
      ).bind(context.userId, id, now).run()
      await afterMutation(context)
      parentId = id
    } else {
      const winner: { id: string } | null = await context.env.DB.prepare(
        `SELECT id FROM folders
          WHERE user_id = ?1 AND parent_id IS ?2 AND lower(name) = lower(?3) AND deleted_at IS NULL
          LIMIT 1`,
      ).bind(context.userId, parentId, name).first<{ id: string }>()
      if (!winner) throw ApiError.conflict('Failed to resolve target folder')
      parentId = winner.id
    }
  }
  return parentId
}

export async function editMcpNote(
  context: McpWriteContext,
  input: {
    operationId: string
    noteId: string
    expectedRev: number
    operation: NoteEditOperation
    text: string
    oldText?: string
    section?: string
    title?: string
  },
): Promise<Note> {
  return runIdempotent({
    db: context.env.DB,
    userId: context.userId,
    operationId: input.operationId,
    tool: 'edit_note',
    request: input,
    recovery: { noteId: input.noteId, expectedRev: input.expectedRev },
    execute: async () => {

      const current = await loadNoteRow(context.env.DB, context.userId, input.noteId)
      assertExpectedRevision(current, input.expectedRev)
      if (current.deleted_at !== null) throw ApiError.notFound('The note is in the trash')
      await assertNoteWriteAccess(context.env.DB, context.userId, input.noteId)
      const content = applyEdit(current.content, input)
      return patchNote(context, current, {
        content,
        ...(input.title !== undefined ? { title: input.title } : {}),
      })
    },
  })
}

export async function organizeMcpNote(
  context: McpWriteContext,
  input: {
    operationId: string
    noteId: string
    expectedRev: number
    folderId?: string | null
    starred?: boolean
    archived?: boolean
    pinned?: boolean
  },
): Promise<Note> {
  return runIdempotent({
    db: context.env.DB,
    userId: context.userId,
    operationId: input.operationId,
    tool: 'organize_note',
    request: input,
    recovery: { noteId: input.noteId, expectedRev: input.expectedRev },
    execute: async () => {
      const current = await loadNoteRow(context.env.DB, context.userId, input.noteId)
      assertExpectedRevision(current, input.expectedRev)
      if (current.deleted_at !== null) throw ApiError.notFound('The note is in the trash')
      await assertNoteWriteAccess(context.env.DB, context.userId, input.noteId)

      if (Object.prototype.hasOwnProperty.call(input, 'folderId') && current.user_id !== context.userId) {
        throw ApiError.forbidden('Shared grantees cannot move notes between folders')
      }
      return patchNote(context, current, {
        ...(Object.prototype.hasOwnProperty.call(input, 'folderId') ? { folderId: input.folderId } : {}),
        ...(input.starred !== undefined ? { isStarred: input.starred } : {}),
        ...(input.archived !== undefined ? { isArchived: input.archived } : {}),
        ...(input.pinned !== undefined ? { isPinned: input.pinned } : {}),
      })
    },
  })
}

export async function trashMcpNote(
  context: McpWriteContext,
  input: { operationId: string; noteId: string; expectedRev: number },
): Promise<Note> {
  return runIdempotent({
    db: context.env.DB,
    userId: context.userId,
    operationId: input.operationId,
    tool: 'trash_note',
    request: input,
    recovery: { noteId: input.noteId, expectedRev: input.expectedRev },
    execute: async () => {

      const row = await loadOwnedNoteRow(context.env.DB, context.userId, input.noteId)
      assertExpectedRevision(row, input.expectedRev)
      if (row.deleted_at !== null) throw ApiError.notFound('The note is already in the trash')
      const now = Math.max(Date.now(), row.updated_at + 1)
      const nextRev = row.rev + 1
      const guard = `EXISTS (SELECT 1 FROM notes
        WHERE id = ?1 AND user_id = ?2 AND rev = ?3 AND deleted_at IS NOT NULL)`
      const statements: D1PreparedStatement[] = [
        context.env.DB.prepare(
          `UPDATE notes SET deleted_at = ?1, updated_at = ?1, rev = ?2
            WHERE id = ?3 AND user_id = ?4 AND rev = ?5 AND deleted_at IS NULL`,
        ).bind(now, nextRev, row.id, context.userId, row.rev),
        context.env.DB.prepare(
          `DELETE FROM links WHERE source_note_id = ?1 AND ${shiftSqlPlaceholders(guard, 1)}`,
        ).bind(row.id, row.id, context.userId, nextRev),
        context.env.DB.prepare(
          `UPDATE links SET target_note_id = ${LINK_TARGET_SUBQUERY}
            WHERE target_note_id = ?1 AND user_id = ?2 AND ${shiftSqlPlaceholders(guard, 2)}`,
        ).bind(row.id, context.userId, row.id, context.userId, nextRev),
      ]
      if (context.ftsEnabled) {
        statements.push(
          context.env.DB.prepare(
            `DELETE FROM notes_fts WHERE ${FTS_NOTE_MATCH_SQL} AND note_id = ?1 AND ${shiftSqlPlaceholders(guard, 1)}`,
          ).bind(row.id, row.id, context.userId, nextRev),
        )
      }
      statements.push(
        context.env.DB.prepare(
          `INSERT INTO changes (user_id, entity, entity_id, op, at)
           SELECT ?1, 'note', ?2, 'upsert', ?3 WHERE ${shiftSqlPlaceholders(guard, 3)}`,
        ).bind(context.userId, row.id, now, row.id, context.userId, nextRev),
      )
      const [updated] = await context.env.DB.batch(statements)
      if (!updated?.meta.changes) {
        throw ApiError.conflict('This note was modified elsewhere', {
          server: await loadNote(context.env.DB, context.userId, row.id),
        })
      }
      const note = await loadNote(context.env.DB, context.userId, row.id)
      await afterMutation(context)
      return note
    },
  })
}

export async function restoreMcpNote(
  context: McpWriteContext,
  input: { operationId: string; noteId: string; expectedRev: number },
): Promise<Note> {
  return runIdempotent({
    db: context.env.DB,
    userId: context.userId,
    operationId: input.operationId,
    tool: 'restore_note',
    request: input,
    recovery: { noteId: input.noteId, expectedRev: input.expectedRev },
    execute: async () => {

      const row = await loadOwnedNoteRow(context.env.DB, context.userId, input.noteId)
      assertExpectedRevision(row, input.expectedRev)
      if (row.deleted_at === null) throw ApiError.badRequest('The note is not in the trash')
      const now = Math.max(Date.now(), row.updated_at + 1)
      const nextRev = row.rev + 1
      const update = context.env.DB.prepare(
        `UPDATE notes SET deleted_at = NULL, updated_at = ?1, rev = ?2
          WHERE id = ?3 AND user_id = ?4 AND rev = ?5 AND deleted_at IS NOT NULL`,
      ).bind(now, nextRev, row.id, context.userId, row.rev)
      const derived = buildNoteDerivedStatements({
        db: context.env.DB,
        userId: context.userId,
        noteId: row.id,
        title: row.title,
        content: row.content,
        ftsEnabled: context.ftsEnabled,
        expectedRev: nextRev,
        expectedContentHash: row.content_hash,
        expectedTitle: row.title,
        expectedUpdatedAt: now,
      }).statements
      const change = context.env.DB.prepare(
        `INSERT INTO changes (user_id, entity, entity_id, op, at)
         SELECT ?1, 'note', ?2, 'upsert', ?3
          WHERE EXISTS (SELECT 1 FROM notes
            WHERE id = ?2 AND user_id = ?1 AND rev = ?4 AND deleted_at IS NULL)`,
      ).bind(context.userId, row.id, now, nextRev)
      const [updated] = await context.env.DB.batch([update, ...derived, change])
      if (!updated?.meta.changes) {
        throw ApiError.conflict('This note was modified elsewhere', {
          server: await loadNote(context.env.DB, context.userId, row.id),
        })
      }
      const note = await loadNote(context.env.DB, context.userId, row.id)
      await enqueueNoteIndex(context.env.DB, context.userId, row.id, 'embed')
      await afterMutation(context)
      return note
    },
  })
}

async function patchNote(
  context: McpWriteContext,
  row: NoteRow,
  patch: {
    title?: string
    content?: string
    folderId?: string | null
    isPinned?: boolean
    isStarred?: boolean
    isArchived?: boolean
  },
): Promise<Note> {
  const now = Math.max(Date.now(), row.updated_at + 1)
  const sets: string[] = []
  const binds: unknown[] = []
  let contentChanged = false
  let newTitle = row.title
  let newContent = row.content
  let newHash = row.content_hash

  if (patch.content !== undefined && patch.content !== row.content) {
    assertContentSize(patch.content)
    const hash = await sha256Hex(patch.content)
    if (hash !== row.content_hash) {
      contentChanged = true
      newHash = hash
      newContent = patch.content
      newTitle = patch.title === undefined ? row.title : resolveTitle(patch.title)
      const { words, chars } = countText(patch.content)
      push(sets, binds, 'content', patch.content)
      push(sets, binds, 'content_hash', hash)
      push(sets, binds, 'title', newTitle)
      push(sets, binds, 'excerpt', deriveExcerpt(patch.content))
      push(sets, binds, 'word_count', words)
      push(sets, binds, 'char_count', chars)
    }
  } else if (patch.title !== undefined && resolveTitle(patch.title) !== row.title) {
    newTitle = resolveTitle(patch.title)
    push(sets, binds, 'title', newTitle)
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'folderId') && patch.folderId !== row.folder_id) {
    push(sets, binds, 'folder_id', await resolveFolderId(context.env.DB, row.user_id, patch.folderId))
  }
  if (patch.isPinned !== undefined && Number(patch.isPinned) !== row.is_pinned) push(sets, binds, 'is_pinned', patch.isPinned ? 1 : 0)
  if (patch.isStarred !== undefined && Number(patch.isStarred) !== row.is_starred) push(sets, binds, 'is_starred', patch.isStarred ? 1 : 0)
  if (patch.isArchived !== undefined && Number(patch.isArchived) !== row.is_archived) push(sets, binds, 'is_archived', patch.isArchived ? 1 : 0)
  if (!sets.length) return toNote(row)



  const noteUserId = row.user_id
  push(sets, binds, 'updated_at', now)
  const nextRev = row.rev + 1
  push(sets, binds, 'rev', nextRev)
  binds.push(row.id, noteUserId, row.rev)
  const update = context.env.DB.prepare(
    `UPDATE notes SET ${sets.join(', ')}
      WHERE id = ?${binds.length - 2} AND user_id = ?${binds.length - 1} AND rev = ?${binds.length}`,
  ).bind(...binds)
  const mutationGuard = `EXISTS (SELECT 1 FROM notes
    WHERE id = ?1 AND user_id = ?2 AND rev = ?3
      AND content_hash = ?4 AND title = ?5 AND updated_at = ?6)`
  const mutationValues = [row.id, noteUserId, nextRev, newHash, newTitle, now] as const
  const statements: D1PreparedStatement[] = [update]

  if (contentChanged && row.content) {
    statements.push(
      context.env.DB.prepare(
        `INSERT INTO note_versions (id, note_id, user_id, title, content, size, created_at)
         SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7
          WHERE ${shiftSqlPlaceholders(mutationGuard, 7)}`,
      ).bind(
        newId(), row.id, noteUserId, row.title, row.content,
        utf8ByteLength(row.content), now, ...mutationValues,
      ),
      context.env.DB.prepare(
        `DELETE FROM note_versions WHERE note_id = ?1
           AND ${shiftSqlPlaceholders(mutationGuard, 1)}
           AND id IN (
             SELECT id FROM note_versions WHERE note_id = ?1 ORDER BY created_at DESC, id DESC LIMIT -1 OFFSET ?8)`,
      ).bind(row.id, ...mutationValues, LIMITS.versionsPerNote),
    )
  }

  if (contentChanged || newTitle !== row.title) {
    statements.push(...buildNoteDerivedStatements({
      db: context.env.DB,
      userId: noteUserId,
      noteId: row.id,
      title: newTitle,
      content: newContent,
      ftsEnabled: context.ftsEnabled,
      previousContent: row.content,
      titleChanged: newTitle !== row.title,
      previousTitle: row.title,
      expectedRev: nextRev,
      expectedContentHash: newHash,
      expectedTitle: newTitle,
      expectedUpdatedAt: now,
    }).statements)
    if (contentChanged) {
      statements.push(
        context.env.DB.prepare(
          `DELETE FROM tags WHERE user_id = ?1 AND is_manual = 0
             AND ${shiftSqlPlaceholders(mutationGuard, 1)}
             AND NOT EXISTS (SELECT 1 FROM note_tags WHERE tag_id = tags.id)`,
        ).bind(noteUserId, ...mutationValues),
      )
    }
  }
  statements.push(
    context.env.DB.prepare(
      `INSERT INTO changes (user_id, entity, entity_id, op, at)
       SELECT ?1, 'note', ?2, 'upsert', ?3
        WHERE ${shiftSqlPlaceholders(mutationGuard, 3)}`,
    ).bind(noteUserId, row.id, now, ...mutationValues),
  )
  const [updated] = await context.env.DB.batch(statements)
  if (!updated?.meta.changes) {
    throw ApiError.conflict('This note was modified elsewhere', {
      server: await loadNote(context.env.DB, context.userId, row.id),
    })
  }
  const note = await loadNote(context.env.DB, context.userId, row.id)
  if ((contentChanged || newTitle !== row.title) &&
    !embedTextUnchanged(
      { title: row.title, content: row.content },
      { title: newTitle, content: newContent },
    )) {
    await enqueueNoteIndex(context.env.DB, noteUserId, row.id, 'embed')
  }
  await afterMutation(context)
  return note
}

function applyEdit(
  content: string,
  input: { operation: NoteEditOperation; text: string; oldText?: string; section?: string },
): string {
  if (input.operation === 'replace_all') return input.text
  if (input.operation === 'append') {
    if (!content) return input.text
    return `${content.replace(/\s*$/, '')}\n\n${input.text}`
  }
  if (input.operation === 'prepend') {
    if (!content) return input.text
    return `${input.text}\n\n${content.replace(/^\s*/, '')}`
  }
  if (input.operation === 'replace') {
    const oldText = input.oldText ?? ''
    if (!oldText) throw ApiError.badRequest('old_text is required for replace')
    const first = content.indexOf(oldText)
    if (first < 0) throw ApiError.conflict('old_text was not found; read the current note and retry')
    if (content.indexOf(oldText, first + oldText.length) >= 0) {
      throw ApiError.conflict('old_text occurs more than once; provide a larger unique passage')
    }
    return `${content.slice(0, first)}${input.text}${content.slice(first + oldText.length)}`
  }

  const section = input.section?.trim().toLowerCase()
  if (!section) throw ApiError.badRequest('section is required for replace_section')
  const outline = buildOutline(content)
  const index = outline.findIndex((item) => item.slug === section || item.title.toLowerCase() === section)
  if (index < 0) throw ApiError.notFound(`Section not found: ${input.section}`)
  const heading = outline[index]!
  const offsets = lineOffsets(content)
  const headingEnd = offsets[heading.line] ?? content.length
  const next = outline.slice(index + 1).find((item) => item.level <= heading.level)
  const sectionEnd = next ? (offsets[next.line - 1] ?? content.length) : content.length
  const replacement = input.text.trim()
  const middle = replacement ? `${replacement}\n\n` : ''
  return `${content.slice(0, headingEnd)}${middle}${content.slice(sectionEnd)}`
}

async function afterMutation(context: McpWriteContext): Promise<void> {
  await broadcastUserCursor(
    context.env,
    context.userId,
    null,
    undefined,
    (task) => context.executionCtx.waitUntil(task),
  )
}

async function loadNote(db: D1Database, userId: string, id: string): Promise<Note> {
  return toNote(await loadNoteRow(db, userId, id))
}

async function loadNoteOrNull(db: D1Database, userId: string, id: string): Promise<Note | null> {
  const row = await db.prepare(
    `SELECT ${NOTE_COLUMNS_FULL} FROM notes n WHERE n.id = ?1 AND n.user_id = ?2`,
  ).bind(id, userId).first<NoteRow>()
  return row ? toNote(row) : null
}

async function loadNoteRow(db: D1Database, userId: string, id: string): Promise<NoteRow> {
  const row = await db.prepare(
    `SELECT ${NOTE_COLUMNS_FULL} FROM notes n WHERE n.id = ?1 AND ${noteAccessSql('n', '?2')}`,
  ).bind(id, userId).first<NoteRow>()
  if (!row) throw ApiError.notFound('Note not found')
  return row
}

async function loadOwnedNoteRow(db: D1Database, userId: string, id: string): Promise<NoteRow> {
  const row = await db.prepare(
    `SELECT ${NOTE_COLUMNS_FULL} FROM notes n WHERE n.id = ?1 AND n.user_id = ?2`,
  ).bind(id, userId).first<NoteRow>()
  if (!row) throw ApiError.notFound('Note not found')
  return row
}


async function assertNoteWriteAccess(db: D1Database, userId: string, noteId: string): Promise<void> {
  const row = await db.prepare(
    `SELECT 1 AS ok FROM notes n WHERE n.id = ?1 AND ${noteWriteAccessSql('n', '?2')}`,
  ).bind(noteId, userId).first<{ ok: number }>()
  if (!row) throw ApiError.forbidden('You have read-only access to this shared note')
}

function assertExpectedRevision(row: NoteRow, expectedRev: number): void {
  if (!Number.isInteger(expectedRev) || expectedRev < 1) {
    throw ApiError.badRequest('expected_rev must be a positive integer')
  }
  if (row.rev !== expectedRev) {
    throw ApiError.conflict('This note was modified elsewhere', { server: toNote(row) })
  }
}

async function resolveFolderId(
  db: D1Database,
  userId: string,
  folderId: string | null | undefined,
): Promise<string | null> {
  if (!folderId) return null
  const row = await db.prepare(
    `SELECT id FROM folders WHERE id = ?1 AND user_id = ?2 AND deleted_at IS NULL`,
  ).bind(folderId, userId).first<{ id: string }>()
  if (!row) throw ApiError.badRequest('Folder not found')
  return row.id
}

function resolveTitle(value: string): string {
  return truncateText(value.trim(), LIMITS.titleMaxLength)
}

function push(sets: string[], binds: unknown[], column: string, value: unknown): void {
  binds.push(value)
  sets.push(`${column} = ?${binds.length}`)
}

function shiftSqlPlaceholders(sql: string, offset: number): string {
  return sql.replace(/\?(\d+)/g, (_match, value: string) => `?${Number(value) + offset}`)
}

function lineOffsets(content: string): number[] {
  const offsets = [0]
  for (let index = 0; index < content.length; index++) {
    if (content[index] === '\n') offsets.push(index + 1)
  }
  return offsets
}
