import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { budgetPercentFor, detectedAccountCount, openGroup, paceBudgetPercent, parseQuietHours, quietRemainingMs } from './group.mjs'
import { budgetStart } from './quota.mjs'
import { rosterFor } from './state.mjs'

// 零模型：注入适配器与注入额度，不启动任何原生成员。

const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
async function until(check, ms = 3000) {
  for (let spent = 0; spent < ms; spent += 10) {
    if (check()) return
    await wait(10)
  }
  assert.fail('等待超时')
}

const fresh = () => new Date().toISOString()
const allowed = { readQuota: async () => ({ status: 'allowed', observed_at: fresh(), windows: [{ key: 'five_hour', used_percent: 40 }] }) }

/** script(memberId, purpose, prompt, turnIndex) → 回复文字；返回 null 表示沉默 */
async function setup(t, { script, quota = allowed, enabled = true, idle = { first: 60_000, max: 60_000 } }) {
  const directory = mkdtempSync(join(tmpdir(), 'ah01-autonomy-'))
  const turns = []
  const adapter = async ({ memberId, sessionRef, purpose, prompt }) => {
    const session = sessionRef ?? 'session-' + memberId
    if (purpose === 'probe') return { session, received: true, terminal: true, text: 'READY', evidence: { event: 'injected_test' } }
    const index = turns.length
    turns.push({ memberId, purpose, prompt })
    const text = await script(memberId, purpose, prompt, index)
    return { session, received: true, terminal: true, text: text ?? 'SILENCE: 这个话题我没有要补充的', evidence: { event: 'injected_test' } }
  }
  const group = openGroup({ directory, adapter, dataMode: 'injected_test', roster: rosterFor('mem_shenbai,mem_claude'),
    quota, idle })
  t.after(async () => {
    await group.close()
    rmSync(directory, { recursive: true, force: true })
  })
  await group.probe('mem_shenbai')
  await group.probe('mem_claude')
  if (enabled) group.controls(true)
  let requests = 0
  const say = (body, id = 'req-' + ++requests) => group.submit({ client_request_id: id, body, mentioned_member_ids: [] })
  const messages = () => group.snapshot().messages
  return { group, turns, say, messages }
}

test('with unattended chat on, members keep talking with no turn cap until they all choose silence', async t => {
  const { turns, say, messages } = await setup(t, {
    // 两人轮流说满 7 句，第 8 句起都沉默：超过任何固定轮数也不被截断
    script: (_member, _purpose, _prompt, index) => (index < 7 ? `第 ${index + 1} 句` : null),
  })
  say('你们两个自己聊一聊吧')
  await until(() => turns.length >= 8)
  await wait(50)
  const spoken = messages().filter(message => message.author.kind === 'native_agent').map(message => message.body)
  assert.deepEqual(spoken, ['第 1 句', '第 2 句', '第 3 句', '第 4 句', '第 5 句', '第 6 句', '第 7 句'])
  // 每一句之后都轮到另一位：深白、Claude 交替，而不是同一人连说
  assert.deepEqual(turns.slice(0, 7).map(turn => turn.memberId),
    ['mem_shenbai', 'mem_claude', 'mem_shenbai', 'mem_claude', 'mem_shenbai', 'mem_claude', 'mem_shenbai'])
  // 成员之间的回合告诉对方这是自由交流、可以换话题或结束
  assert.match(turns[2].prompt, /成员之间的自由交流/)
  // 没话说就不回，不要宣布收尾（甲 12-08：真人不会说「这个话题聊到这」）
  assert.match(turns[2].prompt, /不要宣布收尾/)
  assert.doesNotMatch(turns[0].prompt, /成员之间的自由交流/)
  assert.equal(turns.length, 8) // 第 7 句之后对方选择沉默，话题结束
})

