// DSH 配置传递链的回归测试（深白 · 零模型）
//
// 背景：去掉 native.mjs 的本机路径默认值之后，配置要沿「读取 → 过滤 → 剥离 → fork」整条链走一遍。
// 只看定义处会漏掉上游主动剥离（pilot 曾每回合删掉 HUB_DSH_* 再 fork worker，导致用户配了也没用）。
// 本文件把这条链的三段固定成可重跑的判据，全部零模型回合：
//   1. pilot 派生 worker 时，HUB_DSH_MODULES / HUB_DSH_SOURCE 原样传到 worker；
//   2. 缺配置时在 store.start 之前失败，不留待核尝试，也不留 dsh-home / dsh-session / 回执；
//   3. 未配置 DSH 时，import native.mjs、Codex 路径、离线 verify/status/recover 仍可用。
//
// 注意：dshRuntime 与 codexRuntime 给子进程的环境变量白名单是有意的凭据隔离，
// 本文件只验 pilot → worker 这一层的传递，不放宽也不去动那两处白名单。
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { test } from 'node:test'

const root = resolve(import.meta.dirname, '..')
const node = process.execPath
const runsRoot = join(root, '.local', 'ah01')
const SENTINEL = 'ah03-sentinel-modules-xyz'

function runPilot(args, env) {
  const base = { ...process.env }
  delete base.HUB_DSH_MODULES
  delete base.HUB_DSH_SOURCE
  return spawnSync(node, ['--disable-warning=ExperimentalWarning', 'ah01/pilot.mjs', ...args], {
    cwd: root, encoding: 'utf8', timeout: 120_000, env: { ...base, ...env },
  })
}

function freshRun(name) {
  const dir = join(runsRoot, name)
  rmSync(dir, { recursive: true, force: true })
  return dir
}

test('HUB_DSH_* 原样传到 pilot 派生的 worker', () => {
  const name = 'envcfg-propagate'
  const dir = freshRun(name)
  // 哨兵刻意指向不存在的目录：dshRuntime 会在 spawn 之前失败，因此不启动任何 DSH 回合。
  // 若 worker 收到了该值，它内部的 require 栈会带出 dirname(哨兵) —— 这是「原样」的可观察证据。
  const result = runPilot(['run', name], {
    HUB_DSH_MODULES: '/tmp/' + SENTINEL,
    HUB_DSH_SOURCE: '/tmp/ah03-sentinel-dsh-xyz',
  })
  assert.notEqual(result.status, 0, '哨兵路径下 pilot 应失败（但失败发生在 spawn 之前）')

  // worker 走到 nativeTurn → nativeTurn 在 platform==='dsh' 时通过配置校验后才建 dsh-session。
  // 若 pilot 仍剥离变量，worker 会在建目录前抛错 ⇒ 这个目录不会存在。
  assert.equal(existsSync(join(dir, 'dsh-session')), true,
    'worker 应通过配置校验并建立 dsh-session（证明收到了非空配置）')

  const transports = readdirSync(dir).filter(file => file.endsWith('.transport.json'))
  assert.ok(transports.length > 0, '应留下 worker 的 transport 记录')
  const transport = JSON.parse(readFileSync(join(dir, transports[0]), 'utf8'))
  assert.match(String(transport.workerError ?? ''), /tmp.hub-pilot\.cjs/,
    'worker 内部 require 栈应带出 dirname(HUB_DSH_MODULES)，证明传的是同一个值')
  assert.ok(!String(transport.workerError ?? '').includes('未配置 DSH'),
    'worker 不应报缺配置——它确实收到了变量')

  rmSync(dir, { recursive: true, force: true })
})

