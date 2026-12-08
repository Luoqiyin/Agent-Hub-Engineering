// 中枢自己读成员额度（不依赖 Agent HUD）。
//
// 两条路：
//   · DSH —— 成员用的是 opencode Go 订阅，就用启动 DSH 时已经解析出来的那把订阅密钥，
//     去查用量接口。经本机代理的 /zen/go/v1/usage（与成员模型请求同一路）。
//   · Claude —— 主动查：起 Claude Code 自己的引擎 `claude -p --input-format stream-json
//     --output-format stream-json`，**不发提示词**，只发控制请求 get_usage；引擎用它自己的
//     登录去查，中枢不碰凭据、不跑模型回合。读不到时依次退到 `.claude.json` 的
//     cachedUsageUtilization（一分钟内算新）、再退到回合里收到的 rate_limit_event。
//   · Codex —— 主动查：起 `codex app-server --listen stdio://`，initialize → initialized →
//     account/rateLimits/read。读不到时退到 Codex 自己在本机会话记录里写下的读数
//     （~/.codex/sessions/**/rollout-*.jsonl 的 token_count.rate_limits），只读不写。
//     ★ 后备来源的 observed_at 用记录自己的 timestamp，不用读取时刻 —— 旧数与新数才分得开。
//
// ★ 读数新鲜度约定（给判定方用）：见导出的 QUOTA_FRESHNESS。正常时一次读取最坏
//   ≈ 缓存 3 分钟 + 子进程超时 20 秒，远小于判定方「超过 15 分钟当未知」的阈值。
//
// ★ 密钥规则（硬约束）：密钥只在内存里用，只发给它所属的服务商（或同一本机代理）。
//   不写日志、不进证据、不进返回值、不进错误消息、不落盘。
//   本文件任何返回值与错误文本都经 scrub() 过滤过长串。
//
// ★ 不推定恢复：到了重置时间不等于已恢复，必须拿到新的真实读数才算（h3q9 QT03）。

