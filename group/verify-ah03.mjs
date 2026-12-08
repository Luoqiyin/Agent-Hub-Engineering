import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import { openGroupHost } from './host.mjs'

const prefix = '/api/v1/public-group'
const parent = resolve(tmpdir())
const directory = mkdtempSync(join(parent, 'agent-hub-ah03-'))
const member = 'mem_shenbai'
const other = 'mem_bizai'
const results = []
const calls = []
// H-09 中间态用：挂住一次派发，让投递停在初始 pending，读完再放行终态。
// 只在测试适配器里挂起，不改 host.mjs / group.mjs / state.mjs 任何业务逻辑。
let holdGate = null
const options = { directory, dataMode: 'injected_test', async adapter(input) {
  const { memberId, sessionRef, purpose, prompt } = input
  calls.push({ memberId, purpose, attemptId: input.attemptId })
  if (holdGate && purpose !== 'probe') await holdGate.promise
  return {
    session: sessionRef ?? 'ah03-fixture-' + memberId, received: true, terminal: true,
    text: purpose === 'probe' ? 'ready' : prompt.includes('合成静默') ? 'SILENCE: fixture declined' : '合成回复',
    evidence: { event: 'injected_ah03_fixture' },
  }
} }
let host = await openGroupHost(options)
let open = true

