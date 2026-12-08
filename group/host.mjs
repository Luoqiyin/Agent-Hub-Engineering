import { randomBytes, timingSafeEqual } from 'node:crypto'
import { mkdirSync, readFileSync, realpathSync } from 'node:fs'
import { createServer } from 'node:http'
import { extname, isAbsolute, relative, resolve } from 'node:path'
import { hash } from '../hub.mjs'
import { openGroup } from './group.mjs'
import { GroupError, notFound } from './state.mjs'

const prefix = '/api/v1/public-group'
const mime = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' }

function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
  res.end(JSON.stringify(body))
}

async function input(req) {
  if (!String(req.headers['content-type']).startsWith('application/json')) throw new GroupError(415, 'json_required')
  let body = ''
  for await (const chunk of req.setEncoding('utf8')) {
    body += chunk
    if (body.length > 12000) throw new GroupError(413, 'message_too_large')
  }
  try {
    const value = JSON.parse(body)
    if (!value || Array.isArray(value) || typeof value !== 'object') throw Error('expected object')
    return value
  } catch {
    throw new GroupError(400, 'invalid_json')
  }
}

function staticAsset(res, root, pathname) {
  if (!root || !/^\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_.-]*$/.test(pathname)) throw notFound()
  let path
  try { path = realpathSync(resolve(root, '.' + (pathname === '/' ? '/index.html' : pathname))) } catch { throw notFound() }
  const local = relative(root, path)
  const type = mime[extname(path)]
  if (!local || local.startsWith('..') || isAbsolute(local) || !type) throw notFound()
  res.writeHead(200, { 'Content-Type': type + '; charset=utf-8', 'Cache-Control': 'no-store' })
  res.end(readFileSync(path))
}

export async function openGroupHost({ directory, adapter, token = randomBytes(24).toString('base64url'),
  port = 0, uiRoot, dataMode = 'live', roster, quota, idle, trace }) {
  mkdirSync(directory, { recursive: true })
  const root = uiRoot ? realpathSync(uiRoot) : null
  const group = openGroup({ directory, adapter, dataMode, roster, quota, ...(idle ? { idle } : {}), ...(trace ? { trace } : {}) })
  const views = new Map()
  const streams = new Set()
  let origin

  function knownToken(value) {
    if (typeof value !== 'string' || value.length !== token.length) return false
    const a = Buffer.from(value), b = Buffer.from(token)
    return a.length === b.length && timingSafeEqual(a, b)
  }
  function authorized(req) {
    const bearer = req.headers.authorization?.replace(/^Bearer /, '')
    const cookie = req.headers.cookie?.split('; ').find(entry => entry.startsWith('ah01_access='))?.slice(12)
    return knownToken(bearer) || knownToken(cookie)
  }
  function current() {
    const view = group.snapshot()
    const cursor = hash(JSON.stringify(view))
    if (!views.has(cursor)) views.set(cursor, view)
    if (views.size > 80) views.delete(views.keys().next().value)
    return { ...view, cursor }
  }
  function changes(before) {
    const old = views.get(before)
    const view = current()
    if (before === view.cursor) return { type: 'no_change', cursor: view.cursor }
    if (!old) return { type: 'snapshot.reset', from_cursor: before ?? null, cursor: view.cursor, snapshot: view }
    const { messages, cursor, ...attributes } = view
    const ids = new Set(messages.map(message => message.message_id))
    const prior = new Map(old.messages.map(message => [message.message_id, JSON.stringify(message)]))
    return { type: 'group.changed', from_cursor: before, cursor, group: attributes,
      upsert_messages: messages.filter(message => prior.get(message.message_id) !== JSON.stringify(message)),
      remove_message_ids: old.messages.filter(message => !ids.has(message.message_id)).map(message => message.message_id) }
  }

  function stream(req, res, cursor) {
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store' })
    res.write(': ah01\n\n')
    streams.add(res)
    let lastSent = Date.now()
    function push() {
      const event = changes(cursor)
      if (event.type !== 'no_change') {
        if (res.writableNeedDrain) { res.end(); return }
        cursor = event.cursor
        lastSent = Date.now()
        res.write('id: ' + cursor + '\ndata: ' + JSON.stringify(event) + '\n\n')
      } else if (Date.now() - lastSent > 10000) {
        lastSent = Date.now()
        res.write(': keepalive\n\n')
      }
    }
    push()
    const timer = setInterval(push, 200)
    res.once('close', () => { clearInterval(timer); streams.delete(res) })
  }

  const server = createServer(async (req, res) => {
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    try {
      if (req.headers.host !== new URL(origin).host || (req.headers.origin && req.headers.origin !== origin)) throw notFound()
      const url = new URL(req.url, origin)
      const path = url.pathname
      const method = req.method
      if (path === '/lab/open' && method === 'GET' && knownToken(url.searchParams.get('key'))) {
        res.writeHead(303, { Location: '/', 'Set-Cookie': 'ah01_access=' + token + '; HttpOnly; SameSite=Strict; Path=/' })
        res.end()
        return
      }
      if (method === 'GET' && !path.startsWith(prefix) && !path.startsWith('/lab/')) {
        staticAsset(res, root, path)
        return
      }
      if (!authorized(req) || !path.startsWith(prefix)) throw notFound()
      const route = path.slice(prefix.length)
      if ((route === '' || route === '/') && method === 'GET') return json(res, 200, current())
      if (route === '/messages' && method === 'GET') {
        const { messages, cursor } = current()
        return json(res, 200, { messages, cursor })
      }
      if (route === '/messages' && method === 'POST') {
        const submitted = group.submit(await input(req))
        return json(res, submitted.deduplicated ? 200 : 201, submitted)
      }
      if (route === '/changes' && method === 'GET') return json(res, 200, changes(url.searchParams.get('after')))
      if (route === '/events' && method === 'GET') return stream(req, res, req.headers['last-event-id'] ?? url.searchParams.get('after'))
      const evidence = /^\/messages\/([A-Za-z0-9_-]+)\/evidence$/.exec(route)
      if (evidence && method === 'GET') return json(res, 200, group.evidence(evidence[1]))
      if (route === '/controls' && method === 'PATCH') return json(res, 200, group.controls(await input(req)))
      if (route === '/lab/probe' && method === 'POST') return json(res, 200, await group.probe((await input(req)).member_id))
      if (route === '/lab/suspend' && method === 'POST') return json(res, 200, group.suspend((await input(req)).member_id))
      if (route === '/lab/background' && method === 'POST') return json(res, 200, group.background((await input(req)).source_message_id))
      if (route === '/lab/hide' && method === 'POST') return json(res, 200, group.hide((await input(req)).message_id))
      throw notFound()
    } catch (error) {
      if (res.destroyed) return
      if (error instanceof GroupError) {
        // 带上出错字段，界面据此高亮（不给出时与原来完全一致）
        const payload = error.field ? { error: error.message, field: error.field } : { error: error.message }
        json(res, error.status, payload)
      }
      else { console.error(error.message); json(res, 500, { error: 'host_failure' }) }
    }
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', resolve)
  })
  origin = 'http://127.0.0.1:' + server.address().port
  return { url: origin, token, async close() {
    for (const res of streams) res.end()
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    await group.close()
  } }
}
