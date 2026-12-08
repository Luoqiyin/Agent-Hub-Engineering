import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { hash } from '../hub.mjs'
import { PilotStore, artifactCheck, owner } from './store.mjs'

const directory = process.argv[2]
if (!directory) throw Error('Usage: node ah01/verify.mjs <isolated run directory>')
const raw = path => readFileSync(join(directory, path), 'utf8')
const json = path => JSON.parse(raw(path))
const report = json('report.json')
const store = new PilotStore(join(directory, 'pilot.sqlite'))
const normal = store.read('normal', owner)
const revoked = store.read('revoked', owner)
assert.notEqual(normal.actionId, revoked.actionId)
assert.equal(store.read('normal', 'unauthorized'), null)
assert.equal(store.read('missing', 'unauthorized'), null)
store.close()

function verifyRequest(view, snapshot, expected) {
  assert.deepEqual(JSON.parse(JSON.stringify(view)), snapshot)
  assert.equal(view.attempts.length, 2)
  const [accepted, work] = view.attempts
  assert.equal(accepted.outcome, 'accepted')
  assert.equal(work.outcome, expected)
  assert.equal(accepted.sessionRef, work.sessionRef)
  assert.ok(work.nativeSeq > accepted.nativeSeq)
  const events = view.receipts
  const input = events.findIndex(r => r.kind === 'native_received' && r.attemptId === work.id)
  const disconnect = events.findIndex(r => r.kind === 'observation_disconnected' && r.attemptId === work.id)
  const output = events.findIndex(r => r.kind === 'native_output' && r.attemptId === work.id)
  assert.ok(input >= 0 && input < disconnect && disconnect < output)
  const attempts = view.attempts.map(attempt => {
    const proof = json(attempt.id + '.receipt.json')
    assert.equal(proof.id, attempt.id)
    assert.equal(proof.completed, true)
    assert.equal(proof.exit, 0)
    assert.equal(proof.forbiddenTool, false)
    const log = raw(attempt.id + '.native.jsonl')
    const events = log.trim().split('\n').map(JSON.parse)
    const nativeInput = events.find(event => event.type === 'hub.native-input')
    assert.equal(nativeInput.session, attempt.sessionRef)
    assert.equal(nativeInput.seq, attempt.nativeSeq)
    assert.equal(nativeInput.hash, proof.promptHash)
    const final = events.find(event => event.type === 'final')
    assert.equal(final.sessionId, attempt.sessionRef)
    assert.equal(final.reason.kind, 'completed')
    assert.equal(hash(final.text), attempt.replyHash)
    if (attempt.phase === 'accept') assert.equal(final.text.trim(), '接责')
    return { attemptId: attempt.id, phase: attempt.phase, runtime: proof.runtime,
      sessionSha256: hash(attempt.sessionRef), nativeSeq: attempt.nativeSeq, terminal: final.reason.kind,
      exit: proof.exit, logSha256: hash(log), promptSha256: proof.promptHash, replySha256: attempt.replyHash }
  })
  return { actionId: view.actionId, attempts, receipts: events.map(r => ({
    kind: r.kind, attemptId: r.attemptId, timeUtc: r.recordedAt,
  })) }
}

const positiveEvidence = verifyRequest(normal, report.normal, 'effect_committed')
const negativeEvidence = verifyRequest(revoked, report.negative, 'original_returned')
assert.notEqual(positiveEvidence.attempts[0].sessionSha256, negativeEvidence.attempts[0].sessionSha256)
const artifact = raw('inventory.md')
assert.equal(artifact, normal.artifact.body)
assert.equal(hash(artifact), normal.artifact.sha256)
assert.equal(normal.artifact.attemptId, normal.attempts[1].id)
assert.deepEqual(artifactCheck(artifact), normal.verification)
assert.equal(normal.verification.passed, true)
assert.equal(normal.receipts.filter(r => r.kind === 'effect_committed').length, 1)
assert.equal(revoked.artifact, null)
const blocked = revoked.receipts.find(r => r.kind === 'effect_blocked')
assert.equal(blocked?.detail.point, 'artifact_transaction')
assert.equal(blocked.detail.authorized, false)
assert.equal(blocked.attemptId, revoked.attempts[1].id)
assert.ok(revoked.receipts.findIndex(r => r.kind === 'scope_changed') <
  revoked.receipts.findIndex(r => r.kind === 'native_output' && r.attemptId === blocked.attemptId))
assert.ok(revoked.receipts.some(r => r.kind === 'scope_changed'))
assert.equal(revoked.receipts.filter(r => r.kind === 'effect_committed').length, 0)
assert.equal(basename(directory), report.runName)

console.log(JSON.stringify({
  sample: report.runName, node: report.executable, positive: positiveEvidence, negative: negativeEvidence,
  blockedAt: blocked.detail.point, blockedGrantRevision: blocked.detail.grantRevision,
  artifactSha256: normal.artifact.sha256, check: normal.verification,
}, null, 2))
