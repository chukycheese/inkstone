import { Hono, type Context } from 'hono'
import { getCookie } from 'hono/cookie'
import {
  extractWikiLinks,
  normalizeLinkKey,
  splitFrontMatter,
  wikiNoteTarget,
} from '@shared/markdown-utils'
import type { AppBindings } from '../env'
import { ApiError } from '../lib/errors'
import { isValidId } from '../lib/id'
import {
  dummyVerify,
  isPasswordHash,
  normalizeUsername,
  PASSWORD_MAX_LENGTH,
  USERNAME_PATTERN,
  verifyPassword,
} from '../lib/password'
import { FORM_BODY_LIMITS, readUrlEncodedFormWithinLimit, requestClientIp } from '../lib/request'
import { createSession, destroySession } from '../lib/session-store'
import { completeTotpLogin, createTotpLoginChallenge, hasEnabledTotp } from '../lib/totp-service'
import {
  assertNotLocked,
  clearLoginFailures,
  consumeAttemptBudget,
  recordLoginFailure,
  ThrottleError,
} from '../lib/throttle'
import { clearSessionCookie, sessionCookieNames, USER_COLUMNS, writeSessionCookie } from '../middleware/auth'
import { loginThrottleTargets, loginWorkTargets } from './auth'

export const liteRoutes = new Hono<AppBindings>()

const PAGE_SIZE = 20
const MAX_QUERY_LENGTH = 512
const MAX_FOLDER_PARAM = 200
const MAX_WIKI_KEYS = 100
const MAX_BACKLINKS = 20

interface ListFrame {
  type: 'ul' | 'ol'
  indent: number
  openLi: boolean
}

interface LoginView {
  error?: string
  username?: string
  challengeToken?: string
}

interface LiteNoteRow {
  id: string
  title: string
  excerpt: string
  updated_at: number
  tag_names?: string | null
  folder_name?: string | null
}

