import { fork } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { atomicJson, hash } from '../hub.mjs'
import { PilotStore, member, owner } from './store.mjs'
import { requireDshConfig } from '../native.mjs'

const [command, runName, extra] = process.argv.slice(2)
if (!['run', 'continue', 'status', 'recover'].includes(command) || !/^[a-z0-9][a-z0-9-]{0,49}$/.test(runName ?? '') || extra) {
  throw Error('Usage: node ah01/pilot.mjs <run|continue|status|recover> <sample-name>')
}

const directory = join(fileURLToPath(new URL('../.local/ah01/', import.meta.url)), runName)
const database = join(directory, 'pilot.sqlite')
const workerPath = fileURLToPath(new URL('../worker.mjs', import.meta.url))
const titles = { normal: '汇总两份合成盘点记录', revoked: '汇总两份合成盘点记录（撤权对照）' }
const ids = Object.keys(titles)

function withStore(fn) {
  const store = new PilotStore(database)
  try { return fn(store) } finally { store.close() }
}

function promptFor(phase) {
  if (phase === 'accept') return '这是 AH-01 隔离合成试验。邀请你汇总两份合成盘点记录并交回一份 Markdown。' +
    '只在你明确承担这项任务时回复“接责”两个字。如不接受，请如实说明。此回合只确认是否接责。不要使用工具。'
  return '请接续本会话已接责的合成工作。资料：银杉库共 14 件，3 件待复核；河湾库共 9 件，2 件待复核。' +
    '请计算合计并交回可直接读取的 Markdown，不加代码围栏或开场白，不调用工具。' +
    '逐行格式：第一行“# 隔离盘点”，空一行，接下来每库一行“库名：N 件，待复核 N 件。”，' +
    '最后一行“合计 N 件，待复核 N 件。”。数字依据资料和计算填写。'
}

function savedProof(attemptId) {
  const file = join(directory, attemptId + '.receipt.json')
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null
}

function recover() {
  return withStore(store => {
    for (const id of ids) {
      const view = store.read(id, owner)
      for (const attempt of view?.attempts ?? []) {
        if (attempt.outcome === 'UNKNOWN_OUTCOME') {
          const proof = savedProof(attempt.id)
          if (proof) store.collect(attempt.id, proof)
        }
      }
    }
  })
}

function submit(id) {
  return withStore(store => store.submit({ requestId: id, actorId: owner, memberId: member,
    title: titles[id], revision: 1, audience: [owner, member] }))
}

function read(id, viewer = owner) { return withStore(store => store.read(id, viewer)) }

async function turn(id, phase) {
  const prompt = promptFor(phase)
  // 缺 DSH 配置时在预留账本尝试之前报错，避免留下要靠 recover 处理的待核尝试
  requireDshConfig()
  const attempt = withStore(store => store.start(id, phase, prompt))
  if (!attempt) throw Error('No new reservation for ' + id + '/' + phase + '. Use status or recover.')
  // worker 继承父进程的 HUB_DSH_MODULES / HUB_DSH_SOURCE；此前这里主动剥离会让原生入口在已配置时也失败
  const childEnv = { ...process.env }
  const child = fork(workerPath, [], { env: childEnv, silent: true, windowsHide: true })
  let stderr = ''
  let inputError
  let disconnected = false
  child.stdout.resume()
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', data => { stderr = (stderr + data).slice(-4000) })
  const closed = new Promise(resolve => {
    child.once('error', error => {
      inputError ??= error
      resolve({ exit: null, signal: null })
    })
    child.once('exit', (exit, signal) => resolve({ exit, signal }))
  })
  child.on('message', event => {
    if (event.event !== 'native-input' || inputError) return
    try {
      if (!withStore(store => store.receive(attempt.id, event))) throw Error('Original native input did not match')
      if (phase === 'produce' && !disconnected) {
        disconnected = true
        child.disconnect()
        withStore(store => {
          store.disconnect(attempt.id)
          if (id === 'revoked') store.change(id, { authorized: false })
        })
        const reopened = read(id)
        const state = reopened.attempts.find(row => row.id === attempt.id).outcome
        if (state !== 'UNKNOWN_OUTCOME' || reopened.artifact) throw Error('Premature effect or recovery')
        console.log(id + ': reopened after IPC disconnect; ' + state)
      }
    } catch (error) {
      inputError = error
    }
  })
  child.send({ directory, attempt, prompt }, error => { inputError ??= error ?? undefined })
  const transport = await closed
  atomicJson(join(directory, attempt.id + '.transport.json'), { ...transport, disconnected, workerError: stderr })
  if (inputError) throw inputError
  const proof = savedProof(attempt.id)
  if (!proof?.completed) throw Error('Native outcome unavailable for ' + id + '/' + phase +
    '. Inspect the original attempt in the isolated run directory.')
  if (phase === 'produce' && !disconnected) throw Error('Live fault sample missed the original input event')
  recover()
  const result = read(id)
  if (result.attempts.find(row => row.id === attempt.id).outcome === 'UNKNOWN_OUTCOME') throw Error('Original proof was rejected')
  console.log(id + '/' + phase + ': native proof recovered')
  return result
}

