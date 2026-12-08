import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { hash } from '../hub.mjs'

export const operator = 'mem_jia'
export const groupId = 'public_group_main'
// 可接入的原生成员。新样本按名册建群，已有样本沿用其文档里的成员，不因名册改变而换人。
export const memberCatalog = [
  { member_id: 'mem_shenbai', display_name: '深白', platform: 'dsh', platform_label: 'DSH 原生', avatar_char: '深' },
  { member_id: 'mem_bizai', display_name: '闭崽', platform: 'codex', platform_label: 'Codex 原生', avatar_char: '闭' },
  { member_id: 'mem_claude', display_name: 'Claude', platform: 'claude', platform_label: 'Claude Code 原生', avatar_char: 'C' },
]
export const nativeMembers = memberCatalog.slice(0, 2)
export const human = { member_id: operator, display_name: '甲', kind: 'human', platform_label: '本机人类入口', avatar_char: '甲' }
const audienceOf = state => [operator, ...state.members.map(member => member.member_id)]

export function rosterFor(ids) {
  if (!ids) return nativeMembers
  const list = [...new Set(String(ids).split(',').map(id => id.trim()).filter(Boolean))]
  const roster = list.map(id => memberCatalog.find(member => member.member_id === id))
  if (!roster.length || roster.some(member => !member)) {
    throw Error('Unknown group member. Use ' + memberCatalog.map(member => member.member_id).join(', '))
  }
  return roster
}
const key = /^[A-Za-z0-9_-]{1,100}$/
// 样本历史存为单个文档，这是存储上的技术上限，不是发言配额
export const maxMessages = 2000

export class GroupError extends Error {
  constructor(status, code, field = null) {
    super(code)
    this.status = status
    if (field) this.field = field   // 出错的是哪个字段；界面据此高亮
  }
}

export const notFound = () => new GroupError(404, 'not_found')
export const now = () => new Date().toISOString()

// 自主发言参数的默认值（甲 12-08：这些都要能在界面里改，不写死在代码里）。
// 群状态里的 state.autonomy 只存改过的字段，null 表示恢复默认。
export const autonomyDefaults = Object.freeze({
  hard_cap_percent: 90,        // 任一窗口用到这个比例就暂停自主发言（50–95）
  budget_mode: 'pace',         // pace 按时间进度给预算；cap_only 只看上限
  budget_floor_percent: 5,     // 窗口刚刷新时的起步额度（0–20）
  stale_minutes: 15,           // 读数超过多少分钟没更新就按未知处理（5–60）
  idle_first_minutes: 10,      // 群里安静多久第一次给开新话题的机会（2–120）
  idle_max_minutes: 240,       // 没人开口时间隔加倍的上限，不小于 idle_first（≤1440）
})

/** 生效的自主发言参数 = 默认值 + 群状态里的覆盖（null 视为没设）。 */
export function autonomyOf(state) {
  const out = { ...autonomyDefaults }
  for (const [field, value] of Object.entries(state?.autonomy ?? {})) {
    if (value === null || value === undefined) continue
    out[field] = value
  }
  return out
}

/** 名字的第一个字做头像；空名不给头像。 */
export const avatarOf = name => [...String(name ?? '').trim()][0] ?? null

/** 某个人的生效名：改过就用改的，null 或没设就回落到默认名。 */
export function nameOf(state, memberId) {
  if (memberId === operator) {
    const own = state?.names?.human
    return typeof own === 'string' && own.trim() ? own : human.display_name
  }
  const own = state?.names?.members?.[memberId]
  if (typeof own === 'string' && own.trim()) return own
  const found = (state?.members ?? []).find(record => record.member_id === memberId)
    ?? memberCatalog.find(record => record.member_id === memberId)
  return found?.display_name ?? memberId
}

/** 快照与 controls 返回值里的 settings 块。names.members 只放用户改过的。 */
export function settingsOf(state) {
  return {
    autonomy: autonomyOf(state),
    autonomy_defaults: { ...autonomyDefaults },
    names: { human: nameOf(state, operator), members: { ...(state?.names?.members ?? {}) } },
  }
}