async function call(path = '', { body, method = body ? 'POST' : 'GET', authorized = true } = {}) {
  const response = await fetch(host.url + prefix + path, {
    method, headers: {
      ...(authorized ? { authorization: 'Bearer ' + host.token } : {}),
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  })
  return { status: response.status, body: await response.json() }
}

async function check(cases, evaluate) {
  try {
    results.push({ cases, status: 'PASS', observed: await evaluate() })
  } catch (error) {
    results.push({ cases, status: 'FAIL', reason: error.message })
    throw error
  }
}

async function settle(id) {
  for (let i = 0; i < 100; i++) {
    const response = await call('/messages/' + id + '/evidence')
    assert.equal(response.status, 200)
    if (response.body.message.receipt.deliveries.every(d => d.outcome_kind !== 'pending')) return response.body.message
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  throw Error('Fixture receipt did not settle')
}

async function readSse(lastId) {
  const response = await fetch(host.url + prefix + '/events', { headers: {
    authorization: 'Bearer ' + host.token, 'last-event-id': lastId,
  }, signal: AbortSignal.timeout(5000) })
  assert.equal(response.status, 200)
  assert.match(response.headers.get('content-type'), /^text\/event-stream/)
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let text = ''
  try {
    while (!text.includes('data: ') || !text.includes('\n\n', text.indexOf('data: '))) {
      const chunk = await reader.read()
      assert.equal(chunk.done, false)
      text += decoder.decode(chunk.value, { stream: true })
    }
    const event = JSON.parse(text.split('\n').find(row => row.startsWith('data: ')).slice(6))
    assert.ok(text.includes('id: ' + event.cursor))
    return event
  } finally { await reader.cancel() }
}

function payload(id, body, replyTo = null) {
  return { client_request_id: id, body, mentioned_member_ids: [member], reply_to_message_id: replyTo }
}

// 轮询直到条件成立（H-09 中间态用）
async function until(label, predicate, tries = 200) {
  for (let i = 0; i < tries; i++) {
    const value = await predicate()
    if (value) return value
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  throw Error('Timed out waiting for ' + label)
}

try {
  const initial = (await call()).body
  await check(['H-01', 'H-08:HTTP'], async () => {
    assert.equal(initial.group_id, 'public_group_main')
    assert.equal(initial.data_mode, 'injected_test')
    assert.equal(initial.available_native_count, 0)
    assert.equal(initial.readiness_level, 'degraded_zero')
    assert.equal(initial.unattended_proactive_enabled, false)
    assert.equal(typeof initial.cursor, 'string')
    assert.ok(initial.cursor)
    assert.deepEqual(initial.messages, [])
    assert.equal(initial.members.filter(row => row.kind === 'native_agent' && row.native_binding.evidence_level === 'UNKNOWN').length, 2)
    const rejected = await call('/messages', { body: payload('draft-probe', '合成草稿') })
    assert.deepEqual(rejected, { status: 409, body: { error: 'no_live_member' } })
    assert.deepEqual((await call('/messages')).body.messages, [])
    return { initial_members_available: 0, history_count: 0, rejected: rejected.body.error }
  })

  const probe = await call('/lab/probe', { body: { member_id: member } })
  assert.equal(probe.status, 200)
  assert.equal(probe.body.availability, 'available')
  const submitted = payload('h-first', '合成盘点', null)
  let first
  let second
  await check(['H-06', 'H-07', 'H-02'], async () => {
    const created = await call('/messages', { body: submitted })
    assert.equal(created.status, 201)
    assert.ok(created.body.ok)
    assert.equal(created.body.deduplicated, false)
    first = await settle(created.body.message.message_id)
    const again = await call('/messages', { body: submitted })
    assert.equal(again.status, 200)
    assert.equal(again.body.deduplicated, true)
    assert.equal(again.body.message.message_id, first.message_id)
    assert.equal(again.body.message.receipt.deliveries[0].attempt_id, first.receipt.deliveries[0].attempt_id)
    const conflict = await call('/messages', { body: { ...submitted, body: '不同语义' } })
    assert.deepEqual(conflict, { status: 409, body: { error: 'request_conflict' } })
    const independent = await call('/messages', { body: { ...submitted, client_request_id: 'h-second' } })
    assert.equal(independent.status, 201)
    second = await settle(independent.body.message.message_id)
    assert.notEqual(second.message_id, first.message_id)
    assert.notEqual(second.receipt.deliveries[0].action_id, first.receipt.deliveries[0].action_id)
    const history = (await call('/messages')).body
    assert.ok(history.cursor)
    assert.deepEqual(history.messages.filter(row => row.author.member_id === 'mem_jia').map(row => row.message_id),
      [first.message_id, second.message_id])
    assert.equal(calls.filter(row => row.purpose === 'chat').length, 2)
    return { created: 201, replay: 200, conflict: 409, distinct_equal_text: 2, downstream_calls: 2 }
  })

  await check(['H-03', 'H-11'], async () => {
    const route = '/messages/' + first.message_id + '/evidence'
    assert.equal((await call(route)).status, 200)
    assert.deepEqual(await call(route, { authorized: false }), await call('/messages/missing/evidence', { authorized: false }))
    const quotedPost = await call('/messages', { body: payload('h-quote', '合成静默', first.message_id) })
    assert.equal(quotedPost.status, 201)
    const quoted = await settle(quotedPost.body.message.message_id)
    assert.equal(quoted.reply_to.message_id, first.message_id)
    assert.equal(quoted.receipt.deliveries[0].outcome_kind, 'legitimate_silence')
    assert.ok(quoted.receipt.deliveries[0].observed_at)
    assert.equal(quoted.receipt.deliveries[1].member_id, other)
    assert.equal(quoted.receipt.deliveries[1].outcome_kind, 'unreachable')
    assert.equal((await call('/lab/hide', { body: { message_id: first.message_id } })).status, 200)
    assert.deepEqual(await call(route), await call('/messages/missing/evidence'))
    const qualified = (await call('/messages/' + quoted.message_id + '/evidence')).body.message
    assert.equal(qualified.reply_to, null)
    assert.ok((await call('/messages')).body.messages.some(row => row.message_id === second.message_id))
    return { authorized: 200, missing_or_restricted: 404, quote_cleared: true, independent_history_retained: true,
      observed_fixture_outcomes: ['legitimate_silence', 'unreachable'] }
  })

  // H-09 中间态：派发已登记、注入适配器故意不给终态 => 投递停在初始 pending；放行终态后再读 => 转终态。
  // 只挂测试适配器，不动 host.mjs / group.mjs / state.mjs。本块必须位于 H-04/H-05 重开 host 之前，
  // 因为 openGroup() 启动时会把遗留 pending 转成 unknown_outcome。
  await check(['H-09:pending'], async () => {
    let release
    const gate = { promise: new Promise(resolve => { release = resolve }), release: () => release() }
    holdGate = gate
    let submitting
    try {
      submitting = call('/messages', { body: payload('h-pending', '合成挂起：本步先不给终态') })
      const deliveryOf = async id => {
        const response = await call('/messages/' + id + '/evidence')
        if (response.status !== 200) return null
        return (response.body.message.receipt?.deliveries || []).find(row => row.member_id === member) ?? null
      }
      const atPending = await until('pending 投递出现', async () => {
        for (const row of (await call('/messages')).body.messages ?? []) {
          const delivery = await deliveryOf(row.message_id)
          if (delivery?.outcome_kind === 'pending') return { messageId: row.message_id, delivery }
        }
        return null
      })
      // 中间态的可观察形状：尝试已预留，但原生证据与回复都还没有
      assert.equal(atPending.delivery.outcome_kind, 'pending')
      assert.equal(atPending.delivery.delivery_state, 'dispatched')
      assert.equal(atPending.delivery.native_evidence, null, '中间态不应已有原生证据')
      assert.equal(atPending.delivery.reply_message_id, null, '中间态不应已有回复')
      assert.ok(atPending.delivery.attempt_id, '中间态应已预留原生尝试')
      assert.ok(atPending.delivery.observed_at, '中间态应带观测时点')
      const reserved = atPending.delivery.attempt_id
      holdGate = null
      gate.release()
      const created = await submitting
      assert.equal(created.status, 201)
      const atTerminal = await until('终态投递出现', async () => {
        const delivery = await deliveryOf(atPending.messageId)
        return delivery && delivery.outcome_kind !== 'pending' ? delivery : null
      })
      assert.equal(atTerminal.outcome_kind, 'replied')
      assert.equal(atTerminal.attempt_id, reserved, '放行后应沿原尝试，不得新立')
      assert.ok(atTerminal.reply_message_id, '终态应有回复')
      assert.ok(atTerminal.native_evidence, '终态应有原生证据')
      return {
        pending_outcome: 'pending', pending_delivery_state: 'dispatched',
        pending_reserved_attempt: Boolean(reserved), pending_had_native_evidence: false,
        id_had_observed_at: Boolean(atPending.delivery.observed_at),
        terminal_outcome: atTerminal.outcome_kind,
        terminal_same_attempt: atTerminal.attempt_id === reserved,
      }
    } finally {
      // 断言失败也必须放行，否则适配器永挂、host.close() 会等 lane 等到进程被外部杀掉
      holdGate = null
      gate.release()
    }
  })

  await check(['H-04', 'H-05'], async () => {
    const snapshot = (await call()).body
    const unchanged = (await call('/changes?after=' + snapshot.cursor)).body
    assert.equal(unchanged.type, 'no_change')
    const locked = await call('/controls', { method: 'PATCH', body: { unattended_proactive_enabled: true }, authorized: false })
    assert.equal(locked.status, 404)
    const change = await call('/controls', { method: 'PATCH', body: { unattended_proactive_enabled: true } })
    assert.equal(change.status, 200)
    assert.equal(change.body.unattended_proactive_enabled, true)
    const delta = (await call('/changes?after=' + snapshot.cursor)).body
    assert.equal(delta.type, 'group.changed')
    assert.equal(delta.from_cursor, snapshot.cursor)
    assert.equal(delta.group.unattended_proactive_enabled, true)
    assert.deepEqual(await readSse(snapshot.cursor), delta)
    const reset = await readSse('unknown-or-expired-cursor')
    assert.equal(reset.type, 'snapshot.reset')
    assert.equal(reset.snapshot.cursor, reset.cursor)
    assert.equal(reset.snapshot.unattended_proactive_enabled, true)
    await host.close()
    open = false
    host = await openGroupHost(options)
    open = true
    assert.equal((await call()).body.unattended_proactive_enabled, true)
    return { frames: [unchanged.type, delta.type, reset.type], sse_last_event_id: true,
      unauthorized: locked.status, effective_control_persists_after_reopen: true }
  })

  results.push({ cases: ['H-08:draft', 'H-09', 'H-10'], status: 'OTHER_EVIDENCE',
    location: 'group/INTEGRATION.md and group/evidence/f1-f3-02.json',
    meaning: '本入口补了注入收据和 HTTP；草稿及具名原生证据按各自运行记录核。' })
  results.push({ cases: ['H-12'], status: 'SKIP',
    reason: '群聊完整 V11 A/C 结论接口尚未提供。只重连不提升证据结论。' })
} catch (error) {
  if (!results.some(row => row.status === 'FAIL')) results.push({ status: 'FAIL', reason: error.message })
  process.exitCode = 1
} finally {
  if (open) await host.close()
  const local = relative(parent, resolve(directory))
  if (/^agent-hub-ah03-[A-Za-z0-9]+$/.test(local)) rmSync(directory, { recursive: true, force: true })
  console.log(JSON.stringify({ transport: 'loopback HTTP/SSE', auth: 'per-run local bearer', native_adapter: 'injected_test',
    real_model_calls: 0, results }, null, 2))
}