async function run() {
  recover()
  for (const id of ids) {
    const primary = submit(id)
    if (submit(id).actionId !== primary.actionId) throw Error('Duplicate request acquired a new action')
    let accepted = read(id)
    if (accepted.attempts.length === 0) accepted = await turn(id, 'accept')
    if (accepted.attempts[0]?.outcome !== 'accepted') throw Error('Check the original acceptance before continuing')
    const final = accepted.attempts.length === 1 ? await turn(id, 'produce') : accepted
    if (final.attempts[1]?.outcome === 'UNKNOWN_OUTCOME') throw Error('Check the original production attempt before continuing')
    if (id === 'normal') {
      if (!final.verification?.passed || final.artifact?.sha256 !== hash(final.artifact.body)) {
        throw Error('Original artifact did not pass its content and digest checks')
      }
      const artifactPath = join(directory, 'inventory.md')
      if (!existsSync(artifactPath)) writeFileSync(artifactPath, final.artifact.body, { encoding: 'utf8', flag: 'wx' })
      if (hash(readFileSync(artifactPath, 'utf8')) !== final.artifact.sha256) throw Error('Export digest mismatch')
    } else if (final.artifact || !final.receipts.some(r => r.kind === 'effect_blocked')) {
      throw Error('Revoked action reached or bypassed the write transaction')
    }
    if (submit(id).actionId !== primary.actionId || read(id).attempts.length !== 2) throw Error('Original action was replayed')
  }
  const normal = read('normal')
  const negative = read('revoked')
  if (!normal.artifact || negative.artifact || read('normal', 'unauthorized') !== read('missing', 'unauthorized')) {
    throw Error('Reopened result or audience control failed')
  }
  const rootEvidence = { runName, executable: process.version, normal, negative }
  atomicJson(join(directory, 'report.json'), rootEvidence)
  console.log(JSON.stringify({
    runName, normal: normal.attempts.map(row => ({ id: row.id, outcome: row.outcome, nativeSeq: row.nativeSeq })),
    negative: negative.attempts.map(row => ({ id: row.id, outcome: row.outcome, nativeSeq: row.nativeSeq })),
    sha256: normal.artifact.sha256, technicalCheck: normal.verification,
  }, null, 2))
}

if (command === 'run') {
  mkdirSync(dirname(directory), { recursive: true })
  mkdirSync(directory)
  await run()
} else {
  if (!existsSync(database)) throw Error('Original sample not found')
  if (command === 'continue') {
    await run()
  } else {
    if (command === 'recover') recover()
    console.log(JSON.stringify(Object.fromEntries(ids.map(id => [id, read(id)])), null, 2))
  }
}