import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { closeSync, openSync, readFileSync, readSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

// 缓存超过这个时间才去真查（HUD 平时 4–5 分钟一次、有回合时 2–3 分钟，这里取 3 分钟）
const CACHE_TTL_MS = 180_000
const FETCH_TIMEOUT_MS = 15_000
// 子进程读数超时：到点一律结束，不残留
const SPAWN_TIMEOUT_MS = 20_000
// .claude.json 里缓存用量在这个时间内等同新读数
const CLAUDE_CACHE_FRESH_MS = 60_000

/**
 * 读数新鲜度约定（判定方据此把「过期读数」当未知）。
 * 正常路径下读数的年龄上限 ≈ cacheTtlMs + spawnTimeoutMs，明显小于 judgeUnknownAfterMs。
 */
export const QUOTA_FRESHNESS = Object.freeze({
  cacheTtlMs: CACHE_TTL_MS,
  spawnTimeoutMs: SPAWN_TIMEOUT_MS,
  worstCaseStaleMs: CACHE_TTL_MS + SPAWN_TIMEOUT_MS,
  judgeUnknownAfterMs: 15 * 60_000,
})

// 平台 → 最近一次读数缓存（含失败，避免连续重试）
const cache = new Map()
// Claude 的最近一次真实读数（由 native.mjs 在回合里记录）
let claudeReading = null

const DSH_WINDOWS = { rolling: 'five_hour', weekly: 'weekly', monthly: 'monthly' }
const CLAUDE_WINDOWS = { five_hour: 'five_hour', seven_day: 'weekly' }

/** 把过长、像密钥的串隐去。所有对外文本都过这一层。 */
function scrub(text) {
  return String(text ?? '').replace(/[A-Za-z0-9_-]{24,}/g, '<已隐去>')
}

function unknown(platform, reason) {
  return { platform, source: null, observed_at: null, status: 'unknown', windows: [], reason: scrub(reason) }
}

function secondsToIso(value) {
  // opencode 的用量接口回的是 ISO 字符串（实测 2026-12-07: "2026-12-07T17:47:09.000Z"），
  // Claude 的 rate_limit_event 回的是秒级时间戳 —— 两种都要认。
  if (typeof value === 'string') {
    const parsed = Date.parse(value)
    return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null
  }
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null
  // 秒级时间戳；已是毫秒量级的按毫秒处理
  const ms = value > 1e12 ? value : value * 1000
  return new Date(ms).toISOString()
}

function clampPercent(value) {
  const n = Number(value)
  if (!Number.isFinite(n)) return null
  return Math.max(0, Math.round(n * 100) / 100)
}

function statusOf(windows) {
  const used = windows.filter(window => typeof window.used_percent === 'number')
  if (!used.length) return 'unknown'
  return used.some(window => window.used_percent >= 100) ? 'limited' : 'allowed'
}

/**
 * 记录 Claude 回合里看到的 rate_limit_event。
 * @param {object} info 事件里的 rate_limit_info
 * @param {number} [atMs] 观测时刻（毫秒），便于测试注入
 * @returns {object|null} 归一化后的读数（不含任何密钥字段）
 */
export function recordClaudeQuota(info, atMs = Date.now()) {
  const unified = info?.unifiedWindows
  if (!unified || typeof unified !== 'object') return null
  const windows = []
  for (const [nativeKey, key] of Object.entries(CLAUDE_WINDOWS)) {
    const raw = unified[nativeKey]
    if (!raw) continue
    const utilization = Number(raw.utilization)
    windows.push({
      key,
      used_percent: Number.isFinite(utilization) ? clampPercent(utilization * 100) : null,
      resets_at: secondsToIso(raw.resetsAt),
      // 窗口自报的状态只作参考，最终以 used_percent 判定
      native_status: typeof raw.status === 'string' ? raw.status : null,
    })
  }
  if (!windows.length) return null
  claudeReading = {
    observed_at: new Date(atMs).toISOString(),
    windows,
    status: windows.some(window => window.native_status === 'limited' ||
      (typeof window.used_percent === 'number' && window.used_percent >= 100)) ? 'limited' : 'allowed',
  }
  return exportReading('claude', 'claude-stream-json', claudeReading, null)
}

function exportReading(platform, source, reading, reason, extra = {}) {
  return {
    platform, source, observed_at: reading.observed_at, status: reading.status,
    windows: reading.windows.map(window => {
      const start = budgetStart(window)
      return {
        key: window.key, used_percent: window.used_percent, resets_at: window.resets_at,
        // 起点：接口给了就用接口的；没有就给推算值并标 derived（甲 2026-12-08）
        starts_at: start.at === null ? null : new Date(start.at).toISOString(),
        start_source: start.source,
        // ★ 只收正数：Number(null) 会是 0，不能把「没给时长」记成 0 分钟
        window_minutes: Number(window.window_minutes) > 0 ? Number(window.window_minutes) : null,
      }
    }),
    reason: reason ? scrub(reason) : null,
    ...extra,   // 多账号信息；只放编号与短指纹，绝不放凭据
  }
}

function childEnv() {
  // 只给子进程最低限度的环境：不带任何中枢自己的密钥
  return Object.fromEntries(Object.entries(process.env)
    .filter(([name]) => /^(PATH|SYSTEMROOT|WINDIR|COMSPEC|TEMP|TMP|PATHEXT|USERPROFILE|APPDATA|LOCALAPPDATA|PROGRAMFILES|HOME|CODEX_HOME)$/i.test(name)))
}

/**
 * 起子进程、按时间点喂几行 JSON、收集 stdout 帧，直到 isDone 命中、进程结束或超时。
 * 无论成功失败都确保子进程结束（不残留）。测试可整体注入，不必真起引擎。
 */
function collectFrames({ bin, args, steps, isDone, timeoutMs = SPAWN_TIMEOUT_MS }) {
  return new Promise((resolve, reject) => {
    const frames = []
    const timers = []
    let child = null
    let settled = false
    const finish = error => {
      if (settled) return
      settled = true
      for (const timer of timers) clearTimeout(timer)
      if (child) {
        try { child.stdin.end() } catch { /* 已关 */ }
        try { child.kill() } catch { /* 已退 */ }
      }
      if (error) reject(error)
      else resolve(frames)
    }
    try {
      child = spawn(bin, args, { stdio: ['pipe', 'pipe', 'pipe'], env: childEnv() })
    } catch (error) {
      finish(Error('起不了子进程：' + (error?.message ?? error)))
      return
    }
    child.on('error', error => finish(Error('子进程出错：' + (error?.message ?? error))))
    child.on('close', () => finish())
    createInterface({ input: child.stdout }).on('line', line => {
      const text = line.trim()
      if (!text) return
      try { frames.push(JSON.parse(text)) } catch { /* 非 JSON 帧忽略 */ }
      if (isDone(frames)) finish()
    })
    for (const [delay, payload] of steps) {
      timers.push(setTimeout(() => {
        if (settled) return
        try { child.stdin.write((typeof payload === 'string' ? payload : JSON.stringify(payload)) + '\n') } catch { /* 管道已关 */ }
      }, delay))
    }
    timers.push(setTimeout(() => finish(Error('读额度超时（' + timeoutMs + 'ms）')), timeoutMs))
  })
}

// ── Claude：引擎 get_usage ──────────────────────────────────────────

/** 在候选对象里认出带用量字段的那一个（响应外层形状两家实现可能不同，这里容错）。 */
function claudeUsagePayload(frame, requestId) {
  if (!frame || typeof frame !== 'object') return null
  // 实测（Claude Code 2.1.335）：{type:'control_response', response:{subtype, request_id, response:{rate_limits_available, rate_limits}}}
  const ids = [frame.request_id, frame.requestId, frame.response?.request_id, frame.response?.requestId]
  if (!ids.includes(requestId)) return null
  for (const candidate of [frame.response?.response, frame.response, frame.result, frame]) {
    if (!candidate || typeof candidate !== 'object') continue
    if ('rate_limits' in candidate || 'rateLimits' in candidate ||
        'rate_limits_available' in candidate || 'rateLimitsAvailable' in candidate) return candidate
  }
  return null
}

// get_usage 与 .claude.json 缓存里的 utilization 已是百分数（实测 22 即 22%），
// 回合内 rate_limit_event 的 utilization 才是 0–1（见 recordClaudeQuota）
function claudeWindowsFromUsage(usage) {
  if (!usage || typeof usage !== 'object') return []
  // 与 rate_limit_event 同形时在 unifiedWindows 下；也可能直接铺开
  const unified = usage.unifiedWindows ?? usage.unified_windows ?? usage
  const windows = []
  for (const [nativeKey, key] of Object.entries(CLAUDE_WINDOWS)) {
    const raw = unified?.[nativeKey]
    if (!raw || typeof raw !== 'object') continue
    const precise = raw.utilization_precise ?? raw.utilizationPrecise
    const utilization = Number(precise ?? raw.utilization)
    const percentDirect = Number(raw.used_percent ?? raw.usedPercent)
    let percent = null
    if (precise != null || raw.utilization != null) percent = Number.isFinite(utilization) ? clampPercent(utilization) : null
    else if (Number.isFinite(percentDirect)) percent = clampPercent(percentDirect)
    windows.push({
      key,
      used_percent: percent,
      resets_at: secondsToIso(raw.resetsAt ?? raw.resets_at),
      window_minutes: apiWindowMinutes(raw),
      starts_at: apiWindowStart(raw),
      native_status: typeof raw.status === 'string' ? raw.status : null,
    })
  }
  return windows
}

async function readClaudeEngineQuota(options) {
  const bin = options.claudeBin ?? process.env.HUB_CLAUDE_BIN
  if (!bin) throw Error('未配置 HUB_CLAUDE_BIN（Claude Code 命令行可执行文件）')
  const requestId = 'ah01-quota-' + randomUUID()
  const request = { type: 'control_request', request_id: requestId,
    request: { subtype: 'get_usage', skip_behaviors: true } }
  const collect = options.collectFrames ?? collectFrames
  const frames = await collect({
    bin,
    // 不发提示词：只用流式输入输出，送一个控制请求
    // 与 HUD engine_usage.rs 一致：-p 下输出 stream-json 必须带 --verbose；关掉本机钩子，免得触发插件
    args: ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
      '--settings', '{"disableAllHooks":true}'],
    steps: [[300, request], [2500, request]],   // 没回应就再发一次同一个 request_id
    isDone: list => list.some(frame => Boolean(claudeUsagePayload(frame, requestId))),
  })
  let usage = null
  for (const frame of frames) {
    const found = claudeUsagePayload(frame, requestId)
    if (found) { usage = found; break }
  }
  if (!usage) throw Error('引擎没有回应 get_usage')
  const available = usage.rate_limits_available ?? usage.rateLimitsAvailable
  if (available !== true) throw Error('引擎报告 rate_limits_available 不为 true')
  const limits = usage.rate_limits ?? usage.rateLimits
  const windows = claudeWindowsFromUsage(limits)
  if (!windows.length) throw Error('引擎回应的 rate_limits 里没有可识别的窗口')
  return {
    windows,
    status: windows.some(window => window.native_status === 'limited' ||
      (typeof window.used_percent === 'number' && window.used_percent >= 100)) ? 'limited' : 'allowed',
  }
}

