import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { openGroupHost } from './host.mjs'

const members = ['mem_shenbai', 'mem_bizai']
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

test('public HTTP contract preserves request identity, receipts, and cursor semantics', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'ah01-group-'))
  const turns = []
  const adapter = async ({ memberId, sessionRef, prompt, purpose }) => {
    const session = sessionRef ?? 'session-' + memberId
    turns.push({ memberId, session, prompt, purpose })
    return { session, received: true, terminal: true, evidence: { event: 'injected_test' },
      text: purpose === 'probe' ? 'ready' : memberId === members[1] ? 'SILENCE: 已有同伴回答' : '银杉库先核待复核件' }
  }
  const options = { directory, token: 'known-test-key', adapter, dataMode: 'injected_test' }
  let host = await openGroupHost(options)
  t.after(async () => {
    await host.close()
    rmSync(directory, { recursive: true, force: true })
  })
  async function call(path = '', body, { method, token = options.token } = {}) {
    const response = await fetch(host.url + '/api/v1/public-group' + path, {
      method: method ?? (body ? 'POST' : 'GET'),
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    })
    return { status: response.status, data: await response.json() }
  }
  assert.equal((await call()).data.available_native_count, 0)
  assert.equal((await call('/messages', { client_request_id: 'zero', body: '无成员' })).status, 409)
  assert.deepEqual(await call('/messages/missing/evidence', null, { token: 'untrusted' }),
    { status: 404, data: { error: 'not_found' } })
  for (const id of members) assert.equal((await call('/lab/probe', { member_id: id })).status, 200)
  const before = (await call()).data
  assert.equal(before.available_native_count, 2)
  assert.equal(before.data_mode, 'injected_test')
  assert.equal((await call('/changes?after=' + before.cursor)).data.type, 'no_change')

  const request = { client_request_id: 'req-1', body: '群聊', mentioned_member_ids: [members[0]] }
  const first = await call('/messages', request)
  assert.equal(first.status, 201)
  const id = first.data.message.message_id
  const same = await call('/messages', request)
  assert.equal(same.status, 200)
  assert.equal(same.data.message.message_id, id)
  assert.equal(same.data.deduplicated, true)
  assert.equal((await call('/messages', { ...request, body: '异义' })).data.error, 'request_conflict')
  assert.equal((await call('/messages', { ...request, client_request_id: 'req-2' })).status, 201)

  let evidence
  for (let i = 0; i < 100; i++) {
    evidence = (await call('/messages/' + id + '/evidence')).data
    if (evidence.message.receipt.deliveries.every(d => d.outcome_kind !== 'pending')) break
    await sleep(10)
  }
  assert.deepEqual(evidence.message.receipt.deliveries.map(d => d.outcome_kind), ['replied', 'legitimate_silence'])
  assert.equal(evidence.message.receipt.deliveries[1].native_evidence.event, 'injected_test')
  assert.equal(turns.filter(turn => turn.purpose === 'chat').length, 4)
  const changes = (await call('/changes?after=' + before.cursor)).data
  assert.equal(changes.type, 'group.changed')
  assert.ok(changes.upsert_messages.some(m => m.author.member_id === members[0]))
  const reply = changes.upsert_messages.find(m => m.author.member_id === members[0])
  assert.equal(reply.reply_to.message_id, id)
  assert.equal(reply.author.native_origin.session_ref, 'session-' + members[0])
  assert.deepEqual(await call('/messages/' + id + '/evidence', null, { token: 'untrusted' }),
    await call('/messages/missing/evidence', null, { token: 'untrusted' }))
  assert.equal((await call('/lab/background', { source_message_id: id })).data.reason, 'unattended_disabled')

  const cursor = (await call()).data.cursor
  const stream = await fetch(host.url + '/api/v1/public-group/events?after=' + cursor,
    { headers: { authorization: 'Bearer ' + options.token }, signal: AbortSignal.timeout(4000) })
  assert.equal(stream.headers.get('content-type'), 'text/event-stream; charset=utf-8')
  const reader = stream.body.getReader()
  const decoder = new TextDecoder()
  await call('/lab/hide', { message_id: id })
  let received = ''
  while (!received.includes('data: ')) {
    const frame = await reader.read()
    assert.equal(frame.done, false)
    received += decoder.decode(frame.value, { stream: true })
  }
  try {
    const delta = JSON.parse(received.split('\n').find(line => line.startsWith('data: ')).slice(6))
    assert.equal(delta.type, 'group.changed')
    assert.equal(delta.from_cursor, cursor)
    assert.ok(delta.remove_message_ids.includes(id))
    assert.ok(delta.remove_message_ids.includes(reply.message_id))
    assert.deepEqual(await call('/messages/' + id + '/evidence'), await call('/messages/missing/evidence'))
  } finally {
    await reader.cancel()
  }

  await host.close()
  host = await openGroupHost(options)
  assert.equal((await call()).data.available_native_count, 0)
  const history = (await call('/messages')).data.messages
  assert.deepEqual(history.filter(m => m.author.member_id === 'mem_jia').map(m => m.body), ['群聊'])
  assert.ok(!history.some(m => m.message_id === reply.message_id))
})

test('transport loss keeps the original attempt unknown without muting independent direct chat', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'ah01-unknown-'))
  let calls = 0
  const token = 'another-test-key'
  const host = await openGroupHost({ directory, token, dataMode: 'injected_test',
    adapter: async ({ memberId, purpose, sessionRef }) => {
      const session = sessionRef ?? 'native-' + memberId
      if (purpose === 'probe') return { session, received: true, terminal: true, text: 'ready' }
      calls++
      return memberId === members[0] ? { session, received: true, terminal: false }
        : { session, received: true, terminal: true, text: '另一路可以继续' }
    } })
  t.after(async () => {
    await host.close()
    rmSync(directory, { recursive: true, force: true })
  })
  async function request(path, method, body) {
    const response = await fetch(host.url + '/api/v1/public-group' + path, {
      method, headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    })
    return { status: response.status, data: await response.json() }
  }
  for (const id of members) await request('/lab/probe', 'POST', { member_id: id })
  const payload = { client_request_id: 'unknown-test', body: '仅用合成资料', mentioned_member_ids: [members[0]] }
  const submit = await request('/messages', 'POST', payload)
  const id = submit.data.message.message_id
  let row
  for (let i = 0; i < 100; i++) {
    row = (await request('/messages/' + id + '/evidence', 'GET')).data.message
    if (row.receipt.deliveries.every(delivery => delivery.outcome_kind !== 'pending')) break
    await sleep(10)
  }
  const [unknown, completed] = row.receipt.deliveries
  assert.equal(unknown.outcome_kind, 'unknown_outcome')
  assert.equal(unknown.delivery_state, 'delivered')
  assert.ok(unknown.attempt_id)
  assert.equal(completed.outcome_kind, 'replied')
  const resend = await request('/messages', 'POST', payload)
  assert.equal(resend.status, 200)
  assert.equal(resend.data.message.receipt.deliveries[0].attempt_id, unknown.attempt_id)
  assert.equal(calls, 2)
  assert.equal((await request('/controls', 'PATCH', { unattended_proactive_enabled: true })).data.unattended_proactive_enabled, true)
  assert.equal((await request('/lab/background', 'POST', { source_message_id: id })).data.reason, 'unattended_budget_zero')
  assert.equal(calls, 2)
})
