import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { hash } from '../hub.mjs'

export const owner = 'ah01-test-operator'
export const member = 'ah01-isolated-dsh'
const maxStarts = 4
const acceptance = '接责'
const sessionPattern = /^[A-Za-z0-9_-]{1,128}$/

export function artifactCheck(body) {
  const fields = [
    /^# 隔离盘点$/m,
    /^银杉库：14 件，待复核 3 件。$/m,
    /^河湾库：9 件，待复核 2 件。$/m,
    /^合计 23 件，待复核 5 件。$/m,
  ]
  return { method: 'AH-01 synthetic inventory v1', passed: fields.every(field => field.test(body)) }
}

export class PilotStore {
  constructor(path) {
    this.db = new DatabaseSync(path)
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS requests (
        id TEXT PRIMARY KEY, action_id TEXT NOT NULL UNIQUE, fingerprint TEXT NOT NULL,
        payload TEXT NOT NULL, audience TEXT NOT NULL, revision INTEGER NOT NULL,
        grant_revision INTEGER NOT NULL DEFAULT 1, authorized INTEGER NOT NULL DEFAULT 1
      ) STRICT;
      CREATE TABLE IF NOT EXISTS attempts (
        id TEXT PRIMARY KEY, request_id TEXT NOT NULL REFERENCES requests(id),
        phase TEXT NOT NULL CHECK (phase IN ('accept','produce')), prompt_hash TEXT NOT NULL,
        expected_session TEXT, session TEXT, native_seq INTEGER, outcome TEXT NOT NULL,
        revision INTEGER NOT NULL, grant_revision INTEGER NOT NULL, reply_hash TEXT,
        UNIQUE (request_id, phase), UNIQUE (session, native_seq)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS receipts (
        seq INTEGER PRIMARY KEY, request_id TEXT NOT NULL REFERENCES requests(id),
        attempt_id TEXT REFERENCES attempts(id), kind TEXT NOT NULL, recorded_at TEXT NOT NULL, detail TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS artifacts (
        request_id TEXT PRIMARY KEY REFERENCES requests(id), attempt_id TEXT NOT NULL REFERENCES attempts(id),
        revision INTEGER NOT NULL, body TEXT NOT NULL, sha256 TEXT NOT NULL, verification TEXT NOT NULL
      ) STRICT;
    `)
  }

  close() { this.db.close() }

  #transaction(fn) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const value = fn()
      this.db.exec('COMMIT')
      return value
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  #event(request, attempt, kind, detail = {}) {
    this.db.prepare('INSERT INTO receipts(request_id, attempt_id, kind, recorded_at, detail) VALUES(?,?,?,?,?)')
      .run(request, attempt, kind, new Date().toISOString(), JSON.stringify(detail))
  }

  #request(id) { return this.db.prepare('SELECT * FROM requests WHERE id = ?').get(id) }
  #attempt(id) { return this.db.prepare('SELECT * FROM attempts WHERE id = ?').get(id) }

  submit({ requestId, actorId, memberId, title, revision, audience }) {
    if (!sessionPattern.test(requestId ?? '') || actorId !== owner || memberId !== member ||
        typeof title !== 'string' || !title.trim() || !Number.isSafeInteger(revision) || revision < 1 ||
        !Array.isArray(audience) || !audience.includes(owner) || !audience.includes(member) ||
        audience.some(id => id !== owner && id !== member)) throw Error('invalid synthetic request')
    const readers = [...new Set(audience)].sort()
    const payload = JSON.stringify({ actorId, memberId, title, revision, audience: readers })
    return this.#transaction(() => {
      const fingerprint = hash(payload)
      const existing = this.#request(requestId)
      if (existing && existing.fingerprint !== fingerprint) throw Error('request ID conflict')
      if (existing) return { requestId, actionId: existing.action_id }
      const actionId = randomUUID()
      this.db.prepare('INSERT INTO requests(id,action_id,fingerprint,payload,audience,revision) VALUES(?,?,?,?,?,?)')
        .run(requestId, actionId, fingerprint, payload, JSON.stringify(readers), revision)
      this.#event(requestId, null, 'hub_registered', { actorId, memberId })
      return { requestId, actionId }
    })
  }

  start(requestId, phase, prompt) {
    return this.#transaction(() => {
      const request = this.#request(requestId)
      if (!request || !request.authorized || !JSON.parse(request.audience).includes(member) ||
          !['accept', 'produce'].includes(phase)) return null
      const attempts = this.db.prepare('SELECT * FROM attempts WHERE request_id = ?').all(requestId)
      if (attempts.some(attempt => attempt.phase === phase)) return null
      const accepted = attempts.find(attempt => attempt.phase === 'accept')
      if (phase === 'produce' && (accepted?.outcome !== 'accepted' || accepted.revision !== request.revision ||
          accepted.grant_revision !== request.grant_revision)) return null
      const { n } = this.db.prepare('SELECT COUNT(*) n FROM attempts').get()
      if (n >= maxStarts) return null
      const id = randomUUID()
      this.db.prepare(`INSERT INTO attempts
        (id,request_id,phase,prompt_hash,expected_session,outcome,revision,grant_revision) VALUES (?,?,?,?,?,?,?,?)`)
        .run(id, requestId, phase, hash(prompt), phase === 'produce' ? accepted.session : null,
          'UNKNOWN_OUTCOME', request.revision, request.grant_revision)
      this.#event(requestId, id, 'attempt_reserved', { phase, revision: request.revision, grantRevision: request.grant_revision })
      return this.#attempt(id)
    })
  }

  #recordInput(attempt, input) {
    if (!attempt || input?.id !== attempt.id || input.event !== 'native-input' || input.platform !== 'dsh' ||
        input.phase !== attempt.phase || input.promptHash !== attempt.prompt_hash || typeof input.session !== 'string' ||
        !sessionPattern.test(input.session) || !Number.isSafeInteger(input.seq) || input.seq < 1 ||
        (attempt.expected_session !== null && attempt.expected_session !== input.session)) return false
    if (attempt.session) return attempt.session === input.session && attempt.native_seq === input.seq
    const bound = this.db.prepare('SELECT request_id FROM attempts WHERE session = ? LIMIT 1').get(input.session)
    if (bound && (bound.request_id !== attempt.request_id || attempt.phase === 'accept')) return false
    const reused = this.db.prepare('SELECT id FROM attempts WHERE session = ? AND native_seq = ?').get(input.session, input.seq)
    if (reused) return false
    this.db.prepare('UPDATE attempts SET session=?, native_seq=? WHERE id=?').run(input.session, input.seq, attempt.id)
    this.#event(attempt.request_id, attempt.id, 'native_received', { sessionRef: input.session,
      nativeSeq: input.seq, promptHash: input.promptHash })
    return true
  }

  receive(id, input) {
    return this.#transaction(() => this.#recordInput(this.#attempt(id), input))
  }

  disconnect(id) {
    return this.#transaction(() => {
      const attempt = this.#attempt(id)
      if (!attempt || attempt.outcome !== 'UNKNOWN_OUTCOME') return false
      this.#event(attempt.request_id, id, 'observation_disconnected', { transport: 'worker IPC' })
      return true
    })
  }

  change(requestId, { authorized, revision, audience }) {
    return this.#transaction(() => {
      const request = this.#request(requestId)
      if (!request) throw Error('unknown synthetic request')
      const readers = audience ?? JSON.parse(request.audience)
      const version = revision ?? request.revision
      if (!Array.isArray(readers) || !readers.includes(owner) || readers.some(id => id !== owner && id !== member) ||
          !Number.isSafeInteger(version) || version < request.revision ||
          (authorized !== undefined && typeof authorized !== 'boolean')) throw Error('invalid scope change')
      const allowed = authorized === undefined ? request.authorized : Number(authorized)
      const grantRevision = request.grant_revision + 1
      this.db.prepare('UPDATE requests SET authorized=?, revision=?, audience=?, grant_revision=? WHERE id=?')
        .run(allowed, version, JSON.stringify([...new Set(readers)].sort()), grantRevision, requestId)
      this.#event(requestId, null, 'scope_changed', { authorized: Boolean(allowed), revision: version, grantRevision })
    })
  }

  collect(id, proof) {
    return this.#transaction(() => {
      const attempt = this.#attempt(id)
      if (!attempt || attempt.outcome !== 'UNKNOWN_OUTCOME' || proof?.completed !== true || proof.id !== id ||
          proof.phase !== attempt.phase || proof.platform !== 'dsh' || proof.promptHash !== attempt.prompt_hash ||
          typeof proof.text !== 'string' || proof.text.length > 4000) return false
      if (!proof.nativeInput) throw Error('missing native receipt')
      if (proof.session !== proof.nativeInput.session || !this.#recordInput(attempt, proof.nativeInput)) return false
      const request = this.#request(attempt.request_id)
      const replyHash = hash(proof.text)
      const scopeMatches = request.authorized && attempt.revision === request.revision &&
        attempt.grant_revision === request.grant_revision && JSON.parse(request.audience).includes(member)
      this.#event(request.id, id, 'native_output', { sessionRef: proof.session, replyHash })
      let outcome = 'original_returned'
      if (attempt.phase === 'accept') {
        const accepted = proof.text.trim() === acceptance
        if (accepted) this.#event(request.id, id, 'native_accepted')
        if (accepted && scopeMatches) {
          outcome = 'accepted'
          this.#event(request.id, id, 'responsibility_effective')
        }
      } else if (scopeMatches) {
        const verification = artifactCheck(proof.text)
        this.db.prepare('INSERT INTO artifacts VALUES (?,?,?,?,?,?)')
          .run(request.id, id, attempt.revision, proof.text, replyHash, JSON.stringify(verification))
        this.#event(request.id, id, 'effect_committed', { revision: attempt.revision, sha256: replyHash })
        this.#event(request.id, id, 'artifact_returned', { sha256: replyHash })
        this.#event(request.id, id, 'technical_check', verification)
        outcome = 'effect_committed'
      } else {
        this.#event(request.id, id, 'effect_blocked', { point: 'artifact_transaction', revision: request.revision,
          grantRevision: request.grant_revision, authorized: Boolean(request.authorized) })
      }
      this.db.prepare('UPDATE attempts SET outcome=?, reply_hash=? WHERE id=?').run(outcome, replyHash, id)
      return true
    })
  }

  read(requestId, viewerId) {
    return this.#transaction(() => {
      const request = this.#request(requestId)
      if (!request || !JSON.parse(request.audience).includes(viewerId)) return null
      const record = this.db.prepare('SELECT * FROM artifacts WHERE request_id=?').get(requestId)
      const attempts = this.db.prepare(`SELECT id,phase,session AS sessionRef, native_seq AS nativeSeq,
        outcome,revision,grant_revision AS grantRevision,reply_hash AS replyHash
        FROM attempts WHERE request_id=? ORDER BY rowid`).all(requestId)
      const receipts = this.db.prepare('SELECT * FROM receipts WHERE request_id=? ORDER BY seq').all(requestId)
        .map(row => ({ kind: row.kind, attemptId: row.attempt_id, recordedAt: row.recorded_at, detail: JSON.parse(row.detail) }))
      return { requestId, actionId: request.action_id, ...JSON.parse(request.payload), ...{
        platform: 'dsh', bindingRevision: 1, revision: request.revision, audience: JSON.parse(request.audience),
        grantRevision: request.grant_revision, authorized: Boolean(request.authorized), attempts, receipts,
        artifact: record ? { attemptId: record.attempt_id, revision: record.revision, sha256: record.sha256, body: record.body } : null,
        verification: record ? JSON.parse(record.verification) : null,
      } }
    })
  }
}