/** `.claude.json` 里的 cachedUsageUtilization：一分钟内等同新读数，省一次启动。 */
function readClaudeCachedUsage(options, nowMs) {
  const file = options.claudeJsonPath ?? join(homedir(), '.claude.json')
  let doc
  try { doc = JSON.parse(readFileSync(file, 'utf8')) } catch { return null }
  const cached = doc?.cachedUsageUtilization ?? doc?.cached_usage_utilization
  if (!cached || typeof cached !== 'object') return null
  // 认不出记录时间就不当新读数用：不推定新鲜
  // 实际字段（HUD usage_record.rs）：{accountUuid, fetchedAtMs, utilization}，utilization 与 get_usage 的 rate_limits 同形
  const stamp = cached.fetchedAtMs ?? cached.capturedAt ?? cached.captured_at ?? cached.observed_at ?? cached.at
  const at = typeof stamp === 'number' ? (stamp > 1e12 ? stamp : stamp * 1000) : Date.parse(String(stamp ?? ''))
  if (!Number.isFinite(at) || nowMs - at > CLAUDE_CACHE_FRESH_MS || nowMs < at - CLAUDE_CACHE_FRESH_MS) return null
  const windows = claudeWindowsFromUsage(cached.utilization ?? cached)
  if (!windows.length) return null
  return {
    observed_at: new Date(at).toISOString(),
    windows,
    status: windows.some(window => window.native_status === 'limited' ||
      (typeof window.used_percent === 'number' && window.used_percent >= 100)) ? 'limited' : 'allowed',
  }
}

