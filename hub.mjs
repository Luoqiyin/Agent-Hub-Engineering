import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { zstdDecompressSync } from 'node:zlib'

export const TASK = 'AH-PILOT-001'
export const hash = text => createHash('sha256').update(text, 'utf8').digest('hex')
export const phasePlatform = { delegate: 'codex', accept: 'dsh', produce: 'dsh', readback: 'codex' }
export const cases = '合成资料：青石站，12 份已归档，3 份待复核。云桥站，8 份已归档，2 份待复核。复核负责人是林舟。'

export function atomicJson(path, value) {
  const staging = path + '.' + randomUUID() + '.tmp'
  writeFileSync(staging, JSON.stringify(value, null, 2) + '\n', { encoding: 'utf8', flag: 'wx', flush: true })
  renameSync(staging, path)
}

export class Hub {
  constructor(directory) {
    this.directory = directory
    mkdirSync(directory, { recursive: true })
    this.db = new DatabaseSync(join(directory, 'hub.sqlite'))
    this.db.exec(`
      PRAGMA busy_timeout=5000;
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS facts (
        seq INTEGER PRIMARY KEY, type TEXT NOT NULL, data TEXT NOT NULL, at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS attempts (
        phase TEXT PRIMARY KEY, id TEXT UNIQUE NOT NULL, prompt_hash TEXT NOT NULL, expected_session TEXT
      );
    `)
  }

  close() { this.db.close() }
  facts() {
    return this.db.prepare('SELECT * FROM facts ORDER BY seq').all().map(row => ({ ...row, data: JSON.parse(row.data) }))
  }
  status() {
    const facts = this.facts()
    const pick = type => facts.find(row => row.type === type)?.data
    return {
      taskId: TASK,
      delegation: pick('delegated'),
      delivered: pick('delivered'),
      accepted: pick('accepted'),
      result: pick('returned'),
      readback: pick('readback'),
      unknown: Boolean(pick('disconnected') && !pick('returned')),
      attempts: this.db.prepare('SELECT * FROM attempts ORDER BY rowid').all(),
    }
  }