function initial(roster = nativeMembers) {
  return {
    revision: 1, enabled: false, launches: 0,
    autonomy: {},                                  // 只存改过的自主发言参数
    names: { human: null, members: {} },            // 只存改过的名字
    members: roster.map(member => ({ ...member, kind: 'native_agent',
      binding_revision: 0, session_ref: null, availability: 'unknown', checked_at: null, reason: '本次主机尚未完成原生往返' })),
    messages: [],
  }
}

export class GroupData {
  constructor(path, roster) {
    this.db = new DatabaseSync(path)
    this.db.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL')
    this.db.exec('CREATE TABLE IF NOT EXISTS public_group (id INTEGER PRIMARY KEY CHECK (id=1), document TEXT NOT NULL) STRICT')
    this.get = this.db.prepare('SELECT document FROM public_group WHERE id=1')
    this.set = this.db.prepare('UPDATE public_group SET document=? WHERE id=1')
    this.db.prepare('INSERT OR IGNORE INTO public_group VALUES(1,?)').run(JSON.stringify(initial(roster)))
  }

  read() { return JSON.parse(this.get.get().document) }

  edit(fn) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const state = this.read()
      const result = fn(state)
      this.set.run(JSON.stringify(state))
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  close() { this.db.close() }
}

export function parseSubmission(input) {
  const { client_request_id: id, body, mentioned_member_ids: mentions = [], reply_to_message_id: quote = null } = input
  if (typeof id !== 'string' || !key.test(id) || typeof body !== 'string' || !body.trim() || body.length > 4000 ||
      !Array.isArray(mentions) || mentions.length > memberCatalog.length ||
      !mentions.every(id => memberCatalog.some(member => member.member_id === id)) ||
      (quote !== null && (typeof quote !== 'string' || !key.test(quote)))) throw new GroupError(400, 'invalid_message')
  return { id, body: body.trim(), mentions: [...new Set(mentions)].sort(), quote }
}

export function visibleMessage(state, id, viewer = operator) {
  const message = state.messages.find(record => record.id === id && record.readers.includes(viewer))
  if (!message) return undefined
  const sources = message.input_sources ?? (message.author.kind === 'native_agent' && message.quote ? [message.quote] : [])
  return sources.every(source => visibleMessage(state, source, viewer)) ? message : undefined
}

export function viewMessage(state, message, viewer = operator) {
  const linked = visibleMessage(state, message.quote, viewer)
  const followed = visibleMessage(state, message.followed, viewer)
  const deliveries = message.deliveries.map(({ evidence, binding, ...delivery }) => ({
    ...delivery, reply_message_id: visibleMessage(state, delivery.reply_message_id, viewer)?.id ?? null,
  }))
  return {
    message_id: message.id, client_request_id: message.request, group_id: groupId,
    created_at: message.time, author: message.author, body: message.body,
    audience: { scope: 'public_group', label: '唯一公共群', mentioned_member_ids: message.mentions, visible_member_ids: message.readers },
    reply_to: linked ? { message_id: linked.id, author_name: linked.author.display_name, excerpt: linked.body.slice(0, 100) } : null,
    natural_followup_of_message_id: followed?.id ?? null, natural_followup_author: followed?.author.display_name ?? null,
    visibility_state: 'visible', guard_events: message.guards,
    receipt: { host_status: 'accepted', host_accepted_at: message.time, authority_version: message.revision, deliveries },
  }
}

export function memberAvailable(state, member) {
  // 不设启动次数上限：资源边界按真实额度判断（N01 C03、N02 B10），launches 只计数
  return member.availability === 'available'
}

