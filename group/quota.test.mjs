import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { readQuota, recordClaudeQuota, resetQuotaCacheForTest } from './quota.mjs'

// 零模型：假 fetch、假密钥、注入的时钟与订阅解析，不发任何真实网络请求。

const FAKE_KEY = 'sk-fake-0000000000000000000000000000000000000000'
const BASE = 'http://proxy.test/zen/go/v1'

function subscription() {
  return { providerId: 'go-a', current: true,
    baseURL: BASE, apiKeyEnv: 'FAKE_API_KEY', credential: FAKE_KEY, provider: 'fake', model: 'fake-model' }
}

function fakeFetch(handler) {
  const calls = []
  const impl = async (url, init) => {
    calls.push({ url, init })
    return handler(url, init)
  }
  impl.calls = calls
  return impl
}

function jsonResponse(status, body) {
  const text = JSON.stringify(body ?? {})
  return { ok: status >= 200 && status < 300, status,
    async json() { return body }, async text() { return text } }
}

const RESETS = { rolling: 1796661000, weekly: 1797066000, monthly: 1799500000 }

test('dsh 走本机代理的用量接口，窗口归一化为 five_hour/weekly/monthly', async () => {
  resetQuotaCacheForTest()
  const fetchImpl = fakeFetch(() => jsonResponse(200, { usage: {
    rolling: { percent: 78, resetsAt: RESETS.rolling },
    weekly: { percent: 11, resetsAt: RESETS.weekly },
    monthly: { percent: 46, resetsAt: RESETS.monthly },
  } }))
  const quota = await readQuota('dsh', { fetchImpl, resolveSubscriptions: async () => [subscription()], now: () => 1_000_000 })

  assert.equal(quota.platform, 'dsh')
  assert.equal(quota.status, 'allowed')
  assert.equal(quota.windows.length, 3)
  assert.deepEqual(quota.windows.map(window => window.key), ['five_hour', 'weekly', 'monthly'])
  assert.equal(quota.windows[0].used_percent, 78)
  assert.equal(quota.windows[1].used_percent, 11)
  assert.match(quota.windows[0].resets_at, /^\d{4}-\d{2}-\d{2}T/)

  // 只打一次，且打的是本机代理的 /usage，带 Bearer
  assert.equal(fetchImpl.calls.length, 1)
  assert.equal(fetchImpl.calls[0].url, BASE + '/usage')
  assert.equal(fetchImpl.calls[0].init.headers.authorization, 'Bearer ' + FAKE_KEY)
})

test('用量接口回 ISO 字符串的 resetsAt 也要认（真实接口实测形状）', async () => {
  resetQuotaCacheForTest()
  // 2026-12-07 实测 opencode 返回的就是这种 ISO 字符串，不是秒数
  const fetchImpl = fakeFetch(() => jsonResponse(200, { usage: {
    rolling: { status: 'ok', percent: 3, resetsAt: '2026-12-07T17:47:09.000Z' },
    weekly: { status: 'ok', percent: 5, resetsAt: '2026-12-14T00:00:00.000Z' },
    monthly: { status: 'ok', percent: 47, resetsAt: '2026-12-30T13:07:42.000Z' },
  } }))
  const quota = await readQuota('dsh', { fetchImpl, resolveSubscriptions: async () => [subscription()], now: () => 7_000_000 })
  assert.equal(quota.status, 'allowed')
  assert.equal(quota.windows[0].resets_at, '2026-12-07T17:47:09.000Z')
  assert.equal(quota.windows[1].resets_at, '2026-12-14T00:00:00.000Z')
  assert.equal(quota.windows[2].used_percent, 47)
})

test('密钥不出现在返回值、原因和序列化结果里', async () => {
  resetQuotaCacheForTest()
  const fetchImpl = fakeFetch(() => jsonResponse(200, { usage: {
    rolling: { percent: 10, resetsAt: RESETS.rolling },
  } }))
  const quota = await readQuota('dsh', { fetchImpl, resolveSubscriptions: async () => [subscription()], now: () => 2_000_000 })
  const serialized = JSON.stringify(quota)
  assert.equal(serialized.includes(FAKE_KEY), false, '返回值里不得出现密钥')
  assert.equal(serialized.includes('credential'), false, '返回值里不得出现凭据字段')

  // 失败路径同样不得泄密钥
  resetQuotaCacheForTest()
  const failing = fakeFetch(() => { throw Error('connect ECONNREFUSED ' + FAKE_KEY) })
  const failed = await readQuota('dsh', { fetchImpl: failing, resolveSubscriptions: async () => [subscription()], now: () => 3_000_000 })
  assert.equal(failed.status, 'unknown')
  assert.equal(JSON.stringify(failed).includes(FAKE_KEY), false, '错误原因里不得出现密钥')
  assert.match(failed.reason, /已隐去/, '过长串应被隐去')
})

