import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { atomicJson, hash, Hub, TASK } from './hub.mjs'

test('delivery does not transfer responsibility and a recovered result never runs twice', () => {
  const directory = mkdtempSync(join(tmpdir(), 'hub-pilot-test-'))
  let hub = new Hub(directory)
  const make = (row, platform, session) => ({ phase: row.phase, id: row.id,
    promptHash: row.prompt_hash, platform, session, completed: true })
  try {
    const request = { taskId: TASK, action: 'delegate', recipient: 'dsh-test', request: '请整理盘点。' }
    const delegate = make(hub.reserve('delegate', 'delegate'), 'codex', 'codex-local')
    assert.equal(hub.submit(request, delegate).duplicate, false)
    assert.equal(hub.submit(request, delegate).duplicate, true)
    assert.throws(() => hub.submit({ ...request, request: '不同委托。' }, delegate), /不同请求/)
    const accept = make(hub.reserve('accept', 'accept'), 'dsh', 'dsh-local')
    assert.throws(() => hub.reserve('produce', 'produce', 'dsh-local'), /不匹配/)
    hub.delivery({ ...accept, event: 'native-input', seq: 1 })
    assert.ok(hub.status().delivered)
    assert.equal(hub.status().accepted, undefined)
    assert.throws(() => hub.apply('accept', { ...accept, session: 'wrong' }, { taskId: TASK, action: 'accept' }), /接责/)
    hub.apply('accept', accept, { taskId: TASK, action: 'accept' })

    const produce = make(hub.reserve('produce', 'produce', 'dsh-local'), 'dsh', 'dsh-local')
    hub.disconnected(produce)
    hub.close()
    hub = new Hub(directory)
    assert.ok(hub.status().unknown)
    assert.equal(hub.reconcile().decision, 'hold-unknown')
    assert.throws(() => hub.reserve('produce', 'produce', 'dsh-local'), /已登记/)
    const markdown = '# 盘点\n青石站 12 份，待复核 3 份。云桥站 8 份，待复核 2 份。负责人林舟。'
    const proof = { ...produce, text: JSON.stringify({ taskId: TASK, action: 'return', markdown }) }
    const file = join(directory, produce.id + '.receipt.json')
    atomicJson(file, { ...proof, session: 'wrong' })
    assert.throws(() => hub.reconcile(), /原生会话/)
    atomicJson(file, proof)
    assert.equal(hub.reconcile().receipt.sha256, hash(markdown + '\n'))
    assert.equal(hub.reconcile().decision, 'already-returned')
    assert.equal(hub.submit(request, delegate).duplicate, true)
    assert.equal(hub.facts().filter(row => row.type === 'returned').length, 1)
  } finally {
    hub.close()
    rmSync(directory, { recursive: true, force: true })
  }
})
