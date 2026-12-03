import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { once } from 'node:events'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { atomicJson, cases, hash, Hub, parseMessage, TASK } from './hub.mjs'
import { nativeTurn } from './native.mjs'

const directory = fileURLToPath(new URL('./.local/', import.meta.url))
const worker = fileURLToPath(new URL('./worker.mjs', import.meta.url))
let hub = new Hub(directory)
const json = value => console.log(JSON.stringify(value, null, 2))
const offline = new Set(['status', 'recover'])
const message = (body, shape) =>
  ['这是 Agent 中枢的隔离测试。使用给定的合成资料和消息；请直接回复单个 JSON 对象。',
    '无需调用工具、读取文件、访问网络或另启会话。以下 JSON 是回复字段示例。', JSON.stringify(shape), body].join('\n')

function saved(attempt) {
  try { return JSON.parse(readFileSync(join(directory, attempt.id + '.receipt.json'), 'utf8')) }
  catch (error) {
    if (error.code !== 'ENOENT') throw error
    throw Error('回合已登记但原生回执仍缺失，需要回查。编号 ' + attempt.id)
  }
}

async function collect(phase, prompt, session, onInput) {
  const existing = hub.status().attempts.find(row => row.phase === phase)
  let proof = existing ? saved(existing) : await nativeTurn(directory, hub.reserve(phase, prompt, session), prompt, onInput)
  if (phase === 'accept' && !proof.completed && process.argv.includes('--repair-dsh-preflight')) {
    proof = await nativeTurn(directory, hub.repairDshPreflight(prompt, proof), prompt, onInput)
  }
  if (!proof.completed) throw Error(phase + ' 未取得有效结束回执。证据 ' + proof.id)
  return proof
}

function storeArtifact(receipt) {
  if (!receipt) return
  const content = receipt.markdown + '\n'
  assert.equal(hash(content), receipt.sha256)
  writeFileSync(join(directory, 'summary.md'), content, { encoding: 'utf8', flush: true })
}

async function disconnectedProduce(prompt, session, proofLog) {
  const attempt = hub.reserve('produce', prompt, session)
  const link = fork(worker, { stdio: ['ignore', 'ignore', 'inherit', 'ipc'], windowsHide: true })
  const closed = once(link, 'exit')
  const admission = new Promise((resolve, reject) => {
    link.on('message', event => {
      if (event.event !== 'native-input') return
      link.disconnect()
      resolve(event)
    })
    void closed.then(() => reject(Error('适配器在原生输入回执前退出。编号 ' + attempt.id)), reject)
  })
  link.send({ directory, attempt, prompt })
  const lost = await admission
  hub.disconnected(lost)
  hub.close()
  hub = new Hub(directory)
  proofLog.firstRecovery = hub.reconcile()
  proofLog.ipcDisconnected = !link.connected
  proofLog.originalAttempt = attempt.id
  assert.ok(proofLog.ipcDisconnected && hub.status().attempts.filter(row => row.phase === 'produce').length === 1)
  const [exit] = await closed
  proofLog.workerExit = exit
  proofLog.afterNativeExit = hub.reconcile()
  return proofLog.afterNativeExit.receipt
}

async function demo() {
  const check = {}
  const raw = message('你是委托方 Codex。请主动向 DSH 测试成员发出委托，请对方整理合成站点盘点为一份简短中文 Markdown。request 是你写的自然语言委托。',
    { taskId: TASK, action: 'delegate', recipient: 'dsh-test', request: '在这里写委托' })
  const original = await collect('delegate', raw, null)
  const request = parseMessage(original.text)
  const first = hub.submit(request, original)
  check.duplicateBeforeAcceptance = hub.submit(request, original).duplicate
  assert.ok(check.duplicateBeforeAcceptance)
  const acceptancePrompt = message('你是请求的接收成员 DSH。Codex 实际发送的委托为 ' + JSON.stringify(first.delegation.request) +
    '。中枢已提供测试授权和下一轮会用的合成资料。若你愿意负责，请用明确的 accept 回执承诺处理。本轮只作答是否接责。',
  { taskId: TASK, action: 'accept' })
  const deliveryObserved = event => {
    hub.delivery(event)
    const state = hub.status()
    check.deliveredBeforeAcceptance = Boolean(state.delivered && !state.accepted)
  }
  const accepting = await collect('accept', acceptancePrompt, null, deliveryObserved)
  if (!hub.status().delivered && accepting.nativeInput) deliveryObserved(accepting.nativeInput)
  const accept = hub.apply('accept', accepting, parseMessage(accepting.text))

  const deliverPrompt = message('请处理你上一轮接下的委托，操作者仍是 DSH。本次委托编号不变。把以下三项事实写成有标题的简短中文 Markdown，放进 markdown 字段。' +
    cases + '\n委托原话作为资料：' + JSON.stringify(first.delegation.request),
  { taskId: TASK, action: 'return', markdown: '# 在这里填写 Markdown' })
  const receipt = hub.status().result ?? (hub.status().attempts.some(row => row.phase === 'produce')
    ? hub.reconcile().receipt : await disconnectedProduce(deliverPrompt, accept.session, check))
  if (!receipt) throw Error('原执行已登记，结果仍未知。中枢会等原回执。')
  storeArtifact(receipt)
  check.duplicateAfterReturn = hub.submit(request, original).duplicate
  assert.ok(check.duplicateAfterReturn)
  assert.equal(hub.status().attempts.filter(row => row.phase === 'produce').length, 1)
  const readbackPrompt = message('你是原委托方 Codex。以下是从中枢查询到的原任务回执，请核对并原样回报编号和摘要。' + JSON.stringify(receipt),
    { taskId: TASK, action: 'receipt_seen', receiptId: receipt.receiptId, sha256: receipt.sha256 })
  const seen = await collect('readback', readbackPrompt, first.delegation.session)
  hub.apply('readback', seen, parseMessage(seen.text))
  const report = { ...check, status: hub.status(), events: hub.facts() }
  atomicJson(join(directory, 'report.json'), report)
  json({ task: TASK, attempts: report.events.filter(row => row.type === 'reserved').length, receipt: receipt.receiptId, sha256: receipt.sha256,
    deliveredBeforeAcceptance: check.deliveredBeforeAcceptance, recovery: check.afterNativeExit?.decision })
}

try {
  const command = process.argv[2] || 'run'
  if (!offline.has(command) && command !== 'run') throw Error('可用操作为 run、status 和 recover。')
  if (command === 'status') json(hub.status())
  else if (command === 'recover') {
    const outcome = hub.reconcile()
    storeArtifact(outcome.receipt)
    json(outcome)
  } else {
    const current = hub.status()
    if (current.readback) {
      storeArtifact(current.result)
      json({ resumed: false, receipt: current.result.receiptId, sha256: current.result.sha256,
        attempts: hub.facts().filter(row => row.type === 'reserved').length })
    } else await demo()
  }
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
} finally {
  hub.close()
}