// ── Codex：app-server ───────────────────────────────────────────────

async function readCodexAppServerQuota(options) {
  const bin = options.codexBin ?? process.env.HUB_CODEX_BIN ?? 'codex'
  const collect = options.collectFrames ?? collectFrames
  const frames = await collect({
    bin,
    args: ['app-server', '--listen', 'stdio://'],
    steps: [
      [300, { jsonrpc: '2.0', id: 1, method: 'initialize',
        params: { clientInfo: { name: 'ah01-public-group', version: '0.0.0' } } }],
      [1400, { jsonrpc: '2.0', method: 'initialized', params: {} }],
      [2400, { jsonrpc: '2.0', id: 2, method: 'account/rateLimits/read' }],
    ],
    isDone: list => list.some(frame => frame?.id === 2 && frame.result),
  })
  let answer = frames.find(frame => frame?.id === 2 && frame.result)
  if (!answer) answer = frames.find(frame => frame?.result?.rateLimits || frame?.result?.rate_limits)
  if (!answer) throw Error('codex app-server 没有回应 account/rateLimits/read')
  const limits = answer.result?.rateLimits ?? answer.result?.rate_limits
  if (!limits) throw Error('codex app-server 的回应里没有 rateLimits')
  const windows = []
  for (const slot of ['primary', 'secondary']) {
    const raw = limits[slot]
    if (!raw) continue
    const key = codexWindowKey(Number(raw.windowDurationMins ?? raw.window_minutes))
    if (!key) continue
    windows.push({
      key,
      used_percent: clampPercent(raw.usedPercent ?? raw.used_percent),
      resets_at: secondsToIso(raw.resetsAt ?? raw.resets_at),
      // ★ 接口给了窗口时长就带上，预算起点用它算，不再按固定时长推算
      window_minutes: apiWindowMinutes(raw),
      starts_at: apiWindowStart(raw),
      native_status: null,
    })
  }
  if (!windows.length) throw Error('codex app-server 的 rateLimits 里没有可识别窗口')
  const reached = limits.rateLimitReachedType ?? limits.rate_limit_reached_type
  return {
    windows,
    status: reached || windows.some(window => typeof window.used_percent === 'number' && window.used_percent >= 100)
      ? 'limited' : 'allowed',
  }
}

/** 后备：回合里收到的 rate_limit_event（native.mjs 记录）。 */
function readClaudeEventQuota(nowMs) {
  if (!claudeReading) return null
  const resetTimes = claudeReading.windows.map(window => window.resets_at).filter(Boolean)
  const allResetPassed = resetTimes.length > 0 && resetTimes.every(at => Date.parse(at) <= nowMs)
  // 重置时间已过也不推定恢复：status 原样带出，只补一句说明
  const reason = allResetPassed
    ? '最近一次读数的重置时间已过，但没有新的真实读数，不推定已恢复（h3q9 QT03）'
    : null
  return exportReading('claude', 'claude-stream-json', claudeReading, reason)
}

