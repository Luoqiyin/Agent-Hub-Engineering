import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { hash } from '../hub.mjs'
import { PilotStore, artifactCheck, member, owner } from './store.mjs'

const submission = id => ({ requestId: id, actorId: owner, memberId: member,
  title: 'Synthetic report', revision: 1, audience: [owner, member] })
const markdown = '# 隔离盘点\n\n银杉库：14 件，待复核 3 件。\n河湾库：9 件，待复核 2 件。\n合计 23 件，待复核 5 件。\n'

function usingStore(t) {
  const dir = mkdtempSync(join(tmpdir(), 'ah01-test-'))
  const connections = []
  t.after(() => {
    for (const store of connections) store.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const open = () => {
    const store = new PilotStore(join(dir, 'pilot.sqlite'))
    connections.push(store)
    return store
  }
  return { open, store: open() }
}

function proof(attempt, text, session = 'native-' + attempt.request_id) {
  const promptHash = attempt.prompt_hash
  const base = { id: attempt.id, phase: attempt.phase, platform: 'dsh' }
  return { ...base, session, text, promptHash, completed: true,
    nativeInput: { ...base, event: 'native-input', session, seq: attempt.phase === 'accept' ? 1 : 5, promptHash } }
}

function accept(store, id) {
  store.submit(submission(id))
  const attempt = store.start(id, 'accept', 'accept prompt')
  store.receive(attempt.id, proof(attempt, '接责').nativeInput)
  store.collect(attempt.id, proof(attempt, '接责'))
}

test('two connections reuse a request and reserve one original attempt', t => {
  const { open, store } = usingStore(t)
  const other = open()
  const submitted = store.submit(submission('primary'))
  assert.deepEqual(other.submit(submission('primary')), submitted)
  assert.throws(() => other.submit({ ...submission('primary'), revision: 2 }), /conflict/)
  assert.notEqual(store.submit(submission('same-text')).actionId, submitted.actionId)
  const attempt = store.start('primary', 'accept', 'accept prompt')
  assert.equal(other.start('primary', 'accept', 'accept prompt'), null)
  assert.equal(other.read('primary', owner).attempts[0].id, attempt.id)
})

test('disconnect stays unknown across reopen, then the original proof commits once', t => {
  const { open, store } = usingStore(t)
  accept(store, 'primary')
  assert.equal(store.read('primary', owner).receipts.some(r => r.kind === 'responsibility_effective'), true)
  assert.equal(store.read('primary', owner).artifact, null)
  const attempt = store.start('primary', 'produce', 'work prompt')
  store.receive(attempt.id, proof(attempt, markdown).nativeInput)
  store.disconnect(attempt.id)
  const reopened = open()
  assert.equal(reopened.read('primary', owner).attempts[1].outcome, 'UNKNOWN_OUTCOME')
  assert.equal(reopened.collect(attempt.id, proof(attempt, markdown, 'wrong-session')), false)
  assert.equal(reopened.read('primary', owner).artifact, null)
  assert.equal(reopened.collect(attempt.id, proof(attempt, markdown)), true)
  assert.equal(reopened.collect(attempt.id, proof(attempt, markdown)), false)
  const view = reopened.read('primary', owner)
  assert.equal(view.artifact.sha256, hash(markdown))
  assert.equal(view.artifact.attemptId, attempt.id)
  assert.equal(view.receipts.filter(r => r.kind === 'effect_committed').length, 1)
  assert.equal(view.verification.passed, true)
  assert.equal(artifactCheck(markdown.replace('23', '123')).passed, false)
  assert.equal(artifactCheck(markdown.replace('14', '114')).passed, false)
})

test('revoked or stale dispatch is blocked and late original output stays attributable', t => {
  const { store } = usingStore(t)
  accept(store, 'revoked')
  const stopped = store.start('revoked', 'produce', 'work prompt')
  store.receive(stopped.id, proof(stopped, markdown).nativeInput)
  store.disconnect(stopped.id)
  store.change('revoked', { authorized: false })
  assert.equal(store.start('revoked', 'produce', 'work prompt'), null)
  store.change('revoked', { authorized: true, revision: 2 })
  assert.equal(store.collect(stopped.id, proof(stopped, markdown)), true)
  const view = store.read('revoked', owner)
  assert.equal(view.artifact, null)
  assert.equal(view.attempts[1].outcome, 'original_returned')
  assert.ok(view.receipts.some(r => r.kind === 'native_output' && r.attemptId === stopped.id))
  assert.ok(view.receipts.some(r => r.kind === 'effect_blocked' && r.attemptId === stopped.id))
  assert.equal(store.start('revoked', 'produce', 'work prompt'), null)

  accept(store, 'independent')
  const allowed = store.start('independent', 'produce', 'work prompt')
  store.collect(allowed.id, proof(allowed, markdown))
  store.change('independent', { authorized: false })
  assert.equal(store.read('independent', owner).artifact.attemptId, allowed.id)
  store.change('independent', { audience: [owner] })
  assert.deepEqual(store.read('independent', member), store.read('missing', member))
  assert.equal(store.read('independent', owner).artifact.attemptId, allowed.id)
})

test('a reservation and invalid proof cannot establish receipt or acceptance', t => {
  const { store } = usingStore(t)
  store.submit(submission('primary'))
  const attempt = store.start('primary', 'accept', 'accept prompt')
  assert.throws(() => store.collect(attempt.id, { ...proof(attempt, '接责'), nativeInput: null }), /native receipt/)
  assert.equal(store.read('primary', owner).receipts.some(r => r.kind === 'responsibility_effective'), false)
  assert.equal(store.receive(attempt.id, { ...proof(attempt, '').nativeInput, seq: null }), false)
  assert.equal(store.receive(attempt.id, { ...proof(attempt, '').nativeInput, promptHash: 'wrong' }), false)
  assert.equal(store.read('primary', owner).attempts[0].outcome, 'UNKNOWN_OUTCOME')
  assert.equal(store.read('primary', 'outsider'), null)
})
