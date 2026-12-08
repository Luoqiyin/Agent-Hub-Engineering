import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { atomicJson } from '../hub.mjs'
import { openGroupHost } from './host.mjs'
import { liveAdapter } from './native.mjs'

const name = process.argv[2]
if (!/^[a-z0-9][a-z0-9-]{0,49}$/.test(name ?? '')) throw Error('Usage: node group/browser-check.mjs <new-sample-name>')
const directory = resolve('.local', 'public-group-browser', name)
mkdirSync(resolve('.local/public-group-browser'), { recursive: true })
mkdirSync(directory)
const host = await openGroupHost({ directory, uiRoot: resolve('web'), adapter: liveAdapter(join(directory, 'native')) })
const chrome = process.env.AH01_CHROME
if (!chrome) throw Error('AH01_CHROME 未设置：请指向本机 Chrome 可执行文件路径（不接受内置默认值，以免把本机路径写进公开仓）')
const profile = join(directory, 'browser')
const child = spawn(chrome, ['--headless=new', '--disable-gpu', '--remote-debugging-port=0',
  '--no-first-run', '--user-data-dir=' + profile, 'about:blank'], { windowsHide: true, stdio: 'ignore' })
let launchError
child.once('error', error => { launchError = error })
const pause = ms => new Promise(resolve => setTimeout(resolve, ms))
let websocket

async function until(label, predicate, tries = 100) {
  for (let i = 0; i < tries; i++) {
    if (launchError) throw launchError
    if (await predicate()) return
    await pause(250)
  }
  throw Error('Timed out waiting for ' + label)
}

async function request(path = '', body) {
  const response = await fetch(host.url + '/api/v1/public-group' + path, {
    method: body ? 'POST' : 'GET',
    headers: { authorization: 'Bearer ' + host.token, 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  })
  assert.equal(response.status, 200)
  return response.json()
}

try {
  let port
  await until('Chrome DevTools', () => {
    try { port = readFileSync(join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0].trim(); return Boolean(port) }
    catch { return false }
  })
  const tabs = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json()
  websocket = new WebSocket(tabs.find(tab => tab.type === 'page').webSocketDebuggerUrl)
  await new Promise((resolve, reject) => {
    websocket.addEventListener('open', resolve, { once: true })
    websocket.addEventListener('error', reject, { once: true })
  })
  let sequence = 0
  const pending = new Map()
  const submissions = []
  websocket.addEventListener('message', event => {
    const data = JSON.parse(event.data)
    if (data.method === 'Network.requestWillBeSent') {
      const request = data.params.request
      if (request.method === 'POST' && request.url === host.url + '/api/v1/public-group/messages') {
        submissions.push(request.url)
      }
    }
    const item = pending.get(data.id)
    if (!item) return
    pending.delete(data.id)
    if (data.error) item.reject(Error(data.error.message))
    else item.resolve(data.result)
  })
  const cdp = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++sequence
    pending.set(id, { resolve, reject })
    websocket.send(JSON.stringify({ id, method, params }))
  })
  async function js(expression) {
    const result = await cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
    if (result.exceptionDetails) throw Error(result.exceptionDetails.text)
    return result.result.value
  }
  function click(selector) {
    return js('document.querySelector(' + JSON.stringify(selector) + ').click()')
  }
  const readyDom = "document.readyState==='complete' && document.querySelector('#scenario-select')?.options.length > 0"
  const streamContains = text => js("document.querySelector('#message-stream')?.textContent.includes(" + JSON.stringify(text) + ")")
  const enter = body => js("(()=>{const e=document.querySelector('#composer-input');e.value=" + JSON.stringify(body) +
    ";e.dispatchEvent(new Event('input',{bubbles:true}))})()")
  const [dsh, codex] = ['mem_shenbai', 'mem_bizai']
  await cdp('Network.enable')
  await cdp('Page.navigate', { url: host.url + '/lab/open?key=' + host.token })
  await until('UI initialization', () => js(readyDom))
  await click('#btn-mode-live')
  await until('zero-member live view', () => js("document.querySelector('#inline-notices')?.textContent.includes('当前 0 名')"))
  for (const member_id of [dsh, codex]) {
    const probe = await request('/lab/probe', { member_id })
    assert.equal(probe.availability, 'available')
    assert.equal(probe.received && probe.terminal, true)
  }
  await until('SSE availability enables send', () => js("!document.querySelector('#inline-notices').textContent.includes('当前 0 名')"))
  const body = '隔离浏览器联调：请深白先报银杉库 14 件加河湾库 9 件的合计，闭崽接一句给出核对办法。'
  await enter(body)
  assert.equal(await js("!document.querySelector('#btn-send').disabled"), true)
  await click('#btn-send')
  let records
  await until('two browser-visible native replies', async () => {
    records = (await request('/messages')).messages
    return records.length === 3 && await streamContains(records[1].body) && await streamContains(records[2].body)
  }, 600)
  assert.deepEqual(records.map(message => message.author.member_id), ['mem_jia', dsh, codex])
  assert.equal(records[2].natural_followup_of_message_id, records[1].message_id)
  const quoteSelector = '[data-quote-id="' + records[1].message_id + '"]'
  await click(quoteSelector)
  const draft = '这里是本机草稿 B-77，不发送。'
  await enter(draft)
  await click('#btn-save-draft')
  assert.equal(await js("!document.querySelector('#quote-bar').classList.contains('hidden')"), true)
  await request('/lab/hide', { message_id: records[0].message_id })
  await until('SSE revocation removes the source and the draft quote', async () =>
    !await streamContains(records[1].body) && await js("document.querySelector('#quote-bar').classList.contains('hidden')"))
  for (const member_id of [dsh, codex]) await request('/lab/suspend', { member_id })
  await until('0 native members after disconnect', () => js("document.querySelector('#inline-notices')?.textContent.includes('当前 0 名')"))
  await js('window.__beforeDraftReload = true')
  await cdp('Page.reload')
  await until('reloaded browser', () => js('!window.__beforeDraftReload && ' + readyDom))
  await click('#btn-mode-live')
  await until('reloaded live zero-member view', () => js("document.querySelector('#inline-notices')?.textContent.includes('当前 0 名')"))
  assert.equal(await js("document.querySelector('#composer-input').value"), draft)
  assert.equal(await js("document.querySelector('#quote-bar').classList.contains('hidden')"), true)
  assert.equal((await request('/messages')).messages.length, 0)
  assert.equal(submissions.length, 1)
  const evidence = { sample: name, browser_message_posts: submissions.length, browser: (await cdp('Browser.getVersion')).product,
    native_authors: records.slice(1).map(message => message.author.member_id),
    replied_through_sse: true, native_followup_reference: true,
    revoked_quote_cleared: true, draft_restored: true, draft_submitted: false,
    original_message_id: records[0].message_id }
  atomicJson(join(directory, 'browser-evidence.json'), evidence)
  console.log(JSON.stringify(evidence))
} finally {
  websocket?.close()
  child.kill()
  await host.close()
}