test('缺配置时在 store.start 之前失败，不留待核尝试与半成品', () => {
  const name = 'envcfg-missing'
  const dir = freshRun(name)
  const result = runPilot(['run', name], {})   // 两个变量都不设
  assert.notEqual(result.status, 0, '缺配置应失败')
  assert.match(result.stderr, /HUB_DSH_MODULES/, '报错应点名 HUB_DSH_MODULES')
  assert.match(result.stderr, /HUB_DSH_SOURCE/, '报错应点名 HUB_DSH_SOURCE')

  // 不留半成品
  assert.equal(existsSync(join(dir, 'dsh-home')), false, '不应建 dsh-home')
  assert.equal(existsSync(join(dir, 'dsh-session')), false, '不应建 dsh-session')
  const leftovers = existsSync(dir)
    ? readdirSync(dir).filter(file => /\.(receipt|transport)\.json$/.test(file))
    : []
  assert.deepEqual(leftovers, [], '不应留回执或 transport')

  // 不留待核尝试：pilot.sqlite 里 attempts 应为 0
  if (existsSync(join(dir, 'pilot.sqlite'))) {
    const query = spawnSync(node, ['--disable-warning=ExperimentalWarning', '-e', `
      const { DatabaseSync } = require('node:sqlite')
      const db = new DatabaseSync(${JSON.stringify(join(dir, 'pilot.sqlite'))}, { readOnly: true })
      const rows = db.prepare('select count(*) as n from attempts').get()
      process.stdout.write(String(rows.n))
      db.close()
    `], { cwd: root, encoding: 'utf8', timeout: 60_000 })
    assert.equal(query.status, 0, '应能只读打开 pilot.sqlite：' + query.stderr)
    assert.equal(query.stdout.trim(), '0', '缺配置不得留下待核尝试')
  }

  rmSync(dir, { recursive: true, force: true })
})

test('未配置 DSH 时 import、Codex 路径与离线命令仍可用', async () => {
  const saved = { m: process.env.HUB_DSH_MODULES, s: process.env.HUB_DSH_SOURCE }
  delete process.env.HUB_DSH_MODULES
  delete process.env.HUB_DSH_SOURCE
  try {
    // ① import 不抛错（模块顶层不做校验）
    const native = await import('../native.mjs')
    assert.equal(typeof native.nativeTurn, 'function')
    assert.equal(typeof native.requireDshConfig, 'function')

    // ② Codex 路径不经过 DSH 配置门：给它一个不存在的 rollout，
    //    应报 Codex 自己的错（rollout 不可用），而不是「未配置 DSH」。
    let codexError = null
    try {
      await native.nativeTurn(join(root, '.local', 'ah01', 'envcfg-codex'), {
        phase: 'accept', id: 'envcfg-codex', prompt_hash: 'x',
      }, 'p', () => {}, 'codex')
    } catch (error) { codexError = error?.message ?? String(error) }
    assert.ok(codexError, 'Codex 路径应报错（本测试不启动 CLI）')
    assert.doesNotMatch(codexError, /HUB_DSH_MODULES|HUB_DSH_SOURCE|未配置 DSH/,
      'Codex 路径不应被 DSH 配置挡住')
  } finally {
    if (saved.m !== undefined) process.env.HUB_DSH_MODULES = saved.m
    if (saved.s !== undefined) process.env.HUB_DSH_SOURCE = saved.s
  }

  // ③ 离线命令：未配置 DSH 时仍应报自己的错，而不是 DSH 配置错
  const status = runPilot(['status', 'envcfg-no-such-sample'], {})
  assert.match(status.stderr, /Original sample not found/, 'status 应报样本不存在')
  assert.doesNotMatch(status.stderr, /HUB_DSH_MODULES|HUB_DSH_SOURCE/, 'status 不应被 DSH 配置挡住')

  const verify = spawnSync(node, ['--disable-warning=ExperimentalWarning', 'ah01/verify.mjs',
    '.local/ah01/envcfg-no-such-sample'], {
    cwd: root, encoding: 'utf8', timeout: 60_000,
    env: Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^HUB_DSH_(MODULES|SOURCE)$/.test(k))),
  })
  assert.match(verify.stderr, /ENOENT|report\.json/, 'verify 应报证据文件缺失')
  assert.doesNotMatch(verify.stderr, /HUB_DSH_MODULES|HUB_DSH_SOURCE/, 'verify 不应被 DSH 配置挡住')
})