test('with unattended chat off, members still pick up each other naturally, but nobody opens topics in the quiet (N19-V25)', async t => {
  const { turns, say, messages } = await setup(t, { enabled: false, idle: { first: 20, max: 20 },
    script: (_m, purpose, _q, index) => (purpose === 'chat' && index < 4 ? `回复 ${index + 1}` : null) })
  say('你们继续聊')
  await until(() => turns.length >= 5)
  await wait(150)
  assert.deepEqual(messages().filter(message => message.author.kind === 'native_agent').map(message => message.body),
    ['回复 1', '回复 2', '回复 3', '回复 4'])
  // 开关关着：提示词不说「甲不在看」；安静下来后也没有开新话题的机会
  assert.doesNotMatch(turns[2].prompt, /无人值守/)
  assert.equal(turns.filter(turn => turn.purpose === 'topic').length, 0)
})

test('switching unattended chat off does not cut a conversation that is already going', async t => {
  let release
  const gate = new Promise(resolve => { release = resolve })
  const { group, turns, say, messages } = await setup(t, {
    script: async (_m, _p, _q, index) => {
      if (index === 2) await gate
      return index < 4 ? `第 ${index + 1} 句` : null
    },
  })
  say('开始')
  await until(() => turns.length >= 3)
  group.controls(false)
  release()
  await until(() => turns.length >= 5)
  assert.ok(messages().some(message => message.body === '第 4 句'))
})

test('autonomous talk pauses when real quota is unknown or at the limit, but the human still gets answers', async t => {
  for (const quota of [null, { readQuota: async () => ({ status: 'unknown', reason: '服务未返回' }) },
    { readQuota: async () => ({ status: 'allowed', observed_at: fresh(), windows: [{ key: 'five_hour', used_percent: 92 }] }) },
    // 读数本身不高，但已经 20 分钟没更新：不当作仍然有效
    { readQuota: async () => ({ status: 'allowed', observed_at: new Date(Date.now() - 20 * 60_000).toISOString(), windows: [{ key: 'five_hour', used_percent: 5 }] }) },
    { readQuota: async () => ({ status: 'limited', windows: [] }) }]) {
    const { turns, say, messages } = await setup(t, { quota, script: (_m, _p, _q, index) => `回复 ${index + 1}` })
    say('大家好')
    await until(() => turns.length >= 2)
    await wait(80)
    assert.equal(turns.length, 2, '人类消息照常两人各回一次，额度读不到就不往下接')
    const guards = messages().flatMap(message => message.guard_events ?? [])
    assert.ok(guards.some(event => event.kind === 'resource_paused'), '暂停原因记录在消息上')
  }
})

test('the default budget follows how much of each quota window has passed (甲 2026-12-08)', () => {
  const now = Date.parse('2026-12-08T12:00:00Z')
  const hours = h => new Date(now + h * 60 * 60_000).toISOString()
  // 5 小时窗口过了 2.5 小时 → 50%；周窗口过了 3.5 天 → 50%
  assert.equal(paceBudgetPercent({ key: 'five_hour', resets_at: hours(2.5) }, now), 50)
  assert.equal(paceBudgetPercent({ key: 'weekly', resets_at: hours(3.5 * 24) }, now), 50)
  assert.equal(paceBudgetPercent({ key: 'five_hour', resets_at: hours(4) }, now), 20)
  // 窗口刚刷新：起步额度 5%（甲 12-08 定），之后按时间往上涨
  assert.equal(paceBudgetPercent({ key: 'five_hour', resets_at: hours(5) }, now), 5)
  assert.equal(paceBudgetPercent({ key: 'weekly', resets_at: hours(7 * 24 - 1) }, now), 5)
  // 月窗口按日历月往回推
  assert.equal(paceBudgetPercent({ key: 'monthly', resets_at: '2026-12-08T12:00:00Z' }, Date.parse('2026-11-23T12:00:00Z')), 50)
  // 算不出就给 null，不猜：没有刷新时间、窗口种类不认识
  assert.equal(paceBudgetPercent({ key: 'five_hour' }, now), null)
  assert.equal(paceBudgetPercent({ key: 'daily', resets_at: hours(1) }, now), null)
  // 刷新时间已过：整窗都算过去了
  assert.equal(paceBudgetPercent({ key: 'five_hour', resets_at: hours(-1) }, now), 100)
})

