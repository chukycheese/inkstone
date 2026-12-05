import { Hono } from 'hono'
import { beforeEach, describe, expect, it } from 'vitest'
import type { AppBindings, Env } from '../src/worker/env'
import { SCHEMA_STATEMENTS } from '../src/worker/db/schema'
import { TAG_SELECT } from '../src/worker/db/tags'
import { errorResponse } from '../src/worker/lib/errors'
import { tagsRoutes } from '../src/worker/routes/tags'
import { SqliteD1 } from './helpers/sqlite-d1'

const USER = 'tag-owner'
const OTHER = 'tag-other'

let db: SqliteD1

function makeApp(env: Env): Hono<AppBindings> {
  const app = new Hono<AppBindings>()
  app.use('*', async (c, next) => {
    c.set('userId', USER)
    c.set('database', { ftsEnabled: true })
    c.env = env
    await next()
  })
  app.onError((err, c) => errorResponse(c, err))
  app.route('/api/tags', tagsRoutes)
  return app
}

async function listTags(): Promise<{ status: number; json: any }> {
  const app = makeApp({ DB: db } as Env)
  const res = await app.request('/api/tags', {}, undefined, {
    waitUntil() {},
    passThroughOnException() {},
  })
  const text = await res.text()
  return { status: res.status, json: text ? JSON.parse(text) : null }
}

function seedUser(id: string): void {
  db.db.prepare(
    `INSERT INTO users (id, username, password_hash, login, name, created_at, last_seen_at)
     VALUES (?, ?, 'x', ?, ?, 0, 0)`,
  ).run(id, id, id, id)
}

function seedTag(id: string, name: string, userId = USER): void {
  db.db.prepare(
    `INSERT INTO tags (id, user_id, name, created_at) VALUES (?, ?, ?, 0)`,
  ).run(id, userId, name)
}

function seedNote(
  id: string,
  userId = USER,
  options: { archived?: boolean; deleted?: boolean } = {},
): void {
  db.db.prepare(
    `INSERT INTO notes (
       id, user_id, title, content, excerpt, rev, content_hash,
       is_archived, created_at, updated_at, deleted_at
     ) VALUES (?, ?, ?, '', '', 1, '', ?, 0, 0, ?)`,
  ).run(id, userId, id, options.archived ? 1 : 0, options.deleted ? 1 : null)
}

function link(noteId: string, tagId: string): void {
  db.db.prepare(`INSERT INTO note_tags (note_id, tag_id) VALUES (?, ?)`).run(noteId, tagId)
}

beforeEach(() => {
  db = new SqliteD1()
  for (const statement of SCHEMA_STATEMENTS) db.exec(statement)
  seedUser(USER)
  seedUser(OTHER)

  seedTag('tag-alpha', 'alpha')
  seedTag('tag-beta', 'beta')
  seedTag('tag-empty', 'gamma')

  seedNote('note-active-1')
  seedNote('note-active-2')
  seedNote('note-archived', USER, { archived: true })
  seedNote('note-deleted', USER, { deleted: true })
  seedNote('note-other', OTHER)

  for (const note of ['note-active-1', 'note-active-2', 'note-archived', 'note-deleted', 'note-other']) {
    link(note, 'tag-alpha')
    link(note, 'tag-beta')
  }
})

describe('GET /api/tags', () => {
  it('returns visible note counts for the signed-in user only', async () => {
    const result = await listTags()

    expect(result.status).toBe(200)
    expect(result.json.tags).toEqual([
      { id: 'tag-alpha', name: 'alpha', color: null, count: 2, createdAt: 0 },
      { id: 'tag-beta', name: 'beta', color: null, count: 2, createdAt: 0 },
      { id: 'tag-empty', name: 'gamma', color: null, count: 0, createdAt: 0 },
    ])
  })

  it('uses note_tags as the outer loop instead of rescanning notes per tag', () => {
    const plan = db.db
      .prepare(`EXPLAIN QUERY PLAN SELECT ${TAG_SELECT} FROM tags t WHERE t.user_id = ?1`)
      .all(USER) as Array<{ detail: string }>
    const details = plan.map((row) => row.detail)

    expect(details.some((detail) =>
      detail.includes('SEARCH nt USING COVERING INDEX idx_note_tags_tag'),
    )).toBe(true)
    expect(details.some((detail) => detail.includes('idx_notes_user_updated'))).toBe(false)
  })
})