async function readClaudeQuota(options) {
  const now = options.now ?? Date.now
  const cached = cache.get('claude')
  if (cached && now() - cached.at < CACHE_TTL_MS) return cached.reading

  const attempts = []
  // ① 引擎 get_usage：真实读到的时刻就是 observed_at
  try {
    const live = await readClaudeEngineQuota(options)
    const reading = {
      observed_at: new Date(now()).toISOString(),
      windows: live.windows,
      status: live.status,
    }
    const result = exportReading('claude', 'claude-engine-get-usage', reading, null)
    cache.set('claude', { at: now(), reading: result })
    return result
  } catch (error) {
    attempts.push('引擎 get_usage：' + scrub(error?.message ?? String(error)))
  }

  // ② .claude.json 的 cachedUsageUtilization（一分钟内）
  try {
    const local = readClaudeCachedUsage(options, now())
    if (local) {
      const result = exportReading('claude', 'claude-cached-usage', local,
        '取自 Claude Code 本地缓存用量（一分钟内，等同新读数）')
      cache.set('claude', { at: now(), reading: result })
      return result
    }
    attempts.push('本地 cachedUsageUtilization：没有一分钟内的记录')
  } catch (error) {
    attempts.push('本地 cachedUsageUtilization：' + scrub(error?.message ?? String(error)))
  }

  // ③ 回合里的 rate_limit_event
  const event = readClaudeEventQuota(now())
  if (event) {
    cache.set('claude', { at: now(), reading: event })
    return event
  }
  attempts.push('回合 rate_limit_event：尚未收到')

  const result = unknown('claude', '读不到 Claude 额度 —— ' + attempts.join('；'))
  cache.set('claude', { at: now(), reading: result })
  return result
}

async function readDshQuota(options) {
  const now = options.now ?? Date.now
  const fetchImpl = options.fetchImpl ?? fetch
  const entry = cache.get('dsh')
  if (entry && now() - entry.at < CACHE_TTL_MS) {
    // 60 秒内不重复查；失败也一并复用，避免连续重试
    if (entry.reading) return { ...entry.reading, reason: scrub(entry.reading.reason ?? '') + '（60 秒内已查过，复用上次读数）' }
    return unknown('dsh', (entry.error ?? '上次查询失败') + '（60 秒内不重复查询）')
  }

  let subscriptions
  try {
    // 生产走 native.mjs 的真实解析；测试可注入，避免依赖本机 DSH 安装
    const resolveSubscriptions = options.resolveSubscriptions ?? (async () => {
      // 延迟 import，避免 native.mjs ↔ quota.mjs 的静态循环依赖
      const { resolveGoSubscriptions } = await import('../native.mjs')
      return resolveGoSubscriptions()
    })
    subscriptions = await resolveSubscriptions()
  } catch (error) {
    const reason = 'DSH 的 Go 订阅配置或本地凭据不可用：' + scrub(error?.message ?? String(error))
    cache.set('dsh', { at: now(), reading: null, error: reason })
    return unknown('dsh', reason)
  }
  if (!Array.isArray(subscriptions) || !subscriptions.length) {
    const reason = '没有识别到可用的 opencode Go 账号'
    cache.set('dsh', { at: now(), reading: null, error: reason })
    return unknown('dsh', reason)
  }

  const accounts = []
  for (const subscription of subscriptions) accounts.push(await readOneGoAccount(subscription, fetchImpl))

  const monthlyOf = account => account.windows.find(window => window.key === 'monthly') ?? null
  const active = accounts.filter(account => account.ok)
  // ★ 订阅已结束的账号不计入 N 与合计（甲 12-08 定）：续费后接口恢复 200，它会自动重新计入，不用改设置
  const endedCount = accounts.filter(account => !account.ok && account.ended).length
  const noSubscription = accounts.filter(account => !account.ok && !account.ended)
  // 月份与 5 小时/每周都锚在「当前在用且可用」的那个账号上；当前账号不可用就退到第一个可用账号
  const anchorAccount = accounts.find(account => account.current && account.ok) ?? active[0] ?? null
  // ★ 合计只对可用账号求和，且必须所有可用账号都读得到；有 Ended 账号不影响合计
  const monthlyTotal = noSubscription.length === 0 && active.length && active.every(account => monthlyOf(account))
    ? Math.round(active.reduce((sum, account) => sum + (monthlyOf(account).used_percent ?? 0), 0) * 100) / 100
    : null

  const meta = {
    accounts_detected: accounts.length - endedCount,  // N：计入预算的账号数（只排除订阅已结束的；读不到的仍在配置里）
    accounts_in_config: accounts.length,        // 配置里一共识别到几个
    accounts_ended: endedCount,
    accounts_readable: active.length,
    monthly_used_total: monthlyTotal,
    monthly_anchor: anchorAccount && monthlyOf(anchorAccount) ? anchorAccount.id : null,
    monthly_current: anchorAccount ? (monthlyOf(anchorAccount)?.used_percent ?? null) : null,
    accounts: accounts.map(account => ({
      id: account.id, fingerprint: account.fingerprint, current: account.current, ok: account.ok,
      ended: account.ended, windows: account.windows,
      reason: account.reason,
      status_label: account.ended ? '订阅已结束' : account.ok ? null : '读不到',
    })),
  }

  // 一个可用账号都没有：按未知暂停（订阅已结束的也说明白）
  if (!active.length) {
    const reason = noSubscription.length
      ? '账号 ' + noSubscription.map(account => account.id).join('、') + ' 读不到：' + (noSubscription[0].reason ?? '读不到')
      : '所有账号的订阅都已结束（' + endedCount + ' 个），没有可计入的额度'
    cache.set('dsh', { at: now(), reading: null, error: reason })
    return { ...unknown('dsh', reason), ...meta }
  }
  // 非「订阅已结束」的失败仍按未知处理，并说明是哪个；不把它当 0 算
  if (noSubscription.length) {
    const which = noSubscription.map(account => account.id).join('、')
    const why = noSubscription[0].reason ?? '读不到'
    const total = accounts.length
    const reason = total === 1
      ? '账号 ' + which + ' 读不到：' + why
      : '识别到 ' + total + ' 个账号，其中 ' + which + ' 读不到：' + why
    cache.set('dsh', { at: now(), reading: null, error: reason })
    return { ...unknown('dsh', reason), ...meta }
  }

  // 5 小时与每周只看当前账号；月份用所有账号的合计，周期锚定当前（第一个）账号
  const windows = anchorAccount.windows.filter(window => window.key !== 'monthly')
  const anchor = monthlyOf(anchorAccount)
  if (monthlyTotal !== null && anchor) {
    windows.push({ key: 'monthly', used_percent: monthlyTotal, resets_at: anchor.resets_at,
      native_status: active.some(account => monthlyOf(account)?.native_status === 'limited') ? 'limited' : null })
  }
  if (!windows.length) {
    const reason = '用量接口返回里没有可识别的窗口'
    cache.set('dsh', { at: now(), reading: null, error: reason })
    return { ...unknown('dsh', reason), ...meta }
  }

  const reading = {
    observed_at: new Date(now()).toISOString(),
    windows,
    status: windows.some(window => window.native_status === 'limited') ? 'limited' : statusOf(windows),
  }
  const result = exportReading('dsh', 'opencode-go-usage', reading, null, meta)
  cache.set('dsh', { at: now(), reading: result, error: null })
  return result
}