test('autonomous talk pauses once usage runs ahead of the time-based budget, and resumes while it stays under', async t => {
  const resetsIn = h => new Date(Date.now() + h * 60 * 60_000).toISOString()
  // 5 小时窗口才过 1 小时（预算 20%），已用 30%：超前了，成员间不往下接
  const ahead = { readQuota: async () => ({ status: 'allowed', observed_at: fresh(),
    windows: [{ key: 'five_hour', used_percent: 30, resets_at: resetsIn(4) }] }) }
  const paused = await setup(t, { quota: ahead, script: (_m, _p, _q, index) => `回复 ${index + 1}` })
  paused.say('大家好')
  await until(() => paused.turns.length >= 2)
  await wait(80)
  assert.equal(paused.turns.length, 2, '人类消息照常两人各回一次')
  const guards = paused.messages().flatMap(message => message.guard_events ?? [])
  assert.ok(guards.some(event => event.kind === 'resource_paused' && /超过按时间算的预算 20%/.test(event.reason)), '暂停原因写明预算')

  // 同样过了 1 小时，已用 10%：在预算内，成员之间照常接话
  const under = { readQuota: async () => ({ status: 'allowed', observed_at: fresh(),
    windows: [{ key: 'five_hour', used_percent: 10, resets_at: resetsIn(4) }, { key: 'weekly', used_percent: 30, resets_at: resetsIn(84) }] }) }
  const going = await setup(t, { quota: under, script: (_m, _p, _q, index) => index < 3 ? `回复 ${index + 1}` : null })
  going.say('大家好')
  await until(() => going.turns.length >= 3)
})

test('a new human message takes priority and stops the conversation already in progress', async t => {
  let release
  const gate = new Promise(resolve => { release = resolve })
  const { turns, say, messages } = await setup(t, {
    script: async (_member, _purpose, prompt, index) => {
      if (prompt.includes('插一句')) return '收到插话'
      if (index === 2) await gate // 第三句（成员间接话）进行中时，人类插话
      return index < 6 ? `第 ${index + 1} 句` : null
    },
  })
  say('你们聊')
  await until(() => turns.length >= 3)
  say('插一句')
  release()
  await until(() => messages().some(message => message.body === '收到插话'))
  await wait(100)
  const all = messages()
  const third = all.find(message => message.body === '第 3 句')
  // 进行中的那句照常落地，但旧话题不再从它往下接；下一条回复是给人类的
  assert.ok(third, '进行中的那句照常记录')
  assert.ok(!all.some(message => message.reply_to?.message_id === third.message_id), '旧话题没有从第 3 句继续')
  assert.equal(all[all.indexOf(third) + 1].body, '收到插话')
})

test('when the group is quiet a member may open a new topic, which the others can pick up', async t => {
  const { turns, messages } = await setup(t, {
    idle: { first: 30, max: 120 },
    script: (member, purpose, _prompt, index) => {
      if (purpose === 'topic') return member === 'mem_claude' ? '换个话题：你们觉得今天的界面怎么样？' : null
      return index < 4 && purpose === 'chat' ? '我觉得还行' : null
    },
  })
  await until(() => messages().some(message => message.body.startsWith('换个话题')))
  const topic = messages().find(message => message.body.startsWith('换个话题'))
  assert.equal(topic.author.member_id, 'mem_claude')
  assert.ok(turns.some(turn => turn.purpose === 'topic' && /安静了一阵/.test(turn.prompt)))
  await until(() => messages().some(message => message.body === '我觉得还行'))
})

test('nobody opening a topic doubles the wait before the next chance, so a quiet night does not burn quota', async t => {
  const { turns } = await setup(t, { idle: { first: 40, max: 160 }, script: () => null })
  await wait(400)
  const topics = turns.filter(turn => turn.purpose === 'topic').length
  // 间隔 40、80、160、160ms…：400ms 内最多约 4 轮 × 2 人，远少于按固定 40ms 的 10 轮
  assert.ok(topics >= 2 && topics <= 8, `实际 ${topics} 次`)
})