test('任一窗口到 100% 判 limited', async () => {
  resetQuotaCacheForTest()
  const fetchImpl = fakeFetch(() => jsonResponse(200, { usage: {
    rolling: { percent: 100, resetsAt: RESETS.rolling },
    weekly: { percent: 12, resetsAt: RESETS.weekly },
  } }))
  const quota = await readQuota('dsh', { fetchImpl, resolveSubscriptions: async () => [subscription()], now: () => 4_000_000 })
  assert.equal(quota.status, 'limited')
})

test('3 分钟内不重复查；失败也不连续重试', async () => {
  resetQuotaCacheForTest()
  let clock = 10_000_000
  const failing = fakeFetch(() => jsonResponse(503, {}))
  const options = { fetchImpl: failing, resolveSubscriptions: async () => [subscription()], now: () => clock }

  const first = await readQuota('dsh', options)
  const second = await readQuota('dsh', options)
  assert.equal(first.status, 'unknown')
  assert.equal(second.status, 'unknown')
  assert.equal(failing.calls.length, 1, '60 秒内第二次不得再发请求')
  assert.match(second.reason, /秒内不重复查询/)

  // 过了 3 分钟才允许再查
  clock += 181_000
  await readQuota('dsh', options)
  assert.equal(failing.calls.length, 2, '过了 3 分钟应允许再查一次')
})

test('claude 用回合里的 rate_limit_event，窗口映射为 five_hour/weekly', async () => {
  resetQuotaCacheForTest()
  const recorded = recordClaudeQuota({
    status: 'allowed',
    unifiedWindows: {
      five_hour: { utilization: 0.78, resetsAt: RESETS.rolling, status: 'allowed' },
      seven_day: { utilization: 0.11, resetsAt: RESETS.weekly, status: 'allowed' },
    },
  }, 5_000_000)
  assert.ok(recorded)
  assert.deepEqual(recorded.windows.map(window => window.key), ['five_hour', 'weekly'])
  assert.equal(recorded.windows[0].used_percent, 78)
  assert.equal(recorded.windows[1].used_percent, 11)

  const quota = await readQuota('claude', { claudeJsonPath: join(tmpdir(), 'no-such-claude.json'), collectFrames: noSpawn() })
  assert.equal(quota.platform, 'claude')
  assert.equal(quota.source, 'claude-stream-json')
  assert.equal(quota.status, 'allowed')
  assert.equal(quota.windows.length, 2)
})

test('没有新读数时，重置时间已过也不推定恢复（h3q9 QT03）', async () => {
  resetQuotaCacheForTest()
  // 记一条马上就会过期的读数
  const soon = Math.floor(Date.now() / 1000) + 1
  recordClaudeQuota({ unifiedWindows: { five_hour: { utilization: 1, resetsAt: soon, status: 'limited' } } }, Date.now() - 1000)
  await new Promise(resolve => setTimeout(resolve, 1200))
  const quota = await readQuota('claude', { claudeJsonPath: join(tmpdir(), 'no-such-claude.json'), collectFrames: noSpawn() })
  assert.equal(quota.status, 'limited', '重置时间已过也不得改成 allowed')
  assert.equal(quota.windows[0].used_percent, 100)
  assert.match(quota.reason, /不推定已恢复/)
})

test('没收到过读数的平台返回 unknown 并写明原因', async () => {
  resetQuotaCacheForTest()
  const claude = await readQuota('claude', { claudeJsonPath: join(tmpdir(), 'no-such-claude.json'), collectFrames: noSpawn() })
  assert.equal(claude.status, 'unknown')
  assert.match(claude.reason, /尚未收到/)

  const other = await readQuota('nobody')
  assert.equal(other.status, 'unknown')
})

test('取不到订阅配置时返回 unknown，不抛错', async () => {
  resetQuotaCacheForTest()
  const quota = await readQuota('dsh', {
    fetchImpl: fakeFetch(() => jsonResponse(200, {})),
    resolveSubscriptions: async () => { throw Error('HUB_DSH_MODULES 未设置') },
    now: () => 6_000_000,
  })
  assert.equal(quota.status, 'unknown')
  assert.match(quota.reason, /Go 订阅配置或本地凭据不可用/)
})

// ── Codex：只读本机会话记录 ─────────────────────────────────────────