/** 接口有没有直接给窗口时长（分钟）：Codex 的 windowDurationMins / window_minutes。 */
function apiWindowMinutes(raw) {
  const n = Number(raw?.windowDurationMins ?? raw?.window_minutes ?? raw?.windowMinutes)
  return Number.isFinite(n) && n > 0 ? n : null
}

/** 接口有没有直接给窗口起点（ISO 或秒）。目前三家都还没有，留好口子。 */
function apiWindowStart(raw) {
  const direct = raw?.startsAt ?? raw?.starts_at ?? raw?.windowStart ?? raw?.window_start
  if (direct != null) {
    const iso = secondsToIso(direct)
    if (iso) return iso
  }
  return null
}

/**
 * 窗口起点：优先用接口给的（起点，其次时长），都没有才按窗口种类推算。
 * ★ 甲 2026-12-08：起点要用服务商给的最精确时间，不能自己推算；推算的必须标出来。
 * @returns {{ at: number | null, source: 'api' | 'derived' | null }}
 */
export function budgetStart(window) {
  const reset = Date.parse(window?.resets_at ?? '')
  if (!Number.isFinite(reset)) return { at: null, source: null }
  const given = Date.parse(window?.starts_at ?? '')
  if (Number.isFinite(given) && given < reset) return { at: given, source: 'api' }
  const minutes = Number(window?.window_minutes)
  if (Number.isFinite(minutes) && minutes > 0) return { at: reset - minutes * 60_000, source: 'api' }
  // 推算：月 = 刷新时间往前一个日历月；5 小时 / 周按固定时长
  if (window?.key === 'five_hour') return { at: reset - 5 * 60 * 60_000, source: 'derived' }
  if (window?.key === 'weekly') return { at: reset - 7 * 24 * 60 * 60_000, source: 'derived' }
  if (window?.key === 'monthly') {
    const at = new Date(reset)
    at.setMonth(at.getMonth() - 1)
    return { at: at.getTime(), source: 'derived' }
  }
  return { at: null, source: null }
}

/** 403 的回应体是否明确说「订阅已结束」（EntitlementError / subscription has ended）。读不到 body 或写法不同一律不认。 */
async function saysSubscriptionEnded(response) {
  if (typeof response.text !== 'function') return false
  let text = ''
  try { text = String(await response.text()) } catch { return false }
  return /EntitlementError/i.test(text) || /subscription\s+has\s+ended/i.test(text)
}