test('quiet hours are set by the user, may cross midnight, and say how long they still last', () => {
  assert.equal(parseQuietHours(null), null)
  assert.deepEqual(parseQuietHours({ start: '23:00', end: '08:00' }), { start: '23:00', end: '08:00' })
  for (const bad of [{ start: '25:00', end: '08:00' }, { start: '23:00' }, { start: '8:00', end: '09:00' }, { start: '10:00', end: '10:00' }, 'night']) {
    assert.throws(() => parseQuietHours(bad), /invalid_quiet_hours/)
  }
  const at = (h, m = 0) => new Date(2026, 11, 8, h, m)
  const night = { start: '23:00', end: '08:00' }
  assert.equal(quietRemainingMs(night, at(23, 30)), 8.5 * 60 * 60_000)
  assert.equal(quietRemainingMs(night, at(7, 0)), 60 * 60_000)
  assert.equal(quietRemainingMs(night, at(8, 0)), 0)
  assert.equal(quietRemainingMs(night, at(12, 0)), 0)
  const lunch = { start: '12:00', end: '13:30' }
  assert.equal(quietRemainingMs(lunch, at(12, 30)), 60 * 60_000)
  assert.equal(quietRemainingMs(lunch, at(14, 0)), 0)
  assert.equal(quietRemainingMs(null, at(3, 0)), 0)
})

test('during quiet hours nobody opens a topic, but the human still gets answers and members still pick up', async t => {
  const { group, turns, say, messages } = await setup(t, {
    idle: { first: 30, max: 120 },
    script: (_member, purpose, _prompt, index) => purpose === 'topic' ? '换个话题' : index < 3 ? `回复 ${index + 1}` : null,
  })
  // 把此刻前后各一小时设为休息时段
  const hm = d => String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0')
  const set = group.controls({ quiet_hours: { start: hm(new Date(Date.now() - 3600_000)), end: hm(new Date(Date.now() + 3600_000)) } })
  assert.ok(set.quiet_hours)
  assert.deepEqual(group.snapshot().quiet_hours, set.quiet_hours)
  assert.equal(group.snapshot().unattended_proactive_enabled, true, '只改时段，不动开关')
  await wait(200)
  assert.equal(turns.filter(turn => turn.purpose === 'topic').length, 0, '休息时段里没人开新话题')
  say('还醒着吗')
  await until(() => turns.length >= 3)
  assert.ok(messages().some(message => message.body === '回复 3'), '人类发话引出的成员互聊照常')
  // 取消休息时段：controls 只给 quiet_hours: null
  assert.equal(group.controls({ quiet_hours: null }).quiet_hours, null)
  assert.throws(() => group.controls({}), /invalid_control/)
})

test('a member repeating its own last line is treated as a technical fault and the chain stops', async t => {
  const { turns, say } = await setup(t, { script: member => (member === 'mem_shenbai' ? '同一句话' : '好的') })
  say('开始')
  await until(() => turns.length >= 3)
  await wait(120)
  // 深白答人类「同一句话」、Claude「好的」、深白再说「同一句话」→ 判为重复，停止
  assert.equal(turns.length, 3)
})

test('member cards carry the latest real quota reading, or say it is unknown', async t => {
  const { group } = await setup(t, { enabled: false, script: () => null,
    quota: { readQuota: async platform => (platform === 'dsh'
      ? { source: 'opencode-go-usage', observed_at: '2026-12-08T01:00:00.000Z', status: 'allowed',
          windows: [{ key: 'five_hour', used_percent: 3 }, { key: 'monthly', used_percent: 95 }], reason: null }
      : { status: 'unknown', windows: [], reason: '尚未收到读数' }) } })
  group.snapshot()
  await wait(30)
  const [dsh, claude] = group.snapshot().members.filter(member => member.kind === 'native_agent')
  assert.equal(dsh.quota.source, 'opencode-go-usage')
  assert.equal(dsh.quota.autonomy_allowed, false)
  assert.match(dsh.quota.autonomy_reason, /每月额度已用 95%/)
  assert.equal(claude.quota.status, 'unknown')
  assert.equal(JSON.stringify(group.snapshot()).includes('Bearer'), false)
})

