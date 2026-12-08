import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { atomicJson, hash } from '../hub.mjs'
import { openGroupHost } from './host.mjs'
import { liveAdapter } from './native.mjs'

const name = process.argv[2]
if (!/^[a-z0-9][a-z0-9-]{0,49}$/.test(name ?? '')) throw Error('Usage: node group/verify-live.mjs <sample-name>')
const directory = join(fileURLToPath(new URL('../.local/public-group/', import.meta.url)), name)
const [dsh, codex] = ['mem_shenbai', 'mem_bizai']
const options = { directory, adapter: liveAdapter(join(directory, 'native'), {
  holdRequest: ({ memberId, prompt }) => memberId === codex && prompt.includes('U-17'),
}) }
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
if (existsSync(join(directory, 'public-group.sqlite'))) throw new Error('Existing sample. Verify its original evidence or use a new name.')
let host = await openGroupHost(options)

async function request(route = '', body, method = body ? 'POST' : 'GET', authorized = true) {
  const headers = { 'content-type': 'application/json' }
  if (authorized) headers.authorization = 'Bearer ' + host.token
  const reply = await fetch(host.url + '/api/v1/public-group' + route, { method, headers,
    body: body ? JSON.stringify(body) : undefined })
  return { status: reply.status, body: await reply.json() }
}

async function send(id, body, mentions = [], quote = null) {
  const result = await request('/messages', { client_request_id: id, body, mentioned_member_ids: mentions, reply_to_message_id: quote })
  assert.equal(result.status, 201)
  const msg = result.body.message
  console.log(JSON.stringify({ accepted: id, message_id: msg.message_id }))
  for (let i = 0; i < 480; i++) {
    const view = (await request('/messages/' + msg.message_id + '/evidence')).body.message
    if (view.receipt.deliveries.every(row => row.outcome_kind !== 'pending')) {
      console.log(JSON.stringify({ finished: id, outcomes: view.receipt.deliveries.map(row => [row.member_id, row.outcome_kind]) }))
      return view
    }
    await sleep(500)
  }
  throw new Error('Wait limit for ' + id)
}

function outcomes(message) { return Object.fromEntries(message.receipt.deliveries.map(row => [row.member_id, row.outcome_kind])) }
function sanitized({ session_ref, ...row }) {
  return { ...row, session_sha256: session_ref && hash(session_ref) }
}

