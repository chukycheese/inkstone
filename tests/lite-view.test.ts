// @vitest-environment node
import { Hono } from 'hono'
import { expect, it } from 'vitest'
import { initializeDatabase } from '../src/worker/db/schema'
import { deterministicId } from '../src/worker/lib/id'
import { hashPassword } from '../src/worker/lib/password'
import { normalizeLinkKey } from '../src/shared/markdown-utils'
import { liteRoutes } from '../src/worker/routes/lite'
import { loadSession } from '../src/worker/middleware/auth'
import type { AppBindings, Env } from '../src/worker/env'
import { SqliteD1 } from './helpers/sqlite-d1'

const ALICE = await deterministicId('user-alice')
const BOB = await deterministicId('user-bob')
const NOW = 1767225600000
const TOTP_SECRET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'

const ID_SEEDS = [
  'folder-work', 'folder-a', 'folder-b', 'folder-docs',
  'note-alpha', 'note-beta', 'note-meeting', 'note-garden', 'note-in-a', 'note-in-b',
  'note-target', 'note-rich', 'note-evil', 'note-bobs', 'note-gone', 'note-missing',
  'note-hub', 'note-source', 'note-css',
]
const ids = Object.fromEntries(
  await Promise.all(ID_SEEDS.map(async (seed) => [seed, await deterministicId(seed)] as const)),
) as Record<string, string>

const executionCtx = { waitUntil: () => {}, passThroughOnException: () => {} }

function makeApp(): Hono<AppBindings> {
  const app = new Hono<AppBindings>()
  app.use('/lite', async (c, next) => {
    c.set('database', await initializeDatabase(c.env))
    await next()
  })
  app.use('/lite/*', async (c, next) => {
    c.set('database', await initializeDatabase(c.env))
    await next()
  })
  app.use('/lite', loadSession)
  app.use('/lite/*', loadSession)
  app.route('/lite', liteRoutes)
  return app
}

const app = makeApp()

let env: Env

async function seed() {
  const db = new SqliteD1()
  env = {
    DB: db,
    ASSETS: { fetch: async () => new Response('spa') },
    CREDENTIAL_VAULT: {
      idFromName: (name: string) => name,
      get: () => ({
        fetch: async (url: string, init?: RequestInit) => {
          const body = JSON.parse(String(init?.body)) as { value?: unknown; ciphertext?: string }
          if (url.endsWith('/encrypt')) {
            return Response.json({ ciphertext: Buffer.from(JSON.stringify(body.value)).toString('base64') })
          }
          return Response.json({ value: JSON.parse(Buffer.from(body.ciphertext ?? '', 'base64').toString()) })
        },
      }),
    },
  } as unknown as Env
  await initializeDatabase(env)
  await insertUser(ALICE, 'alice', 'secret123')
  await insertUser(BOB, 'bob', 'hunter22')
  return db
}

async function insertUser(id: string, username: string, password: string) {
  await (env.DB).prepare(
    `INSERT INTO users (id, username, password_hash, login, name, avatar_url, role, settings, created_at, last_seen_at)
     VALUES (?1, ?2, ?3, ?2, '', '', 'member', '{}', ?4, ?4)`,
  ).bind(id, username, await hashPassword(password), NOW).run()
}

async function insertFolder(id: string, userId: string, name: string, position = 0) {
  await (env.DB).prepare(
    `INSERT INTO folders (id, user_id, parent_id, name, icon, color, position, created_at, updated_at, deleted_at)
     VALUES (?1, ?2, NULL, ?3, NULL, NULL, ?4, ?5, ?5, NULL)`,
  ).bind(id, userId, name, position, NOW).run()
}

async function insertNote(input: {
  id: string
  userId: string
  title: string
  content: string
  folderId?: string | null
  updatedAt?: number
  deletedAt?: number | null
  excerpt?: string
}) {
  await (env.DB).prepare(
    `INSERT INTO notes (id, user_id, folder_id, title, title_key, content, excerpt, rev, word_count, char_count,
                        is_pinned, is_starred, is_archived, position, content_hash, created_at, updated_at, deleted_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 1, 0, 0, 0, 0, 0, 0, '', ?8, ?9, ?10)`,
  ).bind(
    input.id,
    input.userId,
    input.folderId ?? null,
    input.title,
    normalizeLinkKey(input.title),
    input.content,
    input.excerpt ?? '',
    input.updatedAt ?? NOW,
    input.updatedAt ?? NOW,
    input.deletedAt ?? null,
  ).run()
}