// ── 月额度按自动识别的账号合计（甲 2026-12-08 定）──

const monthAhead = (used, days = 22) => ({ key: 'monthly', used_percent: used,
  resets_at: new Date(Date.now() + days * 24 * 60 * 60_000).toISOString() })

test('budgetPercentFor：月窗口放大到 N×100%，其它窗口与账号数无关', () => {
  const now = Date.parse('2026-12-08T12:00:00Z')
  const month = { key: 'monthly', resets_at: '2026-12-22T00:00:00Z' }
  const base = paceBudgetPercent(month, now)
  assert.ok(base !== null && base > 0 && base < 100, '前提：月预算算得出来')
  assert.equal(budgetPercentFor(month, 1, now), base, 'N=1 就是基准')
  assert.equal(budgetPercentFor(month, 2, now), Math.min(200, Math.round(base * 2 * 10) / 10))
  assert.equal(budgetPercentFor(month, 4, now), Math.min(400, Math.round(base * 4 * 10) / 10))
  // 5 小时与每周不受账号数影响
  const hourly = { key: 'five_hour', resets_at: new Date(now + 2.5 * 60 * 60_000).toISOString() }
  assert.equal(budgetPercentFor(hourly, 4, now), budgetPercentFor(hourly, 1, now))
  assert.equal(budgetPercentFor({ key: 'monthly' }, 2, now), null, '算不出来仍是 null')
  // 识别到的账号数：脏数据一律按 1
  assert.equal(detectedAccountCount(undefined), 1)
  assert.equal(detectedAccountCount('x'), 1)
  assert.equal(detectedAccountCount(0), 1)
  assert.equal(detectedAccountCount(3), 3)
})

// 一份两账号读数：accounts[0] 是当前账号，合并后的月窗口是合计
const twoAccounts = ({ total, currentMonthly }) => ({
  status: 'allowed', observed_at: fresh(), accounts_detected: 2, accounts_readable: 2,
  monthly_used_total: total, monthly_anchor: 'go-a',
  accounts: [
    { id: 'go-a', fingerprint: 'aaaa1111', current: true, ok: true, windows: [monthAhead(currentMonthly)] },
    { id: 'go-b', fingerprint: 'bbbb2222', current: false, ok: true, windows: [monthAhead(total - currentMonthly)] },
  ],
  windows: [monthAhead(total)],
})

test('识别到两个账号：合计在预算内就接话，合计超预算就暂停并写明「合计」', async t => {
  // 合计 50%，预算基准约 26%×2 ≈ 52% → 在预算内，成员之间照常接话
  const under = await setup(t, { quota: { readQuota: async () => twoAccounts({ total: 50, currentMonthly: 30 }) },
    script: (_m, _p, _q, i) => i < 4 ? `回复 ${i + 1}` : null })
  under.say('大家好')
  await until(() => under.turns.length >= 3)
  assert.ok(under.turns.length >= 3, '合计在预算内时成员之间照常接话')

  // 合计 70%，超预算 → 暂停；理由写成「每月合计」，免得和单账号读数混看
  const over = await setup(t, { quota: { readQuota: async () => twoAccounts({ total: 70, currentMonthly: 30 }) },
    script: (_m, _p, _q, i) => `回复 ${i + 1}` })
  over.say('大家好')
  await until(() => over.turns.length >= 2)
  await wait(80)
  assert.equal(over.turns.length, 2, '人类发话照常两人各回一次')
  const guards = over.messages().flatMap(message => message.guard_events ?? [])
  assert.ok(guards.some(e => e.kind === 'resource_paused' && /每月合计已用 70%/.test(e.reason)), '合计超预算要写明合计')
})

