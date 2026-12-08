import { mkdirSync, readFileSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { hash } from '../hub.mjs'
import { nativeTurn } from '../native.mjs'
import { memberCatalog } from './state.mjs'

export function codexRollout(directory, session) {
  if (!/^[0-9a-f-]{36}$/i.test(session ?? '')) return null
  const sessions = join(homedir(), '.codex', 'sessions')
  const birth = session[14] === '7' ? Number.parseInt(session.slice(0, 13).replace('-', ''), 16) : Date.now()
  for (const shift of [0, -1, 1]) {
    const date = new Date(birth + shift * 86400000)
    const folder = join(sessions, String(date.getFullYear()), String(date.getMonth() + 1).padStart(2, '0'),
      String(date.getDate()).padStart(2, '0'))
    let file
    try { file = readdirSync(folder).find(name => name.endsWith(session + '.jsonl')) } catch { continue }
    if (!file) continue
    const rows = readFileSync(join(folder, file), 'utf8').trim().split('\n').map(JSON.parse)
    const initialization = rows[0]
    if (initialization?.type !== 'session_meta' || initialization.payload.id !== session ||
        resolve(initialization.payload.cwd) !== resolve(directory, 'codex-session')) return null
    return rows
  }
  return null
}

function codexInput(directory, session, prompt, priorCount) {
  const rows = codexRollout(directory, session)
  if (!rows) return null
  const index = rows.findLastIndex((row, index) => index >= priorCount && row.type === 'response_item' &&
    row.payload.role === 'user' &&
    row.payload.content.some(part => part.type === 'input_text' && part.text.trimEnd() === prompt.trimEnd()))
  if (index < 0) return null
  return { type: 'response_item.user.input_text', native_seq: index + 1,
    time: rows[index].timestamp, prompt_sha256: hash(prompt) }
}

// Claude Code 按默认配置把会话存在 ~/.claude/projects/<项目目录编码>/<会话>.jsonl，桌面应用读同一处。
// 这与甲本人的 Claude 记录在同一配置下，便于桌面查看，但不是隔离存放。
export function claudeTranscript(session) {
  if (!/^[0-9a-f-]{36}$/i.test(session ?? '')) return null
  const projects = join(homedir(), '.claude', 'projects')
  let folders
  try { folders = readdirSync(projects) } catch { return null }
  for (const folder of folders) {
    let text
    try { text = readFileSync(join(projects, folder, session + '.jsonl'), 'utf8') } catch { continue }
    const rows = text.trim().split('\n').filter(Boolean).map(line => { try { return JSON.parse(line) } catch { return {} } })
    return rows.some(row => row.sessionId === session) ? rows : null
  }
  return null
}

function claudeText(content) {
  return typeof content === 'string' ? content
    : Array.isArray(content) ? content.filter(part => part.type === 'text').map(part => part.text).join('') : ''
}

// 收件以本次回合命中的用户行为证：会话号、逐字提示和该行工作目录都要对上。
// 会话中途换过目录的其他行不影响判断；转录被压缩变短时改为全量查找最后一条。
export function claudeInput(directory, session, prompt, priorCount = 0) {
  const rows = claudeTranscript(session)
  if (!rows) return null
  const cwd = resolve(directory, 'claude-session')
  const start = rows.length < priorCount ? 0 : priorCount
  const index = rows.findLastIndex((row, index) => index >= start && row.type === 'user' &&
    row.sessionId === session && row.message?.role === 'user' &&
    claudeText(row.message.content).trimEnd() === prompt.trimEnd())
  if (index < 0 || typeof rows[index].cwd !== 'string' || resolve(rows[index].cwd) !== cwd) return null
  return { type: 'claude.transcript.user', native_seq: index + 1, time: rows[index].timestamp, prompt_sha256: hash(prompt) }
}

export function liveAdapter(directory, { holdRequest } = {}) {
  mkdirSync(directory, { recursive: true })
  return async ({ memberId, sessionRef, attemptId, purpose, prompt }) => {
    const platform = memberCatalog.find(member => member.member_id === memberId)?.platform
    if (!platform) throw Error('Unknown native member')
    const priorRows = !sessionRef ? null : platform === 'codex' ? codexRollout(directory, sessionRef)
      : platform === 'claude' ? claudeTranscript(sessionRef) : null
    if (platform !== 'dsh' && sessionRef && !priorRows) throw Error('Original ' + platform + ' test session is unavailable')
    const proof = await nativeTurn(directory, { id: attemptId, phase: 'group', prompt_hash: hash(prompt),
      expected_session: sessionRef }, prompt, undefined, platform)
    const input = platform === 'dsh' && proof.nativeInput
      ? { type: 'dsh.session.user/message', native_seq: proof.nativeInput.seq, prompt_sha256: proof.promptHash }
      : platform === 'codex' ? codexInput(directory, proof.session, prompt, priorRows?.length ?? 0)
      : platform === 'claude' ? claudeInput(directory, proof.session, prompt, priorRows?.length ?? 0) : null
    const held = purpose === 'chat' && Boolean(holdRequest?.({ memberId, prompt }))
    return { session: proof.session, received: Boolean(input), terminal: !held && proof.completed, text: held ? null : proof.text,
      evidence: { source: platform + ' native CLI', prompt_sha256: proof.promptHash,
        event: input?.type ?? null, native_seq: input?.native_seq ?? null,
        completed: !held && proof.completed, exit: held ? null : proof.exit, evidence_held_in_lab: held,
        ...(held ? {} : { log: proof.logFile, reply_sha256: proof.text ? hash(proof.text) : null }),
        // Claude 回合自带的额度读数（只有百分比与重置时间，无凭据）；其它平台为 null
        quota: proof.quota ?? null } }
  }
}