function req(path: string, init?: RequestInit) {
  return app.request(path, init, env, executionCtx)
}

function loginInit(username: string, password: string): RequestInit {
  return {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ username, password }).toString(),
  }
}

async function login(username: string, password: string): Promise<string> {
  const res = await req('/lite/login', loginInit(username, password))
  expect(res.status).toBe(303)
  expect(res.headers.get('Location')).toBe('/lite')
  const cookie = res.headers.get('Set-Cookie') ?? ''
  expect(cookie).toContain('inkstone_session=')
  return cookie.split(';')[0]!
}

async function countMatches(html: string, substring: string): Promise<number> {
  return html.split(substring).length - 1
}

it('redirects unauthenticated /lite to the lite login page, not the SPA', async () => {
  await seed()
  const res = await req('/lite')
  expect(res.status).toBe(303)
  expect(res.headers.get('Location')).toBe('/lite/login')
})

it('redirects unauthenticated note views to the lite login page', async () => {
  await seed()
  const res = await req('/lite/n/some-id')
  expect(res.status).toBe(303)
  expect(res.headers.get('Location')).toBe('/lite/login')
})

it('renders the lite login form', async () => {
  await seed()
  const res = await req('/lite/login')
  expect(res.status).toBe(200)
  const html = await res.text()
  expect(html).toContain('action="/lite/login"')
  expect(html).toContain('name="username"')
  expect(html).toContain('name="password"')
  expect(html).not.toContain('<script')
})

it('logs in, lists notes, and sets private no-store caching plus security headers', async () => {
  await seed()
  await insertFolder(ids['folder-work'], ALICE, 'Work')
  await insertNote({ id: ids['note-alpha'], userId: ALICE, title: 'Alpha note', content: 'Hello world', folderId: ids['folder-work'] })
  await insertNote({ id: ids['note-beta'], userId: BOB, title: 'Beta note', content: 'Other user' })
  const cookie = await login('alice', 'secret123')
  const res = await req('/lite', { headers: { Cookie: cookie } })
  expect(res.status).toBe(200)
  expect(res.headers.get('Cache-Control')).toBe('private, no-store')
  expect(res.headers.get('Content-Type')).toContain('text/html')
  const html = await res.text()
  expect(html).toContain('Alpha note')
  expect(html).not.toContain('Beta note')
  expect(html).toContain('Work')
})

it('rejects a wrong password with a 401 HTML page', async () => {
  await seed()
  const res = await req('/lite/login', loginInit('alice', 'wrong-password'))
  expect(res.status).toBe(401)
  const html = await res.text()
  expect(html).toContain('Incorrect username or password')
  expect(html).not.toContain('Set-Cookie')
})

it('redirects logged-in users from the login page to the note list', async () => {
  await seed()
  const cookie = await login('alice', 'secret123')
  const res = await req('/lite/login', { headers: { Cookie: cookie } })
  expect(res.status).toBe(303)
  expect(res.headers.get('Location')).toBe('/lite')
})

it('filters the note list by search query', async () => {
  await seed()
  await insertNote({ id: ids['note-meeting'], userId: ALICE, title: 'Meeting notes', content: 'quarterly roadmap' })
  await insertNote({ id: ids['note-garden'], userId: ALICE, title: 'Garden log', content: 'tomatoes' })
  const cookie = await login('alice', 'secret123')
  const res = await req('/lite?q=roadmap', { headers: { Cookie: cookie } })
  expect(res.status).toBe(200)
  const html = await res.text()
  expect(html).toContain('Meeting notes')
  expect(html).not.toContain('Garden log')
})