test('当前账号自己到 91% 时按 90% 硬上限暂停，理由不是预算那条', async t => {
  // 合计 95%，但当前账号自己 91% —— 硬上限只看当前账号
  const group = await setup(t, { quota: { readQuota: async () => twoAccounts({ total: 95, currentMonthly: 91 }) },
    script: (_m, _p, _q, i) => `回复 ${i + 1}` })
  group.say('大家好')
  await until(() => group.turns.length >= 2)
  await wait(80)
  const guards = group.messages().flatMap(message => message.guard_events ?? [])
  const paused = guards.find(e => e.kind === 'resource_paused' && /每月额度已用 91%/.test(e.reason))
  assert.ok(paused, '要被拦下，且用的是当前账号自己的 91%')
  // ★ 必须命中硬上限：出现「超过按时间算的预算」就说明硬上限没按当前账号判，而预算按的是合计 95%
  assert.doesNotMatch(paused.reason, /超过按时间算的预算/,
    '91% 应命中 90% 硬上限；出现预算字样说明硬上限没按当前账号读数判')
})

test('某个账号读不到时按未知暂停，并说出是哪个账号', async t => {
  const reading = {
    status: 'unknown', observed_at: null, windows: [], accounts_detected: 2, accounts_readable: 1,
    monthly_used_total: null,
    reason: '识别到 2 个账号，其中 go-b 读不到：用量接口返回 401',
    accounts: [
      { id: 'go-a', fingerprint: 'aaaa1111', current: true, ok: true, windows: [monthAhead(30)] },
      { id: 'go-b', fingerprint: 'bbbb2222', current: false, ok: false, windows: [], reason: '用量接口返回 401' },
    ],
  }
  const group = await setup(t, { quota: { readQuota: async () => reading }, script: (_m, _p, _q, i) => `回复 ${i + 1}` })
  group.say('大家好')
  await until(() => group.turns.length >= 2)
  await wait(80)
  const guards = group.messages().flatMap(message => message.guard_events ?? [])
  const paused = guards.find(e => e.kind === 'resource_paused')
  assert.ok(paused, '读不到就要暂停自主发言')
  assert.match(paused.reason, /go-b/, '要说清是哪个账号读不到')
})

test('只有一个账号时判定与原来一致，理由里不出现「合计」', async t => {
  const reading = { status: 'allowed', observed_at: fresh(), accounts_detected: 1, accounts_readable: 1,
    monthly_used_total: 50, monthly_anchor: 'go-a',
    accounts: [{ id: 'go-a', fingerprint: 'aaaa1111', current: true, ok: true, windows: [monthAhead(50)] }],
    windows: [monthAhead(50)] }
  const group = await setup(t, { quota: { readQuota: async () => reading }, script: (_m, _p, _q, i) => `回复 ${i + 1}` })
  group.say('大家好')
  await until(() => group.turns.length >= 2)
  await wait(80)
  const guards = group.messages().flatMap(message => message.guard_events ?? [])
  const paused = guards.find(e => e.kind === 'resource_paused' && /超过按时间算的预算/.test(e.reason))
  assert.ok(paused, '单账号超预算照旧暂停')
  assert.doesNotMatch(paused.reason, /合计/, '单账号不该出现「合计」字样')
})

test('订阅已结束的账号被排除出 N 与合计，成员卡上标出「订阅已结束」', async t => {
  // 配置里两个账号，其中一个订阅已结束 ⇒ N=1、合计只算可用那个
  const reading = {
    status: 'allowed', observed_at: fresh(),
    accounts_detected: 1, accounts_in_config: 2, accounts_ended: 1, accounts_readable: 1,
    monthly_used_total: 40, monthly_current: 40, monthly_anchor: 'go-a',
    accounts: [
      { id: 'go-a', fingerprint: 'aaaa1111', current: true, ok: true, ended: false,
        windows: [monthAhead(40)], reason: null, status_label: null },
      { id: 'go-b', fingerprint: 'bbbb2222', current: false, ok: false, ended: true,
        windows: [], reason: '订阅已结束（403）', status_label: '订阅已结束' },
    ],
    windows: [monthAhead(40)],
  }
  const { group, say } = await setup(t, { quota: { readQuota: async () => reading }, script: () => '回复' })
  say('大家好')
  await until(() => group.snapshot().members.some(member => member.quota?.accounts_ended === 1))

  const card = group.snapshot().members.find(member => member.member_id === 'mem_shenbai').quota
  assert.equal(card.accounts_detected, 1, 'N 不含订阅已结束的账号')
  assert.equal(card.accounts_in_config, 2, '但要让人知道配置里识别到 2 个')
  assert.equal(card.accounts_ended, 1)
  assert.equal(card.ended_accounts.length, 1)
  assert.equal(card.ended_accounts[0].id, 'go-b')
  assert.equal(card.ended_accounts[0].status_label, '订阅已结束', '卡上要标出「订阅已结束」')
})

