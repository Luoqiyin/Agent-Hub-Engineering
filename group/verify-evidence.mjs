import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { visibleMessage } from './state.mjs'
import { hash } from '../hub.mjs'
import { codexRollout } from './native.mjs'

const directory = process.argv[2]
if (!directory) throw new Error('Usage: node group/verify-evidence.mjs <isolated sample directory>')
const read = path => readFileSync(resolve(directory, path), 'utf8')
const report = JSON.parse(read('group-evidence.json'))
const ledger = new DatabaseSync(resolve(directory, 'public-group.sqlite'), { readOnly: true })
let persisted
try {
  persisted = JSON.parse(ledger.prepare('SELECT document FROM public_group WHERE id=1').get().document)
} finally {
  ledger.close()
}
const cases = [report.f1, report.f2Silence, report.f2Unknown, report.f3Single]
for (const item of cases) {
  const message = persisted.messages.find(row => row.id === item.message_id)
  assert.ok(message)
  assert.deepEqual(message.deliveries.map(row => row.attempt_id), item.deliveries.map(row => row.attempt_id))
  assert.deepEqual(Object.fromEntries(message.deliveries.map(row => [row.member_id, row.outcome_kind])), item.outcomes)
}
assert.equal(persisted.messages.filter(row => row.request === 'f1-first').length, 1)
assert.equal(persisted.messages.filter(row => visibleMessage(persisted, row.id)).length, report.f3.retained_count)
assert.equal(persisted.members.filter(row => row.availability === 'available').length, 0)
assert.equal(persisted.messages.some(row => row.request === 'f3-zero'), false)
const deliveries = cases.flatMap(row => row.deliveries)
const rows = [...report.probes.map(row => ({
  attempt_id: row.attempt_id, native_evidence: row.evidence, session_sha256: row.session_sha256,
})), ...deliveries.filter(row => row.attempt_id).map(row => ({
  ...row, session_sha256: row.native_binding.session_sha256,
}))]
const output = []
for (const row of rows) {
  assert.match(row.attempt_id, /^[a-f0-9-]{36}$/)
  const proof = JSON.parse(read(join('native', row.attempt_id + '.receipt.json')))
  const log = read(join('native', row.attempt_id + '.native.jsonl'))
  const events = log.trim().split('\n').map(JSON.parse)
  const evidence = row.native_evidence
  assert.equal(proof.id, row.attempt_id)
  assert.equal(proof.promptHash, evidence.prompt_sha256)
  assert.equal(hash(proof.session), row.session_sha256)
  assert.equal(proof.completed, true)
  assert.equal(proof.exit, 0)
  assert.equal(proof.forbiddenTool, false)
  let usage = null
  if (proof.platform === 'dsh') {
    const input = events.find(event => event.type === 'hub.native-input')
    assert.equal(input?.hash, evidence.prompt_sha256)
    assert.equal(input.session, proof.session)
    assert.equal(input.seq, evidence.native_seq)
    const final = events.find(event => event.type === 'final')
    assert.equal(final?.sessionId, proof.session)
    assert.equal(final.reason.kind, 'completed')
    assert.equal(hash(final.text), hash(proof.text))
  } else {
    assert.equal(proof.platform, 'codex')
    assert.equal(evidence.event, 'response_item.user.input_text')
    assert.ok(Number.isSafeInteger(evidence.native_seq) && evidence.native_seq > 0)
    const inputRecord = codexRollout(resolve(directory, 'native'), proof.session)?.[evidence.native_seq - 1]
    assert.equal(inputRecord?.type, 'response_item')
    assert.equal(inputRecord.payload.role, 'user')
    assert.ok(inputRecord.payload.content.some(item =>
      item.type === 'input_text' && hash(item.text.trimEnd()) === evidence.prompt_sha256))
    assert.equal(events.find(event => event.type === 'thread.started')?.thread_id, proof.session)
    const final = events.findLast(event => event.type === 'item.completed' && event.item?.type === 'agent_message')
    assert.equal(hash(final.item.text), hash(proof.text))
    usage = events.find(event => event.type === 'turn.completed')?.usage
    assert.ok(usage)
  }
  if (evidence.evidence_held_in_lab) {
    assert.equal(row.outcome_kind, 'unknown_outcome')
    assert.equal(evidence.completed, false)
  } else {
    assert.equal(evidence.completed, true)
    assert.equal(hash(proof.text), evidence.reply_sha256)
  }
  if (row.outcome_kind === 'legitimate_silence') assert.match(proof.text.trim(), /^SILENCE:\s*\S/)
  output.push({ attempt_id: row.attempt_id, platform: proof.platform, native_seq: evidence.native_seq,
    session_sha256: row.session_sha256, log_sha256: hash(log), held: Boolean(evidence.evidence_held_in_lab),
    ...(usage ? { native_usage: usage } : {}) })
}
assert.equal(rows.length, 9)
assert.equal(new Set(rows.map(row => row.attempt_id)).size, 9)
for (const platform of ['dsh', 'codex']) {
  const events = output.filter(row => row.platform === platform)
  assert.equal(new Set(events.map(row => row.session_sha256)).size, 1)
  assert.equal(new Set(events.map(row => row.native_seq)).size, events.length)
}
assert.notEqual(report.probes[0].session_sha256, report.probes[1].session_sha256)
assert.deepEqual(report.f3.readiness, [2, 1, 0])
console.log(JSON.stringify({ ...report, native_log_checks: output }, null, 2))