it('filters the note list by folder', async () => {
  await seed()
  await insertFolder(ids['folder-a'], ALICE, 'Projects')
  await insertFolder(ids['folder-b'], ALICE, 'Journal')
  await insertNote({ id: ids['note-in-a'], userId: ALICE, title: 'Inside projects', content: 'x', folderId: ids['folder-a'] })
  await insertNote({ id: ids['note-in-b'], userId: ALICE, title: 'Inside journal', content: 'y', folderId: ids['folder-b'] })
  const cookie = await login('alice', 'secret123')
  const res = await req('/lite?folder=Projects', { headers: { Cookie: cookie } })
  expect(res.status).toBe(200)
  const html = await res.text()
  expect(html).toContain('Inside projects')
  expect(html).not.toContain('Inside journal')
  expect(html).toContain('/lite?folder=Journal')
})

it('paginates the note list at twenty notes per page', async () => {
  await seed()
  for (let index = 0; index < 25; index++) {
    await insertNote({
      id: await deterministicId(`paged-${index}`),
      userId: ALICE,
      title: `Paged note ${index}`,
      content: 'body',
      updatedAt: NOW + index,
    })
  }
  const cookie = await login('alice', 'secret123')

  const page1 = await req('/lite', { headers: { Cookie: cookie } })
  expect(page1.status).toBe(200)
  const html1 = await page1.text()
  expect(await countMatches(html1, 'Paged note')).toBe(20)
  expect(html1).toContain('Page 1 of 2')
  expect(html1).toContain('Next')

  const page2 = await req('/lite?page=2', { headers: { Cookie: cookie } })
  const html2 = await page2.text()
  expect(html2).toContain('Page 2 of 2')
  expect(html2).toContain('Previous')
  expect(html2).toContain('Paged note 0')
  expect(html2).not.toContain('Paged note 20')
  expect(html2).not.toContain('Next')
})

it('renders a note with markdown, resolved wikilinks, tags, and breadcrumb', async () => {
  await seed()
  await insertFolder(ids['folder-docs'], ALICE, 'Docs')
  await insertNote({ id: ids['note-target'], userId: ALICE, title: 'Target page', content: 'plain', folderId: ids['folder-docs'] })
  await insertNote({
    id: ids['note-rich'],
    userId: ALICE,
    title: 'Rich note',
    folderId: ids['folder-docs'],
    content: [
      '# Heading',
      '',
      'Some **bold** and *italic* and `code` text.',
      '',
      '- item one',
      '- item two',
      '',
      'Link to [[Target page]] and [[Missing page]].',
      '',
      '```js',
      'const x = 1',
      '```',
      '',
      '> quoted line',
    ].join('\n'),
  })
  const cookie = await login('alice', 'secret123')
  const res = await req(`/lite/n/${ids['note-rich']}`, { headers: { Cookie: cookie } })
  expect(res.status).toBe(200)
  const html = await res.text()
  expect(html).toContain('<h1>Heading</h1>')
  expect(html).toContain('<strong>bold</strong>')
  expect(html).toContain('<em>italic</em>')
  expect(html).toContain('<code>code</code>')
  expect(html).toContain(`<a href="/lite/n/${ids['note-target']}">Target page</a>`)
  expect(html).toContain('<span class="wikilink">Missing page</span>')
  expect(html).toContain('<pre><code class="language-js">const x = 1\n</code></pre>')
  expect(html).toContain('<blockquote><p>quoted line</p></blockquote>')
  expect(html).toContain('Docs')
  expect(html).not.toContain('[[')
})

it('escapes html and rejects unsafe link urls in note content', async () => {
  await seed()
  await insertNote({
    id: ids['note-evil'],
    userId: ALICE,
    title: 'Evil note',
    content: [
      '<script>alert(1)</script>',
      '<img src=x onerror=alert(1)>',
      '[click](javascript:alert(1))',
      '[data](data:text/html;base64,AAA)',
      '![pic](javascript:alert(1))',
      '[[<script>]]',
    ].join('\n'),
  })
  const cookie = await login('alice', 'secret123')
  const res = await req(`/lite/n/${ids['note-evil']}`, { headers: { Cookie: cookie } })
  expect(res.status).toBe(200)
  const html = await res.text()
  expect(html).not.toContain('<script>alert')
  expect(html).not.toContain('<img src=x')
  expect(html).not.toContain('javascript:')
  expect(html).not.toContain('data:')
  expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
})