function codexHome(files) {
  const root = mkdtempSync(join(tmpdir(), 'quota-codex-'))
  for (const [name, rows] of Object.entries(files)) {
    const path = join(root, 'sessions', '2026', '12', '07')
    mkdirSync(path, { recursive: true })
    writeFileSync(join(path, name), rows.map(row => JSON.stringify(row)).join('\n') + '\n', 'utf8')
  }
  return root
}

function tokenCount(at, primaryPercent, secondaryPercent, extra = {}) {
  return {
    timestamp: at,
    type: 'event_msg',
    payload: {
      type: 'token_count',
      rate_limits: {
        limit_id: 'codex',
        primary: { used_percent: primaryPercent, window_minutes: 300, resets_at: 1796663652 },
        secondary: { used_percent: secondaryPercent, window_minutes: 10080, resets_at: 1797043483 },
        plan_type: 'plus',
        rate_limit_reached_type: null,
        ...extra,
      },
    },
  }
}

test('codex 读本机记录：窗口映射与 observed_at 都用记录自己的时间', async () => {
  resetQuotaCacheForTest()
  const root = codexHome({ 'rollout-a.jsonl': [tokenCount('2026-12-07T13:34:02.259Z', 17, 97)] })
  try {
    const quota = await readQuota('codex', { codexHome: root, collectFrames: noSpawn(), now: () => Date.parse('2026-12-08T06:00:00Z') })
    assert.equal(quota.platform, 'codex')
    assert.equal(quota.source, 'codex-local-session-record')
    // ★ 关键：不是读取时刻（99_000_000_000ms），而是读数记录的 timestamp
    assert.equal(quota.observed_at, '2026-12-07T13:34:02.259Z')
    assert.deepEqual(quota.windows.map(w => w.key), ['five_hour', 'weekly'])
    assert.equal(quota.windows[0].used_percent, 17)   // 300 分钟 → five_hour
    assert.equal(quota.windows[1].used_percent, 97)   // 10080 分钟 → weekly
    assert.equal(quota.windows[0].resets_at, '2026-12-07T17:14:12.000Z')
    assert.equal(quota.status, 'allowed', '97% 未到 100，判 allowed')
    assert.match(quota.reason, /记录时间距今 \d+(\.\d)? 小时/, '原因里要写出读数距现在多久')
    assert.match(quota.reason, /不据重置时间推定恢复/)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('codex 跨文件取「记录时间最晚」的那条，不是取文件最新', async () => {
  resetQuotaCacheForTest()
  const root = codexHome({
    'rollout-new-mtime.jsonl': [tokenCount('2026-12-07T09:00:00.000Z', 5, 40)],
    'rollout-old-mtime.jsonl': [tokenCount('2026-12-07T13:34:02.259Z', 17, 97)],
  })
  try {
    const quota = await readQuota('codex', { codexHome: root, collectFrames: noSpawn(), now: () => Date.parse('2026-12-08T06:00:00Z') })
    assert.equal(quota.observed_at, '2026-12-07T13:34:02.259Z')
    assert.equal(quota.windows[1].used_percent, 97)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('codex 同一文件里取最后一条读数', async () => {
  resetQuotaCacheForTest()
  const root = codexHome({ 'rollout-a.jsonl': [
    tokenCount('2026-12-07T08:00:00.000Z', 2, 30),
    tokenCount('2026-12-07T13:34:02.259Z', 17, 97),
  ] })
  try {
    const quota = await readQuota('codex', { codexHome: root, collectFrames: noSpawn(), now: () => Date.parse('2026-12-08T06:00:00Z') })
    assert.equal(quota.windows[0].used_percent, 17)
    assert.equal(quota.observed_at, '2026-12-07T13:34:02.259Z')
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('codex 有 rate_limit_reached_type 或 100% 判 limited', async () => {
  resetQuotaCacheForTest()
  const root = codexHome({ 'rollout-a.jsonl': [tokenCount('2026-12-07T13:00:00.000Z', 100, 100)] })
  try {
    const quota = await readQuota('codex', { codexHome: root, collectFrames: noSpawn(), now: () => Date.parse('2026-12-07T13:10:00Z') })
    assert.equal(quota.status, 'limited')
  } finally { rmSync(root, { recursive: true, force: true }) }

  resetQuotaCacheForTest()
  const root2 = codexHome({ 'rollout-b.jsonl': [
    tokenCount('2026-12-07T13:00:00.000Z', 10, 20, { rate_limit_reached_type: 'primary' }),
  ] })
  try {
    const quota = await readQuota('codex', { codexHome: root2, now: () => Date.parse('2026-12-07T13:10:00Z') })
    assert.equal(quota.status, 'limited', 'rate_limit_reached_type 非空要判 limited')
  } finally { rmSync(root2, { recursive: true, force: true }) }
})

test('codex 记录里没有读数时返回 unknown 并写原因', async () => {
  resetQuotaCacheForTest()
  const root = codexHome({ 'rollout-empty.jsonl': [{ timestamp: '2026-12-07T13:00:00.000Z', type: 'event_msg',
    payload: { type: 'token_count', info: {} } }] })
  try {
    const quota = await readQuota('codex', { codexHome: root, collectFrames: noSpawn(), now: () => 100_000_000 })
    assert.equal(quota.status, 'unknown')
    assert.equal(quota.observed_at, null)
    assert.match(quota.reason, /没有找到额度读数/)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('codex 目录不存在也不抛错，返回 unknown', async () => {
  resetQuotaCacheForTest()
  const quota = await readQuota('codex', { codexHome: join(tmpdir(), 'quota-codex-does-not-exist-xyz'), collectFrames: noSpawn(), now: () => 1 })
  assert.equal(quota.status, 'unknown')
  assert.match(quota.reason, /没有找到额度读数/)
})

test('codex 记录到 100% 但重置时间已过，也不推定恢复（QT03）', async () => {
  resetQuotaCacheForTest()
  // resets_at 1796663652 = 2026-12-07T17:14:12Z，now 远在其后
  const root = codexHome({ 'rollout-a.jsonl': [tokenCount('2026-12-07T13:00:00.000Z', 100, 100)] })
  try {
    const quota = await readQuota('codex', { codexHome: root, collectFrames: noSpawn(), now: () => Date.parse('2026-12-20T00:00:00Z') })
    assert.equal(quota.status, 'limited', '重置时间已过也不得改成 allowed')
    assert.equal(quota.windows[0].used_percent, 100)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

// ── 主动读数：Claude 引擎 get_usage / Codex app-server ─────────────
// 一律注入 collectFrames：测试里绝不真起引擎。

function noSpawn() {
  return async () => { throw Error('测试里不允许起子进程') }
}

/** 造一个假引擎：从 steps 里取回 request_id，按它回话。 */
function fakeClaudeEngine(buildResponse) {
  const calls = []
  const impl = async ({ steps }) => {
    const request = steps.map(([, payload]) => payload)
      .find(payload => payload && payload.type === 'control_request')
    calls.push(request)
    return buildResponse(request)
  }
  impl.calls = calls
  return impl
}

test('claude 主动读：走引擎 get_usage，source 与 observed_at 都用这次真实读到', async () => {
  resetQuotaCacheForTest()
  const engine = fakeClaudeEngine(request => [{
type: 'control_response',
    // 实测形状（Claude Code 2.1.335）：request_id 与 rate_limits 都在 response 里；utilization 已是百分数
    response: {
      subtype: 'success',
      request_id: request.request_id,
      response: {
        rate_limits_available: true,
        rate_limits: {
          five_hour: { utilization: 17, utilization_precise: 16.9, resets_at: '2026-12-08T11:20:00.429793+00:00', locked_reason: null },
          seven_day: { utilization: 42, utilization_precise: 42.2, resets_at: '2026-12-12T09:00:00.429817+00:00', locked_reason: null },
          seven_day_opus: null,
        },
      },
    },
  }])
  const at = Date.parse('2026-12-08T07:00:00Z')
  const quota = await readQuota('claude', { claudeBin: 'claude', collectFrames: engine, now: () => at })
  assert.equal(quota.source, 'claude-engine-get-usage')
  assert.equal(quota.observed_at, new Date(at).toISOString(), 'observed_at 用这次真实读到的时刻')
  assert.deepEqual(quota.windows.map(w => w.key), ['five_hour', 'weekly'])
  assert.equal(quota.windows[0].used_percent, 16.9, '用 utilization_precise，且不再乘 100')
  assert.equal(quota.windows[1].used_percent, 42.2)
  assert.equal(quota.windows[0].resets_at, '2026-12-08T11:20:00.429Z')
  assert.equal(engine.calls.length, 1)
  // 控制请求的形状必须是 get_usage，且不带提示词
  assert.equal(engine.calls[0].request.subtype, 'get_usage')
  assert.equal(engine.calls[0].request.skip_behaviors, true)
})

test('claude 引擎说 rate_limits_available 不为 true 时如实 unknown', async () => {
  resetQuotaCacheForTest()
  const engine = fakeClaudeEngine(request => [{
    type: 'control_response',
    response: { subtype: 'success', request_id: request.request_id, response: { rate_limits_available: false } },
  }])
  const quota = await readQuota('claude', {
    claudeBin: 'claude', collectFrames: engine, now: () => 5_000_000,
    claudeJsonPath: join(tmpdir(), 'no-such-claude.json'),
  })
  assert.equal(quota.status, 'unknown')
  assert.match(quota.reason, /rate_limits_available 不为 true/)
})

test('claude 未配 HUB_CLAUDE_BIN 时：如实 unknown 且不起子进程', async () => {
  resetQuotaCacheForTest()
  const engine = fakeClaudeEngine(() => [])
  const saved = process.env.HUB_CLAUDE_BIN
  delete process.env.HUB_CLAUDE_BIN
  try {
    const quota = await readQuota('claude', {
      collectFrames: engine, now: () => 6_000_000,
      claudeJsonPath: join(tmpdir(), 'no-such-claude.json'),
    })
    assert.equal(quota.status, 'unknown')
    assert.match(quota.reason, /HUB_CLAUDE_BIN/)
    assert.equal(engine.calls.length, 0, '没配可执行文件就不许起子进程')
  } finally {
    if (saved !== undefined) process.env.HUB_CLAUDE_BIN = saved
  }
})

test('claude 退到 .claude.json 的缓存用量，source 写清来源', async () => {
  resetQuotaCacheForTest()
  const dir = mkdtempSync(join(tmpdir(), 'quota-claude-json-'))
  const at = Date.parse('2026-12-08T07:10:00Z')
  const file = join(dir, '.claude.json')
  writeFileSync(file, JSON.stringify({
    cachedUsageUtilization: {
      fetchedAtMs: at - 20_000,   // 20 秒前，算新读数
      utilization: {
        five_hour: { utilization: 30, resets_at: '2026-12-08T11:20:00+00:00' },
        seven_day: { utilization: 50, resets_at: '2026-12-12T09:00:00+00:00' },
      },
    },
  }), 'utf8')
  try {
    const quota = await readQuota('claude', {
      claudeBin: 'claude', collectFrames: noSpawn(), claudeJsonPath: file, now: () => at,
    })
    assert.equal(quota.source, 'claude-cached-usage')
    assert.equal(quota.windows[0].used_percent, 30)
    assert.equal(quota.observed_at, new Date(at - 20_000).toISOString())
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('claude 缓存超过一分钟就不当新读数用', async () => {
  resetQuotaCacheForTest()
  const dir = mkdtempSync(join(tmpdir(), 'quota-claude-json-'))
  const at = Date.parse('2026-12-08T07:10:00Z')
  const file = join(dir, '.claude.json')
  writeFileSync(file, JSON.stringify({
    cachedUsageUtilization: {
      fetchedAtMs: at - 10 * 60_000,   // 10 分钟前，不算新
      utilization: { five_hour: { utilization: 30, resets_at: '2026-12-08T11:20:00+00:00' } },
    },
  }), 'utf8')
  try {
    const quota = await readQuota('claude', {
      claudeBin: 'claude', collectFrames: noSpawn(), claudeJsonPath: file, now: () => at,
    })
    assert.equal(quota.status, 'unknown')
    assert.match(quota.reason, /没有一分钟内的记录/)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('codex 主动读：走 app-server，camelCase 字段也要认得', async () => {
  resetQuotaCacheForTest()
  const frames = [
    { id: 1, result: { userAgent: 'x', codexHome: 'x', platformFamily: 'windows' } },
    { method: 'remoteControl/status/changed', params: { status: 'disabled' } },
    { id: 2, result: {
      ordinaryUsageAllowed: true,
      rateLimits: {
        limitId: 'codex',
        primary: { usedPercent: 0, windowDurationMins: 300, resetsAt: 1796731358 },
        secondary: { usedPercent: 97, windowDurationMins: 10080, resetsAt: 1797043483 },
        planType: 'plus',
        rateLimitReachedType: null,
      },
    } },
  ]
  const collect = async () => frames
  const at = Date.parse('2026-12-08T07:20:00Z')
  const quota = await readQuota('codex', {
    codexBin: 'codex', collectFrames: collect, codexHome: join(tmpdir(), 'nope-codex'), now: () => at,
  })
  assert.equal(quota.source, 'codex-app-server')
  assert.equal(quota.observed_at, new Date(at).toISOString())
  assert.deepEqual(quota.windows.map(w => w.key), ['five_hour', 'weekly'])
  assert.equal(quota.windows[0].used_percent, 0)
  assert.equal(quota.windows[1].used_percent, 97)
  assert.equal(quota.status, 'allowed')
  assert.equal(quota.windows[0].resets_at, new Date(1796731358 * 1000).toISOString())
})

test('codex app-server 失败时回落会话记录，observed_at 用记录时间', async () => {
  resetQuotaCacheForTest()
  const root = codexHome({ 'rollout-a.jsonl': [tokenCount('2026-12-07T13:34:02.259Z', 17, 97)] })
  try {
    const at = Date.parse('2026-12-08T07:30:00Z')
    const quota = await readQuota('codex', {
      codexBin: 'codex', collectFrames: noSpawn(), codexHome: root, now: () => at,
    })
    assert.equal(quota.source, 'codex-local-session-record')
    assert.equal(quota.observed_at, '2026-12-07T13:34:02.259Z', '回落时必须用记录自己的时间')
    assert.match(quota.reason, /主动读失败/)
    assert.equal(quota.windows[1].used_percent, 97)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('codex app-server 3 分钟内不重复起子进程', async () => {
  resetQuotaCacheForTest()
  const frames = [{ id: 2, result: { rateLimits: {
    primary: { usedPercent: 5, windowDurationMins: 300, resetsAt: 1796731358 },
    secondary: { usedPercent: 50, windowDurationMins: 10080, resetsAt: 1797043483 },
  } } }]
  let calls = 0
  const collect = async () => { calls += 1; return frames }
  let clock = Date.parse('2026-12-08T07:40:00Z')
  const options = { codexBin: 'codex', collectFrames: collect, codexHome: join(tmpdir(), 'nope-codex'), now: () => clock }
  await readQuota('codex', options)
  clock += 100_000
  await readQuota('codex', options)
  assert.equal(calls, 1, '3 分钟内第二次不得再起子进程')
  clock += 100_000
  await readQuota('codex', options)
  assert.equal(calls, 2, '过了 3 分钟应允许再起一次')
})

// ── 多账号：自动识别，月额度按账号数合计（甲 2026-12-08 定）──

const KEY_A = 'sk-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
const KEY_B = 'sk-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'

function twoAccounts() {
  return [
    { providerId: 'go-a', apiKeyEnv: 'GO_A_API_KEY', baseURL: BASE, credential: KEY_A, current: true },
    { providerId: 'go-b', apiKeyEnv: 'GO_B_API_KEY', baseURL: BASE, credential: KEY_B, current: false },
  ]
}

// 两个账号打同一个代理地址，靠 Authorization 分流（真实情况也是这样）
function byKey(map) {
  return fakeFetch((url, init) => {
    const auth = String(init?.headers?.authorization ?? '').replace('Bearer ', '')
    const usage = map[auth]
    return usage ? jsonResponse(200, { usage }) : jsonResponse(401, {})
  })
}

test('识别到两个账号：月份取合计、周期锚定当前账号、5 小时与每周只看当前账号', async () => {
  resetQuotaCacheForTest()
  const fetchImpl = byKey({
    [KEY_A]: { rolling: { percent: 30, resetsAt: RESETS.rolling }, weekly: { percent: 20, resetsAt: RESETS.weekly },
      monthly: { percent: 40, resetsAt: RESETS.monthly } },
    [KEY_B]: { rolling: { percent: 90, resetsAt: RESETS.rolling }, weekly: { percent: 80, resetsAt: RESETS.weekly },
      monthly: { percent: 25, resetsAt: 1799600000 } },
  })
  const quota = await readQuota('dsh', { fetchImpl, resolveSubscriptions: async () => twoAccounts(), now: () => 1_000_000 })

  assert.equal(quota.accounts_detected, 2)
  assert.equal(quota.accounts_readable, 2)
  assert.equal(quota.monthly_used_total, 65, '合计月 = 40 + 25')
  const monthly = quota.windows.find(window => window.key === 'monthly')
  assert.equal(monthly.used_percent, 65, '月窗口用合计')
  assert.equal(monthly.resets_at, new Date(RESETS.monthly * 1000).toISOString(), '月份周期锚定当前（第一个）账号，不用另一个账号的')
  assert.equal(quota.monthly_anchor, 'go-a')
  // 5 小时与每周只看当前账号：不是合计，也不是另一个账号的读数
  assert.equal(quota.windows.find(window => window.key === 'five_hour').used_percent, 30)
  assert.equal(quota.windows.find(window => window.key === 'weekly').used_percent, 20)
  assert.deepEqual(quota.accounts.map(account => account.id), ['go-a', 'go-b'])
  assert.equal(quota.accounts[0].current, true)
  assert.equal(quota.accounts[1].current, false)
  assert.equal(quota.accounts[0].fingerprint.length, 8, '只给短指纹')
  assert.equal(fetchImpl.calls.length, 2, '两个账号各查一次')
})

test('某个账号读不到：按未知处理并点名是哪个，不把它当 0 算', async () => {
  resetQuotaCacheForTest()
  const fetchImpl = byKey({ [KEY_A]: { monthly: { percent: 40, resetsAt: RESETS.monthly } } })   // KEY_B → 401
  const quota = await readQuota('dsh', { fetchImpl, resolveSubscriptions: async () => twoAccounts(), now: () => 2_000_000 })

  assert.equal(quota.status, 'unknown')
  assert.match(quota.reason, /go-b/, '要说清是哪个账号读不到')
  assert.equal(quota.accounts_detected, 2)
  assert.equal(quota.accounts_readable, 1)
  assert.equal(quota.monthly_used_total, null, '缺一个账号就不给合计，不当 0')
  assert.equal(quota.accounts[1].ok, false)
})

test('多账号时返回值、原因与序列化结果里都不含密钥', async () => {
  resetQuotaCacheForTest()
  const fetchImpl = byKey({ [KEY_A]: { monthly: { percent: 40, resetsAt: RESETS.monthly } } })
  const quota = await readQuota('dsh', { fetchImpl, resolveSubscriptions: async () => twoAccounts(), now: () => 3_000_000 })
  const serialized = JSON.stringify(quota)
  for (const key of [KEY_A, KEY_B]) {
    assert.equal(serialized.includes(key), false, '序列化结果里不得出现密钥')
    assert.equal(String(quota.reason ?? '').includes(key), false, '原因里不得出现密钥')
  }
})

test('只有一个账号时读数与原来一致', async () => {
  resetQuotaCacheForTest()
  const fetchImpl = byKey({ [KEY_A]: { rolling: { percent: 78, resetsAt: RESETS.rolling },
    weekly: { percent: 11, resetsAt: RESETS.weekly }, monthly: { percent: 46, resetsAt: RESETS.monthly } } })
  const quota = await readQuota('dsh', { fetchImpl, resolveSubscriptions: async () => [twoAccounts()[0]], now: () => 4_000_000 })

  assert.equal(quota.accounts_detected, 1)
  assert.equal(quota.status, 'allowed')
  assert.equal(quota.monthly_used_total, 46)
  assert.deepEqual(quota.windows.map(window => window.key), ['five_hour', 'weekly', 'monthly'])
  assert.equal(quota.windows.find(window => window.key === 'monthly').used_percent, 46)
  assert.equal(fetchImpl.calls.length, 1)
})

// ── 订阅已结束的账号不计入（甲 2026-12-08 定）──

const ENTITLEMENT_ENDED = { type: 'error', error: { type: 'EntitlementError', message: 'Your subscription has ended.' } }

// 两个账号打同一代理，靠 Authorization 分流；map 的值可以是 usage 对象，也可以是「要回的状态 + body」
function byKeyStatus(map) {
  return fakeFetch((url, init) => {
    const auth = String(init?.headers?.authorization ?? '').replace('Bearer ', '')
    const entry = map[auth]
    if (!entry) return jsonResponse(401, {})
    if (entry.status) return jsonResponse(entry.status, entry.body)
    return jsonResponse(200, { usage: entry })
  })
}

test('订阅已结束的账号不计入 N 与合计，卡上标出「订阅已结束」', async () => {
  resetQuotaCacheForTest()
  const fetchImpl = byKeyStatus({
    [KEY_A]: { rolling: { percent: 30, resetsAt: RESETS.rolling }, weekly: { percent: 20, resetsAt: RESETS.weekly },
      monthly: { percent: 40, resetsAt: RESETS.monthly } },
    [KEY_B]: { status: 403, body: ENTITLEMENT_ENDED },
  })
  const quota = await readQuota('dsh', { fetchImpl, resolveSubscriptions: async () => twoAccounts(), now: () => 5_000_000 })

  // 一个可用 ⇒ 照常给读数，不停摆
  assert.equal(quota.status, 'allowed')
  // 只排除订阅已结束的：N=1，但配置里确实识别到 2 个
  assert.equal(quota.accounts_detected, 1, 'N 不含订阅已结束的账号')
  assert.equal(quota.accounts_in_config, 2)
  assert.equal(quota.accounts_ended, 1)
  // 合计只算可用的那个
  assert.equal(quota.monthly_used_total, 40)
  assert.equal(quota.monthly_anchor, 'go-a')
  // 卡上能看出是哪个、什么状态
  const ended = quota.accounts.find(account => account.id === 'go-b')
  assert.equal(ended.ended, true)
  assert.equal(ended.status_label, '订阅已结束')
  assert.match(String(ended.reason), /订阅已结束/)
})

test('403 但没写「订阅已结束」时仍按未知暂停，不准当已结束排除', async () => {
  resetQuotaCacheForTest()
  const fetchImpl = byKeyStatus({
    [KEY_A]: { monthly: { percent: 40, resetsAt: RESETS.monthly } },
    [KEY_B]: { status: 403, body: { type: 'error', error: { type: 'RateLimited', message: 'too many' } } },
  })
  const quota = await readQuota('dsh', { fetchImpl, resolveSubscriptions: async () => twoAccounts(), now: () => 6_000_000 })

  assert.equal(quota.status, 'unknown', '说不清是不是订阅结束 ⇒ 按未知')
  assert.equal(quota.accounts_ended, 0, '不能当成已结束排除')
  assert.match(quota.reason, /go-b/, '要说清是哪个账号')
  assert.equal(quota.monthly_used_total, null, '缺一个就不给合计')
})

test('500、超时这类暂时读不到仍按未知暂停', async () => {
  resetQuotaCacheForTest()
  const fiveHundred = byKeyStatus({
    [KEY_A]: { monthly: { percent: 40, resetsAt: RESETS.monthly } },
    [KEY_B]: { status: 500, body: { error: 'boom' } },
  })
  const a = await readQuota('dsh', { fetchImpl: fiveHundred, resolveSubscriptions: async () => twoAccounts(), now: () => 7_000_000 })
  assert.equal(a.status, 'unknown')
  assert.equal(a.accounts_ended, 0)
  assert.match(a.reason, /go-b/)

  // 超时：AbortError
  resetQuotaCacheForTest()
  const timingOut = fakeFetch((url, init) => {
    const auth = String(init?.headers?.authorization ?? '').replace('Bearer ', '')
    if (auth === KEY_A) return jsonResponse(200, { usage: { monthly: { percent: 40, resetsAt: RESETS.monthly } } })
    const error = Error('aborted'); error.name = 'AbortError'; throw error
  })
  const b = await readQuota('dsh', { fetchImpl: timingOut, resolveSubscriptions: async () => twoAccounts(), now: () => 8_000_000 })
  assert.equal(b.status, 'unknown')
  assert.equal(b.accounts_ended, 0)
  assert.match(String(b.reason), /go-b/)
})

test('续费后接口恢复 200，同一配置自动重新计入，不用改设置', async () => {
  // 先：go-b 订阅已结束 ⇒ N=1
  resetQuotaCacheForTest()
  const before = await readQuota('dsh', { fetchImpl: byKeyStatus({
    [KEY_A]: { monthly: { percent: 40, resetsAt: RESETS.monthly } },
    [KEY_B]: { status: 403, body: ENTITLEMENT_ENDED },
  }), resolveSubscriptions: async () => twoAccounts(), now: () => 9_000_000 })
  assert.equal(before.accounts_detected, 1)
  assert.equal(before.monthly_used_total, 40)

  // 后：同一份账号清单，接口恢复 200 ⇒ N=2、合计含它
  resetQuotaCacheForTest()
  const after = await readQuota('dsh', { fetchImpl: byKeyStatus({
    [KEY_A]: { monthly: { percent: 40, resetsAt: RESETS.monthly } },
    [KEY_B]: { monthly: { percent: 25, resetsAt: 1799600000 } },
  }), resolveSubscriptions: async () => twoAccounts(), now: () => 9_500_000 })
  assert.equal(after.status, 'allowed')
  assert.equal(after.accounts_detected, 2, '自动重新计入，不需要改任何设置')
  assert.equal(after.accounts_ended, 0)
  assert.equal(after.monthly_used_total, 65)
})
test('用量接口给了窗口时长时读数带上它、起点标 api；没给就标 derived', async () => {
  resetQuotaCacheForTest()
  const fetchImpl = byKey({ [KEY_A]: {
    rolling: { percent: 30, resetsAt: RESETS.rolling, windowDurationMins: 180 },
    weekly: { percent: 20, resetsAt: RESETS.weekly },
    monthly: { percent: 40, resetsAt: RESETS.monthly },
  } })
  const quota = await readQuota('dsh', { fetchImpl, resolveSubscriptions: async () => [twoAccounts()[0]], now: () => 11_000_000 })

  const hourly = quota.windows.find(window => window.key === 'five_hour')
  assert.equal(hourly.window_minutes, 180, '接口给的时长要带上')
  assert.equal(hourly.start_source, 'api')
  assert.equal(hourly.starts_at, new Date(RESETS.rolling * 1000 - 180 * 60_000).toISOString(),
    '起点 = 刷新时间 − 接口给的时长')

  const weekly = quota.windows.find(window => window.key === 'weekly')
  assert.equal(weekly.window_minutes, null)
  assert.equal(weekly.start_source, 'derived', '没给时长就只能推算，并标出来')

  const monthly = quota.windows.find(window => window.key === 'monthly')
  assert.equal(monthly.start_source, 'derived')
})