  transaction(fn) {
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

  record(type, data) {
    this.db.prepare('INSERT INTO facts (type,data,at) VALUES (?,?,?)').run(type, JSON.stringify(data), new Date().toISOString())
  }

  checkBudget() {
    if (this.facts().filter(row => row.type === 'reserved').length >= 10) throw Error('已到达 10 个真实回合的授权上限。')
  }

  reserve(phase, prompt, session = null) {
    if (!Object.hasOwn(phasePlatform, phase)) throw Error('未知回合。')
    return this.transaction(() => {
      const state = this.status()
      if (state.attempts.some(row => row.phase === phase)) throw Error('该回合已登记。先查原回执。')
      this.checkBudget()
      const valid = {
        delegate: !state.delegation && !session,
        accept: state.delegation && !session,
        produce: state.accepted?.session === session && Boolean(session) && !state.result,
        readback: state.result && state.delegation?.session === session,
      }
      if (!valid[phase]) throw Error('当前任务、回合或原会话不匹配。')
      const attempt = { phase, id: randomUUID(), prompt_hash: hash(prompt), expected_session: session }
      this.db.prepare('INSERT INTO attempts VALUES (?,?,?,?)').run(phase, attempt.id, attempt.prompt_hash, session)
      this.record('reserved', { taskId: TASK, phase, attempt: attempt.id })
      return attempt
    })
  }

  repairDshPreflight(prompt, proof) {
    return this.transaction(() => {
      this.assertNative('accept', proof)
      const state = this.status()
      if (state.delivered || state.accepted || proof.completed || proof.exit !== 1 ||
          proof.promptHash !== hash(prompt) || this.facts().some(row => row.type === 'preflight_failed')) {
        throw Error('只能修复一次已证实的 DSH 启动配置错误。')
      }
      const directory = join(this.directory, 'dsh-home/sessions')
      const log = readdirSync(directory, { recursive: true }).find(path =>
        path.split(/[\\/]/).includes(proof.session) && path.endsWith('.jsonl.zstd'))
      if (!log) throw Error('无法取得 DSH 原会话日志。')
      const rows = zstdDecompressSync(readFileSync(join(directory, log))).toString('utf8').trim().split('\n').map(JSON.parse)
      const turns = rows.filter(row => row.type === 'turn/end')
      const reason = turns[0]?.data?.reason
      if (turns.length !== 1 || reason?.kind !== 'error' ||
          !reason.error?.message?.startsWith('The selected tool executor is unavailable.') ||
          rows.some(row => /^(request\/|assistant\/|user\/message|tool\/)/.test(row.type))) {
        throw Error('原生日志无法证明失败发生在模型调用之前。')
      }
      this.checkBudget()
      const attempt = { phase: 'accept', id: randomUUID(), prompt_hash: proof.promptHash, expected_session: proof.session }
      this.record('preflight_failed', { taskId: TASK, attempt: proof.id, session: proof.session, reason: 'native-tool-executor-unavailable-before-request' })
      this.db.prepare('UPDATE attempts SET id=?, expected_session=? WHERE phase=?').run(attempt.id, proof.session, 'accept')
      this.record('reserved', { taskId: TASK, phase: 'accept', attempt: attempt.id })
      return attempt
    })
  }

  submit(message, native) {
    return this.transaction(() => {
      const current = this.status().delegation
      if (message.taskId !== TASK || message.action !== 'delegate' || message.recipient !== 'dsh-test' ||
          typeof message.request !== 'string' || !message.request.trim() || message.request.length > 300) {
        throw Error('委托的身份、范围或任务编号不符。')
      }
      const data = { taskId: TASK, from: 'codex-test', to: 'dsh-test', request: message.request, session: native.session }
      if (current) {
        if (JSON.stringify(current) !== JSON.stringify(data)) throw Error('同一委托编号对应了不同请求。')
        return { duplicate: true, delegation: current }
      }
      this.assertNative('delegate', native)
      if (!native.completed) throw Error('没有完成的委托方原生回合。')
      this.record('delegated', data)
      return { duplicate: false, delegation: data }
    })
  }

  assertNative(phase, proof) {
    const attempt = this.status().attempts.find(row => row.phase === phase)
    if (!attempt || proof.phase !== phase || proof.id !== attempt.id || proof.promptHash !== attempt.prompt_hash ||
        proof.platform !== phasePlatform[phase] || typeof proof.session !== 'string' || !proof.session ||
        (attempt.expected_session && proof.session !== attempt.expected_session)) throw Error('原回合或原生会话对不上。')
  }

  delivery(proof) {
    return this.transaction(() => {
      this.assertNative('accept', proof)
      const state = this.status()
      if (state.delivered) {
        if (state.delivered.session !== proof.session) throw Error('目标会话已变化。')
        return state.delivered
      }
      if (proof.event !== 'native-input') throw Error('缺少原生输入回执。')
      const data = { session: proof.session, attempt: proof.id, nativeSeq: proof.seq }
      this.record('delivered', data)
      return data
    })
  }

  apply(phase, proof, message) {
    return this.transaction(() => {
      this.assertNative(phase, proof)
      const state = this.status()
      if (!proof.completed || message.taskId !== TASK) throw Error('原生回执未完成或任务编号不符。')
      if (phase === 'accept') {
        if (state.delivered?.session !== proof.session || message.action !== 'accept') throw Error('尚未明确接责。')
        if (state.accepted) return state.accepted
        const data = { by: 'dsh-test', session: proof.session, attempt: proof.id }
        this.record('accepted', data)
        return data
      }
      if (phase === 'produce') {
        const markdown = typeof message.markdown === 'string' ? message.markdown.trim() : ''
        if (state.accepted?.session !== proof.session || message.action !== 'return' ||
            typeof markdown !== 'string' || !markdown.startsWith('# ') || markdown.length > 1200 ||
            !['青石站', '云桥站', '12', '3', '8', '2', '林舟'].every(fact => markdown.includes(fact))) {
          throw Error('交回的 Markdown 缺少要求的合成事实。')
        }
        const data = { taskId: TASK, receiptId: 'receipt-' + proof.id, by: 'dsh-test',
          session: proof.session, attempt: proof.id, markdown, sha256: hash(markdown + '\n') }
        if (state.result) {
          if (state.result.sha256 !== data.sha256) throw Error('同一回合出现冲突结果。')
          return state.result
        }
        this.record('returned', data)
        return data
      }
      if (phase !== 'readback' || message.action !== 'receipt_seen' || message.receiptId !== state.result?.receiptId ||
          message.sha256 !== state.result.sha256) throw Error('委托方没有确认读取到准确回执。')
      const readback = { by: 'codex-test', session: proof.session, receiptId: message.receiptId }
      if (!state.readback) this.record('readback', readback)
      return readback
    })
  }

  disconnected(proof) {
    return this.transaction(() => {
      this.assertNative('produce', proof)
      const state = this.status()
      if (state.result || state.unknown) return
      this.record('disconnected', { taskId: TASK, attempt: proof.id, session: proof.session, outcome: 'UNKNOWN_OUTCOME' })
    })
  }

  reconcile() {
    const state = this.status()
    if (state.result) return { decision: 'already-returned', receipt: state.result }
    const attempt = state.attempts.find(row => row.phase === 'produce')
    if (!attempt) return { decision: 'no-attempt' }
    let proof
    try { proof = JSON.parse(readFileSync(join(this.directory, attempt.id + '.receipt.json'), 'utf8')) }
    catch (error) {
      if (error.code !== 'ENOENT') throw error
      return { decision: 'hold-unknown', originalAttempt: attempt.id }
    }
    this.assertNative('produce', proof)
    if (!proof.completed) return { decision: 'hold-terminal-without-valid-result', originalAttempt: attempt.id }
    const receipt = this.apply('produce', proof, parseMessage(proof.text))
    return { decision: 'recovered-original-no-replay', receipt }
  }
}

export function parseMessage(text) {
  if (typeof text !== 'string') throw Error('没有结构化回复。')
  return JSON.parse(text.trim().replace(/^```(?:json)?\s*|\s*```$/gi, ''))
}