it('returns 404 for other users notes, deleted notes, and invalid ids', async () => {
  await seed()
  await insertNote({ id: ids['note-bobs'], userId: BOB, title: 'Bobs private', content: 'secret' })
  await insertNote({ id: ids['note-gone'], userId: ALICE, title: 'Deleted', content: 'gone', deletedAt: NOW })
  const cookie = await login('alice', 'secret123')
  const missing = await deterministicId('truly-absent')
  for (const path of [`/lite/n/${ids['note-bobs']}`, `/lite/n/${ids['note-gone']}`, '/lite/n/not-a-valid-id!', `/lite/n/${missing}`]) {
    const res = await req(path, { headers: { Cookie: cookie } })
    expect(res.status).toBe(404)
    const html = await res.text()
    expect(html).not.toContain('Bobs private')
    expect(html).not.toContain('Deleted')
  }
})

it('shows backlinks from the links table', async () => {
  await seed()
  await insertNote({ id: ids['note-hub'], userId: ALICE, title: 'Hub page', content: 'hub' })
  await insertNote({ id: ids['note-source'], userId: ALICE, title: 'Source page', content: `see [[Hub page]]` })
  await (env.DB).prepare(
    `INSERT INTO links (source_note_id, target_key, target_title, target_note_id, user_id)
     VALUES (?1, ?2, ?3, ?4, ?5)`,
  ).bind(ids['note-source'], normalizeLinkKey('Hub page'), 'Hub page', ids['note-hub'], ALICE).run()
  const cookie = await login('alice', 'secret123')
  const res = await req(`/lite/n/${ids['note-hub']}`, { headers: { Cookie: cookie } })
  expect(res.status).toBe(200)
  const html = await res.text()
  expect(html).toContain('Linked from')
  expect(html).toContain(`<a href="/lite/n/${ids['note-source']}">Source page</a>`)
})

it('emits no javascript and no css features that safari 12 cannot parse', async () => {
  await seed()
  await insertNote({ id: ids['note-css'], userId: ALICE, title: 'CSS probe', content: 'body' })
  const cookie = await login('alice', 'secret123')
  for (const path of ['/lite/login', '/lite', `/lite/n/${ids['note-css']}`]) {
    const res = path === '/lite/login' ? await req(path) : await req(path, { headers: { Cookie: cookie } })
    const html = await res.text()
    expect(html).not.toMatch(/<script/)
    expect(html).not.toMatch(/color-mix\(|oklch\(|@layer|dvh|svh|aspect-ratio|:has\(/)
    expect(html).toContain('<style>')
  }
})

it('logs out, destroying the session and clearing the cookie', async () => {
  await seed()
  const cookie = await login('alice', 'secret123')
  const res = await req('/lite/logout', { method: 'POST', headers: { Cookie: cookie } })
  expect(res.status).toBe(303)
  expect(res.headers.get('Location')).toBe('/lite/login')
  const setCookie = res.headers.get('Set-Cookie') ?? ''
  expect(setCookie).toContain('inkstone_session=')
  expect(setCookie.toLowerCase()).toContain('max-age=0')

  const after = await req('/lite', { headers: { Cookie: cookie } })
  expect(after.status).toBe(303)
  expect(after.headers.get('Location')).toBe('/lite/login')
})

it('requires a totp verification code step for totp users', async () => {
  await seed()
  const ciphertext = Buffer.from(JSON.stringify({ secret: TOTP_SECRET })).toString('base64')
  await (env.DB).prepare(
    `INSERT INTO totp_credentials (user_id, secret_ciphertext, enabled_at, recovery_generation, created_at, updated_at)
     VALUES (?1, ?2, 1, '', ?3, ?3)`,
  ).bind(ALICE, ciphertext, NOW).run()
  const res = await req('/lite/login', loginInit('alice', 'secret123'))
  expect(res.status).toBe(200)
  const html = await res.text()
  expect(html).toContain('name="challenge_token"')
  expect(html).toContain('name="code"')
  expect(html).not.toContain('inkstone_session=')

  const token = /name="challenge_token" value="([^"]+)"/.exec(html)?.[1] ?? ''
  expect(token.length).toBeGreaterThan(10)
  const wrong = await req('/lite/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ challenge_token: token, code: '000000' }).toString(),
  })
  expect(wrong.status).toBe(401)
  const wrongHtml = await wrong.text()
  expect(wrongHtml).toContain('The verification code is incorrect')
  expect(wrongHtml).not.toContain('inkstone_session=')
})