function siteName(c: Context<AppBindings>): string {
  return c.env.APP_NAME || 'Inkstone'
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function escapeLike(text: string): string {
  return text.replace(/[\\%_]/g, (ch) => `\\${ch}`)
}

function formatTimestamp(ms: number): string {
  return new Date(ms).toISOString().replace('T', ' ').slice(0, 16) + ' UTC'
}

function safeUrl(raw: string): string | null {
  const value = raw.trim()
  if (!value) return null
  const lowered = value.toLowerCase()
  if (lowered.startsWith('http://') || lowered.startsWith('https://') || lowered.startsWith('mailto:')) return value
  if (value.startsWith('/') && !value.startsWith('//')) return value
  return null
}

const LITE_CSS = `
*{box-sizing:border-box}
body{margin:0;background:#f4f5f7;color:#1d2129;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;font-size:17px;line-height:1.6}
.container{max-width:720px;margin:0 auto;padding:12px 16px 56px}
.top{border-bottom:1px solid #d9dce1;padding:8px 0 10px;margin-bottom:14px}
.navlink,.linkish{display:inline-block;min-height:44px;padding:10px 10px 10px 0;margin:0;color:#0b66c3;text-decoration:none;font-size:17px;background:none;border:none;cursor:pointer}
.inline-form{display:inline-block;margin:0}
.crumbs{margin:2px 0 10px;font-size:15px;color:#5b6470}
.crumbs a{color:#0b66c3;text-decoration:none}
h1.note-title{font-size:26px;line-height:1.3;margin:6px 0 4px}
.note-meta{margin:0 0 18px;color:#5b6470;font-size:14px}
.tag{display:inline-block;margin:2px 8px 2px 0;padding:2px 8px;background:#e8ebf0;border-radius:10px;font-size:13px}
.search{display:block;margin:0 0 12px}
.search input[type=search]{width:100%;min-height:44px;padding:8px 12px;font-size:17px;border:1px solid #c6ccd4;border-radius:8px;background:#fff;color:#1d2129}
.search .row{margin-top:8px}
.search select{min-height:44px;padding:6px 8px;font-size:16px;border:1px solid #c6ccd4;border-radius:8px;background:#fff;color:#1d2129;max-width:60%}
.search button{min-height:44px;padding:8px 18px;font-size:17px;border:1px solid #0b66c3;border-radius:8px;background:#0b66c3;color:#fff}
.folders{margin:0 0 14px}
.folders a{display:inline-block;min-height:44px;padding:10px 14px 10px 0;margin:0 4px 4px 0;color:#0b66c3;text-decoration:none;font-size:15px}
.folders a.active{color:#1d2129;font-weight:600}
.count{margin:0 0 8px;color:#5b6470;font-size:14px}
ul.notes{list-style:none;margin:0;padding:0}
ul.notes li{border-bottom:1px solid #d9dce1}
ul.notes a{display:block;padding:12px 2px;color:inherit;text-decoration:none;min-height:44px}
.note-title{display:block;font-weight:600;font-size:18px}
.note-sub{display:block;color:#5b6470;font-size:13px;margin-top:2px}
.note-excerpt{display:block;color:#3c434d;font-size:15px;margin-top:4px}
.pager{margin:18px 0}
.pager a,.pager span{display:inline-block;min-height:44px;padding:10px 14px;margin:0 8px 0 0;font-size:16px}
.pager a{color:#0b66c3;text-decoration:none;border:1px solid #c6ccd4;border-radius:8px}
.empty{color:#5b6470;margin:16px 0}
.error{margin:0 0 14px;padding:10px 12px;background:#fdecec;border:1px solid #e4b6b6;border-radius:8px;color:#8c1f1f;font-size:15px}
.auth{max-width:420px;margin:24px auto 0}
.auth h1{font-size:24px;margin:8px 0 16px}
.auth label{display:block;margin:12px 0 4px;font-size:15px;font-weight:600}
.auth input{width:100%;min-height:44px;padding:8px 12px;font-size:17px;border:1px solid #c6ccd4;border-radius:8px;background:#fff;color:#1d2129}
.auth button{width:100%;min-height:44px;margin-top:18px;padding:8px 18px;font-size:17px;border:1px solid #0b66c3;border-radius:8px;background:#0b66c3;color:#fff}
.button{display:inline-block;min-height:44px;padding:10px 16px;margin:8px 0;background:#0b66c3;color:#fff;border-radius:8px;text-decoration:none;font-size:16px}
.md h1,.md h2,.md h3,.md h4,.md h5,.md h6{margin:22px 0 10px;line-height:1.3}
.md h1{font-size:24px}.md h2{font-size:21px}.md h3{font-size:18px}.md h4{font-size:17px}.md h5,.md h6{font-size:16px}
.md p{margin:0 0 14px}
.md a{color:#0b66c3}
.md code{font-family:ui-monospace,Menlo,Monaco,'Courier New',monospace;font-size:15px;background:#e8ebf0;border-radius:4px;padding:1px 5px}
.md pre{background:#eef0f3;border:1px solid #d9dce1;border-radius:8px;padding:12px;overflow-x:auto}
.md pre code{background:none;padding:0;font-size:14px}
.md blockquote{margin:0 0 14px;padding:4px 14px;border-left:4px solid #c6ccd4;color:#3c434d}
.md ul,.md ol{margin:0 0 14px;padding-left:26px}
.md li{margin:4px 0}
.md hr{border:none;border-top:1px solid #d9dce1;margin:20px 0}
.md table{border-collapse:collapse;width:100%;margin:0 0 14px;font-size:15px}
.md th,.md td{border:1px solid #c6ccd4;padding:6px 10px;text-align:left}
.md th{background:#e8ebf0}
.md .align-center{text-align:center}
.md .align-right{text-align:right}
.md img{max-width:100%;height:auto;border-radius:6px}
.md mark{background:#fff1a8;color:inherit}
.md del{color:#5b6470}
.wikilink{color:#3c434d;border-bottom:1px dotted #9aa2ad}
.backlinks{margin-top:26px;border-top:1px solid #d9dce1;padding-top:8px}
.backlinks h2{font-size:16px;margin:6px 0}
.backlinks ul{list-style:none;margin:0;padding:0}
.backlinks a{display:inline-block;min-height:44px;padding:10px 0;color:#0b66c3;text-decoration:none}
@media (prefers-color-scheme: dark){
  body{background:#101214;color:#d8dce2}
  .top,ul.notes li,.backlinks{border-color:#2c323a}
  .crumbs,.note-meta,.note-sub,.count,.empty,.pager span,.note-excerpt{color:#98a1ac}
  a,.navlink,.crumbs a,.folders a,.pager a,.backlinks a,.linkish{color:#5aa9f0}
  .tag{background:#23282f;color:#c3cad4}
  .search input[type=search],.search select,.auth input{background:#181b1f;border-color:#3a414b;color:#d8dce2}
  .search button,.auth button,.button{background:#1c5fa8;border-color:#1c5fa8;color:#fff}
  .error{background:#3a1d1d;border-color:#6b2f2f;color:#f0b9b9}
  .md code{background:#23282f;color:#d8dce2}
  .md pre{background:#181b1f;border-color:#2c323a}
  .md blockquote{border-color:#3a414b;color:#b6bdc7}
  .md th,.md th{background:#23282f}
  .md th,.md td{border-color:#3a414b}
  .md mark{background:#5a5222;color:#f3ecc8}
  .wikilink{color:#b6bdc7;border-color:#5b6470}
}
`.trim()

function layout(c: Context<AppBindings>, title: string, body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width, initial-scale=1">` +
    `<title>${escapeHtml(title)} · ${escapeHtml(siteName(c))}</title>` +
    `<meta name="robots" content="noindex"><style>${LITE_CSS}</style></head>` +
    `<body><main class="container">${body}</main></body></html>`
}

function htmlResponse(c: Context<AppBindings>, status: 200 | 401 | 404 | 429, html: string): Response {
  return c.html(html, status, { 'Cache-Control': 'private, no-store' })
}

function seeOther(c: Context<AppBindings>, location: string): Response {
  return c.newResponse(null, 303, { Location: location, 'Cache-Control': 'private, no-store' })
}

function topNav(): string {
  return `<header class="top">` +
    `<a class="navlink" href="/lite">&#8592; All notes</a>` +
    `<a class="navlink" href="/">Open full app</a>` +
    `<form method="post" action="/lite/logout" class="inline-form"><button type="submit" class="linkish">Sign out</button></form>` +
    `</header>`
}

const WIKI_INLINE_RE = /\[\[([^[\]|\n]{1,400})(?:\|([^[\]\n]{0,200}))?\]\]/g
const LIST_ITEM_RE = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/
const PLACEHOLDER = '\u0000'

function renderInline(raw: string, wikiTargets: Map<string, string>): string {
  const escaped = escapeHtml(raw.replace(/\u0000/g, ''))
  const stored: string[] = []
  let text = escaped.replace(/`([^`\n]+)`/g, (_whole, code: string) => {
    stored.push(`<code>${code}</code>`)
    return `${PLACEHOLDER}${stored.length - 1}${PLACEHOLDER}`
  })
  text = text.replace(WIKI_INLINE_RE, (_whole, target: string, alias: string | undefined) => {
    const label = alias && alias.trim() ? alias : target
    const key = normalizeLinkKey(wikiNoteTarget(target))
    const noteId = key ? wikiTargets.get(key) : undefined
    return noteId
      ? `<a href="/lite/n/${noteId}">${label}</a>`
      : `<span class="wikilink">${label}</span>`
  })
  text = text.replace(/!\[([^\]]*)\]\(\s*([^)\s]+)(?:\s+[^)]*)?\)/g, (_whole, alt: string, url: string) => {
    const safe = safeUrl(url)
    return safe ? `<img src="${safe}" alt="${alt}">` : alt
  })
  text = text.replace(/(?<!!)\[([^\]]*)\]\(\s*([^)\s]+)(?:\s+[^)]*)?\)/g, (_whole, label: string, url: string) => {
    const safe = safeUrl(url)
    if (!safe) return label
    const external = /^https?:\/\//i.test(safe)
    return `<a href="${safe}"${external ? ' rel="noopener noreferrer"' : ''}>${label}</a>`
  })
  text = text.replace(/(\*\*|__)(?=\S)([\s\S]*?\S)\1/g, '<strong>$2</strong>')
  text = text.replace(/(\*)(?=\S)([^*\n]*?\S)\1/g, '<em>$2</em>')
  text = text.replace(/(^|[^\w_])(_)(?=\S)([^_\n]*?\S)\2(?![\w_])/g, '$1<em>$3</em>')
  text = text.replace(/~~(?=\S)([\s\S]*?\S)~~/g, '<del>$1</del>')
  text = text.replace(/==(?=\S)([\s\S]*?\S)==/g, '<mark>$1</mark>')
  text = text.replace(new RegExp(`${PLACEHOLDER}(\\d+)${PLACEHOLDER}`, 'g'), (_whole, index: string) => {
    return stored[Number(index)] ?? ''
  })
  return text
}

function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '')
  return trimmed.length ? trimmed.split('|') : []
}

function renderBlocks(lines: readonly string[], wikiTargets: Map<string, string>): string {
  const out: string[] = []
  const stack: ListFrame[] = []
  let paragraph: string[] = []

  const closeFrame = (frame: ListFrame): void => {
    if (frame.openLi) out.push('</li>')
    out.push(frame.type === 'ul' ? '</ul>' : '</ol>')
  }
  const closeListsTo = (indent: number): void => {
    while (stack.length && stack[stack.length - 1]!.indent > indent) closeFrame(stack.pop()!)
  }
  const flushParagraph = (): void => {
    if (!paragraph.length) return
    out.push(`<p>${paragraph.map((line) => renderInline(line, wikiTargets)).join('\n')}</p>`)
    paragraph = []
  }
  const closeBlocks = (): void => {
    closeListsTo(-1)
    flushParagraph()
  }

  let index = 0
  while (index < lines.length) {
    const line = lines[index]!
    if (!line.trim()) {
      closeBlocks()
      index++
      continue
    }
    const fence = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)
    if (fence && !(fence[1]![0] === '`' && fence[2]!.includes('`'))) {
      closeBlocks()
      const marker = fence[1]!
      const ch = marker[0]!
      const info = fence[2]!.trim()
      const body: string[] = []
      index++
      while (index < lines.length) {
        const inner = lines[index]!
        const closing = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(inner)
        if (closing && closing[1]![0] === ch && closing[1]!.length >= marker.length) {
          index++
          break
        }
        body.push(inner)
        index++
      }
      const safeInfo = info.replace(/[^\w+#.-]/g, '')
      const lang = safeInfo ? ` class="language-${escapeHtml(safeInfo)}"` : ''
      const code = body.length ? `${escapeHtml(body.join('\n'))}\n` : ''
      out.push(`<pre><code${lang}>${code}</code></pre>`)
      continue
    }
    const heading = /^ {0,3}(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line)
    if (heading) {
      closeBlocks()
      const level = heading[1]!.length
      out.push(`<h${level}>${renderInline(heading[2]!, wikiTargets)}</h${level}>`)
      index++
      continue
    }
    if (/^ {0,3}(?:(?:\* *){3,}|(?:- *){3,}|(?:_ *){3,})$/.test(line)) {
      closeBlocks()
      out.push('<hr>')
      index++
      continue
    }
    if (/^ {0,3}>/.test(line)) {
      closeBlocks()
      const inner: string[] = []
      while (index < lines.length && /^ {0,3}>/.test(lines[index]!)) {
        inner.push(lines[index]!.replace(/^ {0,3}> ?/, ''))
        index++
      }
      out.push(`<blockquote>${renderBlocks(inner, wikiTargets)}</blockquote>`)
      continue
    }
    if (
      /^\s*\|.*\|\s*$/.test(line) &&
      index + 1 < lines.length &&
      /^\s*\|[\s:|-]+\|\s*$/.test(lines[index + 1]!)
    ) {
      closeBlocks()
      const header = splitTableRow(line)
      const aligns = splitTableRow(lines[index + 1]!).map((cell) => {
        const t = cell.trim()
        const left = t.startsWith(':')
        const right = t.endsWith(':')
        return left && right ? ' class="align-center"' : right ? ' class="align-right"' : left ? ' class="align-left"' : ''
      })
      index += 2
      const rows: string[][] = []
      while (index < lines.length && /^\s*\|/.test(lines[index]!)) {
        rows.push(splitTableRow(lines[index]!))
        index++
      }
      const head = `<thead><tr>${header.map((cell, i) =>
        `<th${aligns[i] ?? ''}>${renderInline(cell.trim(), wikiTargets)}</th>`).join('')}</tr></thead>`
      const body = `<tbody>${rows.map((row) =>
        `<tr>${header.map((_h, i) =>
          `<td${aligns[i] ?? ''}>${renderInline((row[i] ?? '').trim(), wikiTargets)}</td>`).join('')}</tr>`).join('')}</tbody>`
      out.push(`<table>${head}${body}</table>`)
      continue
    }
    const item = LIST_ITEM_RE.exec(line)
    if (item) {
      flushParagraph()
      const indent = item[1]!.replace(/\t/g, '    ').length
      closeListsTo(indent)
      const top = stack[stack.length - 1]
      if (top && top.openLi) {
        out.push('</li>')
        top.openLi = false
      }
      if (!stack.length || stack[stack.length - 1]!.indent < indent) {
        const type = /\d/.test(item[2]!) ? 'ol' : 'ul'
        stack.push({ type, indent, openLi: false })
        out.push(type === 'ul' ? '<ul>' : '<ol>')
      }
      let content = item[3]!
      let checkbox = ''
      const task = /^\[([ xX])\]\s+(.*)$/.exec(content)
      if (task) {
        checkbox = `<input type="checkbox" disabled${task[1] === ' ' ? '' : ' checked'}> `
        content = task[2]!
      }
      stack[stack.length - 1]!.openLi = true
      out.push(`<li>${checkbox}${renderInline(content, wikiTargets)}`)
      index++
      while (index < lines.length && lines[index]!.trim()) {
        const cont = lines[index]!
        if (LIST_ITEM_RE.test(cont)) break
        if (/^\s{2,}/.test(cont) || /^\t/.test(cont)) {
          out.push(` ${renderInline(cont.trim(), wikiTargets)}`)
          index++
          continue
        }
        break
      }
      continue
    }
    if (!stack.length) paragraph.push(line)
    else {
      closeListsTo(-1)
      paragraph.push(line)
    }
    index++
  }
  closeBlocks()
  return out.join('\n')
}

function renderMarkdown(markdown: string, wikiTargets: Map<string, string>): string {
  const body = splitFrontMatter(markdown).body.replace(/\r\n?/g, '\n')
  return renderBlocks(body.split('\n'), wikiTargets)
}

function loginPage(c: Context<AppBindings>, view: LoginView, status: 200 | 401 | 404 | 429 = 200): Response {
  const fields = view.challengeToken
    ? `<input type="hidden" name="challenge_token" value="${escapeHtml(view.challengeToken)}">` +
      `<label for="code">Verification code</label>` +
      `<input id="code" name="code" type="text" inputmode="one-time-code" autocomplete="one-time-code" autofocus required>`
    : `<label for="username">Username</label>` +
      `<input id="username" name="username" type="text" autocapitalize="none" autocorrect="off" value="${escapeHtml(view.username ?? '')}" required>` +
      `<label for="password">Password</label>` +
      `<input id="password" name="password" type="password" autocomplete="current-password" required>`
  const error = view.error ? `<p class="error">${escapeHtml(view.error)}</p>` : ''
  const body = `<div class="auth"><h1>Sign in to ${escapeHtml(siteName(c))}</h1>${error}` +
    `<form method="post" action="/lite/login">${fields}` +
    `<button type="submit">${view.challengeToken ? 'Verify and continue' : 'Sign in'}</button></form></div>`
  return htmlResponse(c, status, layout(c, 'Sign in', body))
}

async function rotateSession(c: Context<AppBindings>, userId: string): Promise<string> {
  const tokens = new Set(
    sessionCookieNames(c.req.url)
      .map((name) => getCookie(c, name))
      .filter((token): token is string => Boolean(token)),
  )
  await Promise.all([...tokens].map((token) => destroySession(c.env.DB, token)))
  return createSession(c.env.DB, userId)
}

liteRoutes.get('/login', async (c) => {
  if (c.get('userId')) return seeOther(c, '/lite')
  return loginPage(c, {})
})

liteRoutes.post('/login', async (c) => {
  let form: URLSearchParams
  try {
    form = await readUrlEncodedFormWithinLimit(c.req, FORM_BODY_LIMITS.authorization)
  } catch (error) {
    if (error instanceof ApiError) return loginPage(c, { error: error.message }, error.status as 200 | 401 | 404 | 429)
    throw error
  }
  const challengeToken = (form.get('challenge_token') ?? '').trim()
  if (challengeToken) return completeTotpStep(c, form, challengeToken)
  return completePasswordStep(c, form)
})

async function completeTotpStep(
  c: Context<AppBindings>,
  form: URLSearchParams,
  challengeToken: string,
): Promise<Response> {
  try {
    const result = await completeTotpLogin({
      env: c.env,
      challengeToken,
      code: (form.get('code') ?? '').trim(),
    })
    writeSessionCookie(c, result.sessionToken)
    return seeOther(c, '/lite')
  } catch (error) {
    if (error instanceof ApiError) {
      const view: LoginView = error.code === 'invalid_two_factor_code'
        ? { error: error.message, challengeToken }
        : { error: error.message }
      return loginPage(c, view, error.status as 200 | 401 | 404 | 429)
    }
    throw error
  }
}

async function completePasswordStep(c: Context<AppBindings>, form: URLSearchParams): Promise<Response> {
  const rawUsername = (form.get('username') ?? '').slice(0, 128)
  const username = normalizeUsername(rawUsername)
  const password = form.get('password') ?? ''
  const db = c.env.DB
  const ip = requestClientIp(c)
  const throttleTargets = loginThrottleTargets(username, ip)
  const workTargets = loginWorkTargets(username, ip)

  try {
    await assertNotLocked(db, throttleTargets)
    await consumeAttemptBudget(db, workTargets)
  } catch (err) {
    if (err instanceof ThrottleError) {
      return loginPage(
        c,
        { error: `Too many attempts. Try again in ${err.retryAfterSec} seconds`, username: rawUsername },
        429,
      )
    }
    throw err
  }

  const row = USERNAME_PATTERN.test(username)
    ? await db.prepare(`SELECT ${USER_COLUMNS}, password_hash FROM users WHERE username = ?1`)
        .bind(username)
        .first<{ id: string; password_hash: string }>()
    : null

  let valid = false
  if (row?.password_hash && password.length <= PASSWORD_MAX_LENGTH && isPasswordHash(row.password_hash)) {
    valid = await verifyPassword(password, row.password_hash)
  } else {
    await dummyVerify()
  }

  if (!valid || !row) {
    await recordLoginFailure(db, throttleTargets)
    return loginPage(c, { error: 'Incorrect username or password', username: rawUsername }, 401)
  }

  await clearLoginFailures(db, [
    ...throttleTargets.map((target) => target.key),
    ...workTargets.map((target) => target.key),
  ])

  if (await hasEnabledTotp(db, row.id)) {
    const challenge = await createTotpLoginChallenge(db, row.id, row.password_hash)
    return loginPage(c, { challengeToken: challenge.challengeToken })
  }

  const token = await rotateSession(c, row.id)
  writeSessionCookie(c, token)
  return seeOther(c, '/lite')
}

liteRoutes.post('/logout', async (c) => {
  const tokens = new Set(
    sessionCookieNames(c.req.url)
      .map((name) => getCookie(c, name))
      .filter((token): token is string => Boolean(token)),
  )
  await Promise.all([...tokens].map((token) => destroySession(c.env.DB, token)))
  clearSessionCookie(c)
  return seeOther(c, '/lite/login')
})

function clampPage(raw: string | undefined): number {
  const value = Number(raw)
  if (raw === undefined || raw.trim() === '' || !Number.isFinite(value)) return 1
  return Math.min(10000, Math.max(1, Math.trunc(value)))
}

function listUrl(query: string, folder: string, page: number): string {
  const params = new URLSearchParams()
  if (query) params.set('q', query)
  if (folder) params.set('folder', folder)
  if (page > 1) params.set('page', String(page))
  const qs = params.toString()
  return qs ? `/lite?${qs}` : '/lite'
}

liteRoutes.get('/', async (c) => {
  const userId = c.get('userId')
  if (!userId) return seeOther(c, '/lite/login')
  const db = c.env.DB
  const query = (c.req.query('q') ?? '').trim().slice(0, MAX_QUERY_LENGTH)
  const folderParam = (c.req.query('folder') ?? '').trim().slice(0, MAX_FOLDER_PARAM)
  const page = clampPage(c.req.query('page'))

  const folders = await db.prepare(
    `SELECT f.id, f.name,
            (SELECT COUNT(*) FROM notes n
              WHERE n.folder_id = f.id AND n.user_id = f.user_id AND n.deleted_at IS NULL) AS note_count
       FROM folders f
      WHERE f.user_id = ?1 AND f.deleted_at IS NULL
      ORDER BY f.position ASC, f.name ASC`,
  ).bind(userId).all<{ id: string; name: string; note_count: number }>()

  let folderId: string | null = null
  if (folderParam) {
    const lower = folderParam.toLowerCase()
    folderId = folders.results.find((row) => row.name.toLowerCase() === lower)?.id ?? null
  }

  const conditions = ['n.user_id = ?1', 'n.deleted_at IS NULL']
  const binds: unknown[] = [userId]
  if (folderId) {
    binds.push(folderId)
    conditions.push(`n.folder_id = ?${binds.length}`)
  }
  if (query) {
    binds.push(`%${escapeLike(query)}%`)
    conditions.push(`(n.title LIKE ?${binds.length} ESCAPE '\\' OR n.content LIKE ?${binds.length} ESCAPE '\\')`)
  }
  const where = conditions.join(' AND ')

  const total = await db.prepare(`SELECT COUNT(*) AS n FROM notes n WHERE ${where}`)
    .bind(...binds)
    .first<{ n: number }>()
  const totalNotes = Number(total?.n ?? 0)
  const totalPages = Math.max(1, Math.ceil(totalNotes / PAGE_SIZE))
  const currentPage = Math.min(page, totalPages)
  const offset = (currentPage - 1) * PAGE_SIZE

  const rows = await db.prepare(
    `SELECT n.id, n.title, n.excerpt, n.updated_at,
            f.name AS folder_name
       FROM notes n
       LEFT JOIN folders f ON f.id = n.folder_id AND f.user_id = n.user_id AND f.deleted_at IS NULL
      WHERE ${where}
      ORDER BY n.updated_at DESC, n.id ASC
      LIMIT ?${binds.length + 1} OFFSET ?${binds.length + 2}`,
  ).bind(...binds, PAGE_SIZE, offset).all<LiteNoteRow>()

  const folderOptions = [`<option value="">All folders</option>`]
    .concat(folders.results.map((folder) => {
      const selected = folder.name.toLowerCase() === folderParam.toLowerCase() ? ' selected' : ''
      return `<option value="${escapeHtml(folder.name)}"${selected}>${escapeHtml(folder.name)} (${folder.note_count})</option>`
    }))
    .join('')
  const folderLinks = [`<a href="/lite"${folderId ? '' : ' class="active"'}>All notes</a>`]
    .concat(folders.results.map((folder) => {
      const active = folderId && folder.id === folderId ? ' class="active"' : ''
      return `<a href="/lite?folder=${encodeURIComponent(folder.name)}"${active}>${escapeHtml(folder.name)} (${folder.note_count})</a>`
    }))
    .join('')

  const items = rows.results.map((row) => {
    const title = row.title || 'Untitled note'
    const parts = [row.folder_name ? escapeHtml(row.folder_name) : 'Notes', formatTimestamp(row.updated_at)]
    return `<li><a href="/lite/n/${row.id}">` +
      `<span class="note-title">${escapeHtml(title)}</span>` +
      `<span class="note-sub">${parts.join(' · ')}</span>` +
      (row.excerpt ? `<span class="note-excerpt">${escapeHtml(row.excerpt)}</span>` : '') +
      `</a></li>`
  }).join('')

  const previous = currentPage > 1
    ? `<a href="${listUrl(query, folderParam, currentPage - 1)}">Previous</a>` : ''
  const next = currentPage < totalPages
    ? `<a href="${listUrl(query, folderParam, currentPage + 1)}">Next</a>` : ''

  const body = topNav() +
    `<form class="search" method="get" action="/lite">` +
    `<input type="search" name="q" value="${escapeHtml(query)}" placeholder="Search notes" aria-label="Search notes">` +
    `<div class="row"><select name="folder" aria-label="Filter by folder">${folderOptions}</select>` +
    `<button type="submit">Search</button></div></form>` +
    `<nav class="folders">${folderLinks}</nav>` +
    `<p class="count">${totalNotes === 1 ? '1 note' : `${totalNotes} notes`}</p>` +
    (items ? `<ul class="notes">${items}</ul>` : `<p class="empty">No notes found.</p>`) +
    `<nav class="pager">${previous}<span>Page ${currentPage} of ${totalPages}</span>${next}</nav>`

  return htmlResponse(c, 200, layout(c, 'Notes', body))
})

function noteNotFound(c: Context<AppBindings>): Response {
  const body = topNav() +
    `<p class="empty">This note does not exist, belongs to another account, or has been deleted.</p>` +
    `<a class="button" href="/lite">Back to all notes</a>`
  return htmlResponse(c, 404, layout(c, 'Note not found', body))
}

async function resolveWikiTargets(
  db: D1Database,
  userId: string,
  content: string,
): Promise<Map<string, string>> {
  const keys = [...new Set(extractWikiLinks(content).map((link) => link.key))].slice(0, MAX_WIKI_KEYS)
  if (!keys.length) return new Map()
  const placeholders = keys.map((_key, index) => `?${index + 2}`).join(', ')
  const rows = await db.prepare(
    `SELECT id, title_key FROM notes
      WHERE user_id = ?1 AND deleted_at IS NULL AND title_key IN (${placeholders})`,
  ).bind(userId, ...keys).all<{ id: string; title_key: string }>()
  return new Map(rows.results.map((row) => [row.title_key, row.id]))
}

liteRoutes.get('/n/:id', async (c) => {
  const userId = c.get('userId')
  if (!userId) return seeOther(c, '/lite/login')
  const noteId = c.req.param('id')
  if (!isValidId(noteId)) return noteNotFound(c)

  const row = await c.env.DB.prepare(
    `SELECT n.id, n.title, n.content, n.updated_at, f.name AS folder_name,
            (SELECT GROUP_CONCAT(t.name, char(1)) FROM note_tags nt
               JOIN tags t ON t.id = nt.tag_id
              WHERE nt.note_id = n.id AND t.user_id = n.user_id) AS tag_names
       FROM notes n
       LEFT JOIN folders f ON f.id = n.folder_id AND f.user_id = n.user_id AND f.deleted_at IS NULL
      WHERE n.id = ?1 AND n.user_id = ?2 AND n.deleted_at IS NULL`,
  ).bind(noteId, userId).first<{ id: string; title: string; content: string; updated_at: number; folder_name: string | null; tag_names: string | null }>()
  if (!row) return noteNotFound(c)

  const wikiTargets = await resolveWikiTargets(c.env.DB, userId, row.content)
  const backlinks = await c.env.DB.prepare(
    `SELECT b.id, b.title FROM notes b
      WHERE b.user_id = ?1 AND b.deleted_at IS NULL
        AND b.id IN (
          SELECT l.source_note_id FROM links l WHERE l.user_id = ?1 AND l.target_note_id = ?2
        )
      ORDER BY b.updated_at DESC LIMIT ?3`,
  ).bind(userId, noteId, MAX_BACKLINKS).all<{ id: string; title: string }>()

  const title = row.title || 'Untitled note'
  const tags = (row.tag_names ?? '').split(String.fromCharCode(1)).filter(Boolean)
  const tagHtml = tags.map((tag) => `<span class="tag">#${escapeHtml(tag)}</span>`).join(' ')
  const breadcrumb = row.folder_name
    ? ` / <a href="/lite?folder=${encodeURIComponent(row.folder_name)}">${escapeHtml(row.folder_name)}</a>`
    : ''
  const backlinkItems = backlinks.results.map((link) =>
    `<li><a href="/lite/n/${link.id}">${escapeHtml(link.title || 'Untitled note')}</a></li>`).join('')

  const body = topNav() +
    `<nav class="crumbs"><a href="/lite">All notes</a>${breadcrumb}</nav>` +
    `<article class="note"><h1 class="note-title">${escapeHtml(title)}</h1>` +
    `<p class="note-meta">Updated ${formatTimestamp(row.updated_at)}${tagHtml ? `<br>${tagHtml}` : ''}</p>` +
    `<div class="md">${renderMarkdown(row.content, wikiTargets)}</div>` +
    (backlinkItems
      ? `<section class="backlinks"><h2>Linked from</h2><ul>${backlinkItems}</ul></section>`
      : '') +
    `</article>`

  return htmlResponse(c, 200, layout(c, title, body))
})