export function snapshot(state, dataMode) {
  const members = state.members.map(member => {
    const display = nameOf(state, member.member_id)   // 生效名：改过就用改的
    return {
    member_id: member.member_id, display_name: display, kind: member.kind, avatar_char: avatarOf(display),
    native_binding: { platform: member.platform, platform_label: member.platform_label, native_session_id: member.session_ref,
      binding_revision: member.binding_revision,
      evidence_level: member.availability === 'available' ? (dataMode === 'live' ? 'ROUNDTRIP_VERIFIED' : 'SIMULATED') : 'UNKNOWN' },
    availability: memberAvailable(state, member) ? 'available' : member.availability === 'available' ? 'degraded' : member.availability,
    availability_reason: member.reason,
    last_observed_at: member.checked_at,
    }
  })
  const available = members.filter(member => member.availability === 'available').length
  const humanName = nameOf(state, operator)
  return {
    group_id: groupId, title: '唯一公共群', host_id: 'ah01-isolated-host', data_mode: dataMode,
    available_native_count: available, required_native_for_v1: 2,
    readiness_level: available === 2 ? 'ready_multi' : available === 1 ? 'degraded_single' : 'degraded_zero',
    unattended_proactive_enabled: state.enabled, quiet_hours: state.quiet_hours ?? null,
    authority_version: state.revision,
    settings: settingsOf(state),
    members: [{ ...human, display_name: humanName, avatar_char: avatarOf(humanName) }, ...members],
    messages: state.messages.filter(message => visibleMessage(state, message.id)).map(message => viewMessage(state, message)),
  }
}

export function submitMessage(state, input) {
  const semantics = hash(JSON.stringify(input))
  const existing = state.messages.find(message => message.request === input.id)
  if (existing) {
    if (!visibleMessage(state, existing.id)) throw notFound()
    if (existing.semantics !== semantics) throw new GroupError(409, 'request_conflict')
    return { message: viewMessage(state, existing), deduplicated: true }
  }
  if (!input.mentions.every(id => state.members.some(member => member.member_id === id))) {
    throw new GroupError(400, 'invalid_message')
  }
  if (input.quote && !visibleMessage(state, input.quote)) throw notFound()
  if (!state.members.some(member => memberAvailable(state, member))) throw new GroupError(409, 'no_live_member')
  if (state.messages.length >= maxMessages - 3) throw new GroupError(409, 'sample_history_limit')
  const time = now()
  const message = {
    id: randomUUID(), time, revision: state.revision, request: input.id, semantics, body: input.body,
    readers: audienceOf(state), mentions: input.mentions, quote: input.quote, followed: null, author: human, guards: [],
    deliveries: state.members.map(member => ({
      member_id: member.member_id, display_name: member.display_name, action_id: randomUUID(),
      attempt_id: null, reply_message_id: null,
      delivery_state: memberAvailable(state, member) ? 'queued' : 'not_sent',
      outcome_kind: memberAvailable(state, member) ? 'pending' : 'unreachable',
      reason: memberAvailable(state, member) ? '主机受理，待原生收件' : member.reason, observed_at: time,
      evidence: null, binding: null,
    })),
  }
  state.messages.push(message)
  return { message: viewMessage(state, message), deduplicated: false }
}

// 成员在群里安静时自己开的新话题：没有触发消息，原生尝试和证据记在 opening 上
export function makeOpening(state, member, prepared, result) {
  const message = {
    id: randomUUID(), time: now(), revision: state.revision, request: null, semantics: null,
    body: result.text.trim(), readers: audienceOf(state), mentions: [], quote: null, followed: null,
    input_sources: [], guards: [], deliveries: [],
    opening: { attempt_id: prepared.attemptId, binding: prepared.binding, evidence: result.evidence ?? null, observed_at: now() },
    author: { member_id: member.member_id, display_name: member.display_name, kind: 'native_agent',
      avatar_char: member.avatar_char, platform_label: member.platform_label,
      native_origin: { platform: member.platform, session_ref: result.session, binding_revision: prepared.binding.binding_revision } },
  }
  state.messages.push(message)
  return message.id
}

export function makeReply(state, message, member, delivery, result, preceding, inputSources) {
  const origin = { platform: member.platform, session_ref: result.session, binding_revision: delivery.binding.binding_revision }
  const reply = {
    id: randomUUID(), time: now(), revision: message.revision, request: null, semantics: null,
    body: result.text.trim(), readers: [...message.readers], mentions: [], quote: preceding?.id ?? message.id,
    followed: preceding?.id ?? null, input_sources: inputSources, guards: [], deliveries: [],
    author: { member_id: member.member_id, display_name: member.display_name, kind: 'native_agent',
      avatar_char: member.avatar_char, platform_label: member.platform_label, native_origin: origin },
  }
  state.messages.push(reply)
  return reply.id
}