// ── 窗口起点：接口给了就用接口的，没给才推算并标出来（甲 2026-12-08 定）──

test('budgetStart：接口给起点优先于时长，两者都没有才推算并标 derived', () => {
  const now = Date.parse('2026-12-08T12:00:00Z')
  // ① 接口直接给起点
  const withStart = { key: 'five_hour', resets_at: '2026-12-08T14:00:00Z', starts_at: '2026-12-08T10:30:00Z' }
  assert.deepEqual(budgetStart(withStart), { at: Date.parse('2026-12-08T10:30:00Z'), source: 'api' })
  // ② 接口给时长 3 小时（与推算的 5 小时不同）⇒ 预算必须按 3 小时算
  const withDuration = { key: 'five_hour', resets_at: '2026-12-08T14:00:00Z', window_minutes: 180 }
  assert.deepEqual(budgetStart(withDuration), { at: Date.parse('2026-12-08T11:00:00Z'), source: 'api' })
  assert.equal(paceBudgetPercent(withDuration, now), 33.3, '已过 1h / 接口给的 3h')
  // ③ 都没有 ⇒ 推算 5 小时，并标 derived
  const derived = { key: 'five_hour', resets_at: '2026-12-08T14:00:00Z' }
  assert.deepEqual(budgetStart(derived), { at: Date.parse('2026-12-08T09:00:00Z'), source: 'derived' })
  assert.equal(paceBudgetPercent(derived, now), 60, '已过 3h / 推算的 5h')
  // ④ 起点字段不合理（晚于刷新）就当没给，退回推算
  const badStart = { key: 'five_hour', resets_at: '2026-12-08T14:00:00Z', starts_at: '2026-12-08T15:00:00Z' }
  assert.equal(budgetStart(badStart).source, 'derived')
  // ⑤ 算不出来就给 null
  assert.deepEqual(budgetStart({ key: 'daily', resets_at: '2026-12-08T14:00:00Z' }), { at: null, source: null })
  assert.deepEqual(budgetStart({ key: 'five_hour' }), { at: null, source: null })
})

test('成员卡的窗口标出起点来源：接口给的写「起点来自接口」，推算的写「起点为推算」', async t => {
  const monthlyAhead2 = (minutes) => ({ key: 'monthly', used_percent: 10,
    resets_at: new Date(Date.now() + 22 * 24 * 60 * 60_000).toISOString(), window_minutes: minutes,
    start_source: minutes ? 'api' : 'derived' })
  const reading = { status: 'allowed', observed_at: fresh(), accounts_detected: 1, accounts_in_config: 1,
    accounts_ended: 0, monthly_used_total: 10, monthly_current: 10, monthly_anchor: 'go-a',
    accounts: [{ id: 'go-a', fingerprint: 'aaaa1111', current: true, ok: true, ended: false,
      windows: [monthlyAhead2(), monthlyAhead2(20160)], reason: null, status_label: null }],
    windows: [monthlyAhead2(), { key: 'five_hour', used_percent: 5, resets_at: new Date(Date.now() + 3 * 60 * 60_000).toISOString(),
      window_minutes: 180, start_source: 'api' }] }
  const { group, say } = await setup(t, { quota: { readQuota: async () => reading }, script: () => '回复' })
  say('大家好')
  await until(() => group.snapshot().members.some(member => member.quota?.windows?.length === 2))
  const card = group.snapshot().members.find(member => member.member_id === 'mem_shenbai').quota
  assert.equal(card.windows[0].start_source_label, '起点为推算')
  assert.equal(card.windows[1].start_source_label, '起点来自接口')
})