/**
 * 查一个 Go 订阅账号的用量。
 * ★ 凭据只出现在请求头里；返回值只带编号与短指纹（凭据 sha256 前 8 位），不带凭据本身。
 */
async function readOneGoAccount(subscription, fetchImpl) {
  const id = subscription.providerId ?? subscription.apiKeyEnv ?? '未命名账号'
  const fingerprint = createHash('sha256').update(String(subscription.credential ?? '')).digest('hex').slice(0, 8)
  const base = { id, fingerprint, current: Boolean(subscription.current), ok: false, ended: false, windows: [], reason: null }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)
  try {
    const response = await fetchImpl(subscription.baseURL + '/usage', {
      method: 'GET',
      // 密钥只出现在这一处请求头里，且只发给本机代理
      headers: { authorization: 'Bearer ' + subscription.credential, accept: 'application/json' },
      signal: controller.signal,
    })
    if (!response.ok) {
      // ★ 只有接口明确说「订阅已结束」才把账号排除（甲 12-08 定）：
      //   网络错误、超时、其它非 200 一律按未知处理，绝不当成 0。
      const ended = response.status === 403 && await saysSubscriptionEnded(response)
      return { ...base, ended, reason: ended ? '订阅已结束（' + response.status + '）' : '用量接口返回 ' + response.status }
    }
    const body = await response.json()
    const usage = body?.usage ?? body?.data?.usage ?? null
    if (!usage || typeof usage !== 'object') return { ...base, reason: '用量接口返回里没有 usage 字段' }
    const windows = []
    for (const [nativeKey, key] of Object.entries(DSH_WINDOWS)) {
      const raw = usage[nativeKey]
      if (!raw) continue
      windows.push({
        key,
        used_percent: clampPercent(raw.percent),
        resets_at: secondsToIso(raw.resetsAt ?? raw.resets_at),
        window_minutes: apiWindowMinutes(raw),
        starts_at: apiWindowStart(raw),
        native_status: typeof raw.status === 'string' ? raw.status : null,
      })
    }
    if (!windows.length) return { ...base, reason: '用量接口返回里没有可识别的窗口' }
    return { ...base, ok: true, windows }
  } catch (error) {
    const reason = error?.name === 'AbortError' ? '用量接口超时' : scrub(error?.message ?? String(error))
    return { ...base, reason }
  } finally {
    clearTimeout(timer)
  }
}

// ── Codex：只读本机会话记录里的额度读数 ──────────────────────────────
//
// 出处：Agent HUD 开源仓库 jazzenchen/agent-hud-open（Apache-2.0）src/crates/agents/src
// 里 codex 额度那部分的思路 —— 优先用客户端自己已经写下的读数，而不是再去请求一次服务端。
// 这里只读 Codex CLI 自己落在 rollout-*.jsonl 里的 token_count.rate_limits，不碰任何凭据。

// 只读文件尾部这么多字节：最新读数总在文件末尾，不必整份读（最大那份 160 MB+）
const CODEX_TAIL_BYTES = 4 * 1024 * 1024
// 最多看几个最新的会话文件
const CODEX_FILES = 6

function codexWindowKey(windowMinutes) {
  if (!Number.isFinite(windowMinutes)) return null
  if (windowMinutes <= 24 * 60) return 'five_hour'
  if (windowMinutes <= 8 * 24 * 60) return 'weekly'
  return null
}

function tailLines(path) {
  const size = statSync(path).size
  const start = Math.max(0, size - CODEX_TAIL_BYTES)
  const buffer = Buffer.alloc(size - start)
  const handle = openSync(path, 'r')
  try {
    readSync(handle, buffer, 0, buffer.length, start)
  } finally {
    closeSync(handle)
  }
  const text = buffer.toString('utf8')
  // 从中间切进去的第一行是残行，丢掉
  const lines = text.split('\n')
  if (start > 0) lines.shift()
  return lines
}