try {
  const initial = (await request()).body
  assert.equal(initial.available_native_count, 0)
  const probes = []
  for (const member_id of [dsh, codex]) {
    const result = (await request('/lab/probe', { member_id })).body
    probes.push(sanitized(result))
    console.log(JSON.stringify({ probe: member_id, availability: result.availability, received: result.received, terminal: result.terminal }))
    assert.equal(result.availability, 'available')
  }
  const ready = (await request()).body
  assert.equal(ready.available_native_count, 2)
  const firstText = '@深白 @闭崽 合成盘点：银杉库 14 件，河湾库 9 件。深白先说合计，闭崽再顺着深白的算法给一个核验建议。各用一句。'
  const first = await send('f1-first', firstText, [dsh, codex])
  const latest = (await request('/messages')).body.messages
  const dshReply = latest.find(message => message.message_id === first.receipt.deliveries.find(row => row.member_id === dsh).reply_message_id)
  const codexReply = latest.find(message => message.message_id === first.receipt.deliveries.find(row => row.member_id === codex).reply_message_id)
  assert.ok(dshReply && codexReply, 'both native agents must reply')
  assert.equal(codexReply.natural_followup_of_message_id, dshReply.message_id)
  assert.equal(dshReply.reply_to.message_id, first.message_id)
  const duplicate = await request('/messages', { client_request_id: 'f1-first', body: firstText, mentioned_member_ids: [codex, dsh] })
  assert.equal(duplicate.status, 200)
  assert.equal(duplicate.body.message.message_id, first.message_id)
  assert.equal((await request('/messages', { client_request_id: 'f1-first', body: '改变请求' })).body.error, 'request_conflict')
  const background = (await request('/lab/background', { source_message_id: first.message_id })).body
  assert.equal(background.reason, 'unattended_disabled')
  assert.equal((await request('/controls', { unattended_proactive_enabled: true }, 'PATCH')).body.unattended_proactive_enabled, true)
  const budgetGuard = (await request('/lab/background', { source_message_id: first.message_id })).body
  assert.equal(budgetGuard.reason, 'unattended_budget_zero')
  assert.equal((await request('/controls', { unattended_proactive_enabled: false }, 'PATCH')).body.unattended_proactive_enabled, false)
  const silence = await send('f2-silence', '@深白 只请你先确认银杉库是 14 件；闭崽如果已有足够依据、没有补充，可以自行选择保持安静。', [dsh], dshReply.message_id)
  const unknown = await send('f2-unknown', '合成观察编号 U-17。请两位用一句话确认上文两库总数。', [codex])
  assert.equal(outcomes(unknown)[codex], 'unknown_outcome')
  await request('/lab/suspend', { member_id: codex })
  assert.equal((await request()).body.available_native_count, 1)
  const single = await send('f3-one', '@深白 合成材料中的河湾库件数再说一遍即可。', [dsh])
  assert.equal(outcomes(single)[dsh], 'replied')
  await request('/lab/suspend', { member_id: dsh })
  assert.equal((await request()).body.available_native_count, 0)
  const zero = await request('/messages', { client_request_id: 'f3-zero', body: '这条应留在本机草稿' })
  assert.equal(zero.body.error, 'no_live_member')
  const retained = (await request('/messages')).body.messages
  assert.ok(!retained.some(msg => msg.client_request_id === 'f3-zero'))
  assert.deepEqual(await request('/messages/' + first.message_id + '/evidence', null, 'GET', false),
    await request('/messages/missing/evidence', null, 'GET', false))
  const beforeHide = (await request()).body.cursor
  await request('/lab/hide', { message_id: first.message_id })
  assert.deepEqual(await request('/messages/' + first.message_id + '/evidence'), await request('/messages/missing/evidence'))
  const delta = (await request('/changes?after=' + beforeHide)).body
  assert.ok(delta.remove_message_ids.includes(first.message_id))
  const afterHide = (await request('/messages')).body.messages
  assert.ok(!afterHide.some(msg => msg.message_id === dshReply.message_id))
  assert.ok(afterHide.some(msg => msg.message_id === single.message_id))
  await host.close()
  host = await openGroupHost(options)
  const afterRestart = (await request()).body
  assert.equal(afterRestart.available_native_count, 0)
  assert.deepEqual(afterRestart.messages, afterHide)
  function evidence(message) {
    return { message_id: message.message_id, outcomes: outcomes(message),
      deliveries: message.receipt.deliveries.map(({ native_binding, ...row }) => ({
        ...row, native_binding: native_binding ? sanitized(native_binding) : null,
      })) }
  }
  const evidenceReport = { sample: name, probes, f1: evidence(first), f2Silence: evidence(silence),
    f2Unknown: evidence(unknown), f2Background: [background, budgetGuard], f3Single: evidence(single),
    f3: { readiness: [ready.available_native_count, 1, afterRestart.available_native_count],
      retained_count: afterRestart.messages.length, recovered_after_restart: true, audience_rechecked: true, zero_submit: zero.body.error },
    nativeReplies: [dshReply, codexReply].map(message => ({ id: message.message_id,
      member_id: message.author.member_id, origin: sanitized(message.author.native_origin),
      quote: message.reply_to.message_id, body: message.body })) }
  atomicJson(join(directory, 'group-evidence.json'), evidenceReport)
  console.log(JSON.stringify({ report: join(directory, 'group-evidence.json'), f2Silence: outcomes(silence), f3: evidenceReport.f3 }))
} finally {
  await host.close()
}