/** 找出本机所有 Codex 会话文件里时间最晚的一条额度读数。 */
function latestCodexRateLimit(codexHome) {
  const root = join(codexHome, 'sessions')
  const files = []
  const walk = directory => {
    let entries
    try {
      entries = readdirSync(directory, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const path = join(directory, entry.name)
      if (entry.isDirectory()) walk(path)
      else if (entry.name.startsWith('rollout-') && entry.name.endsWith('.jsonl')) {
        try { files.push({ path, mtime: statSync(path).mtimeMs }) } catch { /* 读不到就跳过 */ }
      }
    }
  }
  walk(root)
  files.sort((left, right) => right.mtime - left.mtime)

  let best = null
  for (const file of files.slice(0, CODEX_FILES)) {
    let lines
    try { lines = tailLines(file.path) } catch { continue }
    for (const line of lines) {
      if (!line.includes('rate_limits')) continue
      let row
      try { row = JSON.parse(line) } catch { continue }
      const payload = row?.payload
      if (payload?.type !== 'token_count') continue
      const limits = payload.rate_limits
      if (!limits || typeof limits !== 'object') continue
      if (!limits.primary && !limits.secondary) continue
      const at = row.timestamp
      if (typeof at !== 'string' || !Number.isFinite(Date.parse(at))) continue
      if (!best || Date.parse(at) > Date.parse(best.at)) best = { at, limits }
    }
  }
  return best
}

async function readCodexQuota(options) {
  const now = options.now ?? Date.now
  const cached = cache.get('codex')
  if (cached && now() - cached.at < CACHE_TTL_MS) return cached.reading

  const attempts = []
  // ① app-server：真实读到的时刻就是 observed_at
  try {
    const live = await readCodexAppServerQuota(options)
    const reading = {
      observed_at: new Date(now()).toISOString(),
      windows: live.windows,
      status: live.status,
    }
    const result = exportReading('codex', 'codex-app-server', reading, null)
    cache.set('codex', { at: now(), reading: result })
    return result
  } catch (error) {
    attempts.push('app-server：' + scrub(error?.message ?? String(error)))
  }

  // ② 后备：本机会话记录（observed_at 用记录自己的时间，不用读取时刻）
  const record = readCodexRecordQuota(options)
  if (record && record.status !== 'unknown') {
    const result = { ...record, reason: (record.reason ? record.reason + '；' : '') +
      '主动读失败，退到会话记录（' + attempts.join('；') + '）' }
    cache.set('codex', { at: now(), reading: result })
    return result
  }
  attempts.push('会话记录：没有找到额度读数')

  const result = unknown('codex', '读不到 Codex 额度 —— ' + attempts.join('；'))
  cache.set('codex', { at: now(), reading: result })
  return result
}

function readCodexRecordQuota(options) {
  const now = options.now ?? Date.now

  const codexHome = options.codexHome ?? process.env.CODEX_HOME ?? join(homedir(), '.codex')
  const found = latestCodexRateLimit(codexHome)
  if (!found) {
    const reading = unknown('codex', '本机 Codex 会话记录里没有找到额度读数（' + codexHome + '/sessions）')
    cache.set('codex', { at: now(), reading })
    return reading
  }

  const windows = []
  for (const slot of ['primary', 'secondary']) {
    const raw = found.limits[slot]
    if (!raw) continue
    const key = codexWindowKey(Number(raw.window_minutes))
    if (!key) continue
    windows.push({
      key,
      used_percent: clampPercent(raw.used_percent),
      resets_at: secondsToIso(raw.resets_at),
      window_minutes: apiWindowMinutes(raw),
      starts_at: apiWindowStart(raw),
      native_status: null,
    })
  }
  if (!windows.length) {
    const reading = unknown('codex', '本机最晚一条 Codex 额度读数里没有可识别的窗口')
    cache.set('codex', { at: now(), reading })
    return reading
  }

  const reached = found.limits.rate_limit_reached_type
  const reading = {
    // ★ 用读数自身的时间，不读读取时刻 —— 这样「旧数」和「新数」分得开
    observed_at: new Date(Date.parse(found.at)).toISOString(),
    windows,
    status: reached || windows.some(window => typeof window.used_percent === 'number' && window.used_percent >= 100)
      ? 'limited' : 'allowed',
  }
  const ageHours = (now() - Date.parse(found.at)) / 3_600_000
  const reason = '取自本机 Codex 会话记录里最晚的一条读数，记录时间距今 ' +
    (Math.round(ageHours * 10) / 10) + ' 小时；未发起任何 Codex 回合，也不据重置时间推定恢复（h3q9 QT03）'
  const result = exportReading('codex', 'codex-local-session-record', reading, reason)
  cache.set('codex', { at: now(), reading: result })
  return result
}

/**
 * 读某平台的额度。
 * @param {'dsh'|'claude'|'codex'} platform
 * @param {{fetchImpl?: Function, now?: Function}} [options] 测试注入点
 */
export async function readQuota(platform, options = {}) {
  if (platform === 'dsh') return readDshQuota(options)
  if (platform === 'claude') return readClaudeQuota(options)
  if (platform === 'codex') return readCodexQuota(options)
  return unknown(String(platform), '不认识的平台：' + String(platform))
}

/** 仅测试用：清掉缓存与 Claude 读数，避免用例互相影响。 */
export function resetQuotaCacheForTest() {
  cache.clear()
  claudeReading = null
}
