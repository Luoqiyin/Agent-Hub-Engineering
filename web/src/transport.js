/**
 * AH-02 前端传输层抽象（HubTransport）
 * 1. MockHubTransport: 明显标记的本地模拟样本引擎（S1–S5 与无权读者存在性保护）
 * 2. Ah01ReadOnlyTransport: 读取 AH-01 真实单成员工程实证 e1-e3.json (3a788193) 的只读适配器
 * 3. PublicGroupHttpTransport: 对齐 AH-01 CONTRACT.md v0.2 (ce183f13 / Blob cd621b7c) 的同源实时接驳层
 *    - 同源基址 /api/v1/public-group，全部 snake_case
 *    - 仅使用同源 Cookie（credentials: 'same-origin'），前端不存放任何 Bearer token
 *    - 完整支持 GET /、GET /messages、POST /messages（client_request_id 稳定复送、409 no_live_member 留草稿、409 request_conflict）、
 *      GET /messages/:id/evidence（404 统一视同不存在）、GET /changes?after=、GET /events（SSE + Last-Event-ID + removed_message_ids + snapshot.reset）、
 *      PATCH /controls
 */

import { AVAILABILITY, DATA_MODE, OUTCOME_KIND, STREAM_STATUS } from './types.js';
import { SCENARIOS } from './mock-scenarios.js';
import {
  firstAvatarChar,
  friendlySettingsError,
  normalizeSettings,
  validateAutonomyPatch,
  validateMemberName,
} from './settings.js';

let seqCounter = 600;
function nextId(prefix) {
  seqCounter += 1;
  return `${prefix}_${seqCounter}`;
}

/**
 * 遵守 CONTRACT v0.2：
 * - 无权对象不进入读者视图（与不存在一致，零占位符、零隐藏计数）；
 * - reply_to 与 natural_followup_of_message_id 仅在两端当前均可读时出现。
 */
export function filterMessagesForViewer(messages, viewerId) {
  const visible = viewerId
    ? messages.filter((msg) => {
        const allowed = msg.audience?.visible_member_ids;
        if (!Array.isArray(allowed)) return true;
        return allowed.includes(viewerId);
      })
    : [...messages];

  return pruneDanglingReferences(visible);
}

/**
 * 在应用 removed_message_ids 或权限重建后，剥离任何指向已移除消息的引用和自然承接关联。
 */
export function pruneDanglingReferences(messages) {
  const visibleIds = new Set(messages.map((m) => m.message_id));
  return messages.map((msg) => {
    let next = msg;
    if (msg.reply_to && !visibleIds.has(msg.reply_to.message_id)) {
      next = { ...next, reply_to: null };
    }
    if (
      next.natural_followup_of_message_id &&
      !visibleIds.has(next.natural_followup_of_message_id)
    ) {
      next = {
        ...next,
        natural_followup_of_message_id: null,
        natural_followup_author: null,
      };
    }
    return next;
  });
}

/**
 * 将 v0.2 服务端帧或消息规范化为前端渲染所需的一致结构（兼容 snake_case 与 author.native_origin）
 */
function platformAvatarKey(platform) {
  const value = String(platform || '')
  return value.includes('codex') ? 'codex' : value.includes('claude') ? 'claude' : 'dsh'
}

export function normalizeV02Message(raw, members = []) {
  const authorMember = members.find((m) => m.member_id === raw.author?.member_id);
  const nativeOrigin = raw.author?.native_origin || null;
  const platformLabel =
    raw.author?.platform_label ||
    nativeOrigin?.platform_label ||
    nativeOrigin?.platform ||
    authorMember?.native_binding?.platform_label ||
    (raw.author?.kind === 'human' ? '本机人类入口' : '原生平台');

  const displayName = raw.author?.display_name || authorMember?.display_name || raw.author?.member_id || '未知成员';
  const kind = raw.author?.kind || authorMember?.kind || 'native_agent';
  const avatarKey =
    raw.author?.avatar_key ||
    authorMember?.avatar_key ||
    (kind === 'human' ? 'human' : platformAvatarKey(nativeOrigin?.platform));
  const avatarChar = raw.author?.avatar_char || authorMember?.avatar_char || displayName.slice(0, 1);

  return {
    ...raw,
    author: {
      ...raw.author,
      member_id: raw.author?.member_id || 'unknown',
      display_name: displayName,
      kind,
      avatar_key: avatarKey,
      avatar_char: avatarChar,
      platform_label: platformLabel,
      native_origin: nativeOrigin,
    },
    audience: raw.audience || {
      scope: 'public_group',
      label: '唯一公共群',
      mentioned_member_ids: [],
      visible_member_ids: [],
    },
    receipt: {
      host_status: raw.receipt?.host_status || 'accepted',
      host_accepted_at: raw.receipt?.host_accepted_at || raw.created_at,
      authority_version: raw.receipt?.authority_version ?? raw.authority_version ?? 1,
      deliveries: Array.isArray(raw.receipt?.deliveries)
        ? raw.receipt.deliveries.map((d) => ({
            ...d,
            display_name:
              d.display_name ||
              members.find((m) => m.member_id === d.member_id)?.display_name ||
              d.member_id,
          }))
        : [],
      ah01_receipts: raw.receipt?.ah01_receipts || raw.receipts || null,
      ah01_attempts: raw.receipt?.ah01_attempts || raw.attempts || null,
    },
    guard_events: Array.isArray(raw.guard_events) ? raw.guard_events : [],
  };
}

export function normalizeV02Snapshot(raw) {
  const members = (raw.members || []).map((m) => {
    const kind = m.kind || (m.platform === 'local_host' || m.platform === 'local_cli' ? 'human' : 'native_agent');
    const platform = m.native_binding?.platform || m.platform || 'unknown';
    const platformLabel =
      m.native_binding?.platform_label ||
      m.platform_label ||
      (kind === 'human' ? '本机人类入口' : platform);
    return {
      ...m,
      kind,
      display_name: m.display_name || m.member_id,
      default_display_name:
        m.default_display_name ||
        (!raw.settings?.names?.members?.[m.member_id] ? m.display_name || m.member_id : undefined),
      role_label: m.role_label || (kind === 'human' ? '本机用户' : '原生成员'),
      avatar_key: m.avatar_key || (kind === 'human' ? 'human' : platformAvatarKey(platform)),
      avatar_char: m.avatar_char || (m.display_name || m.member_id || '?').slice(0, 1),
      native_binding: m.native_binding || {
        platform,
        platform_label: platformLabel,
        native_session_id: m.session_ref || '未披露',
        binding_revision: m.binding_revision ?? 1,
        evidence_level: m.evidence_level || 'UNKNOWN',
      },
      availability: m.availability || AVAILABILITY.UNKNOWN,
      availability_reason: m.availability_reason || '以服务端最新实测读数为准',
      last_observed_at: m.last_observed_at || null,
    };
  });

  const messages = pruneDanglingReferences(
    (raw.messages || []).map((msg) => normalizeV02Message(msg, members)),
  );

  return {
    group_id: raw.group_id || 'public_group_main',
    title: raw.title || '唯一公共群',
    host_id: raw.host_id || 'host_same_origin',
    data_mode: DATA_MODE.HTTP_LIVE,
    server_mode: raw.mode || raw.data_mode || 'unknown',
    read_only: false,
    service_unavailable: false,
    available_native_count:
      typeof raw.available_native_count === 'number'
        ? raw.available_native_count
        : members.filter((m) => m.kind === 'native_agent' && m.availability === AVAILABILITY.AVAILABLE).length,
    readiness_level: raw.readiness_level || null,
    unattended_proactive_enabled: Boolean(
      raw.controls?.unattended_proactive_enabled ?? raw.unattended_proactive_enabled ?? false,
    ),
    quiet_hours: raw.controls?.quiet_hours ?? raw.quiet_hours ?? null,
    settings: normalizeSettings(raw.settings, members),
    authority_version: raw.authority_version ?? 1,
    cursor: raw.cursor || null,
    stream_status: STREAM_STATUS.OFF,
    members,
    messages,
  };
}

/**
 * 将 v0.2 `group.changed` / `snapshot.reset` 增量帧纯函数式合并到本地快照
 */
export function applyV02ChangeFrame(currentSnap, frame) {
  if (!frame || frame.type === 'no_change') {
    return currentSnap;
  }

  if (frame.type === 'snapshot.reset') {
    if (frame.snapshot) {
      const rebuilt = normalizeV02Snapshot(frame.snapshot);
      rebuilt.stream_status = currentSnap?.stream_status || STREAM_STATUS.CONNECTED;
      return rebuilt;
    }
    return { ...currentSnap, needs_full_resync: true };
  }

  if (frame.type === 'group.changed') {
    const attrs = frame.group || frame;
    const baseMembers = Array.isArray(attrs.members)
      ? normalizeV02Snapshot({ ...currentSnap, members: attrs.members, messages: [] }).members
      : currentSnap.members;

    const removedList = Array.isArray(frame.remove_message_ids)
      ? frame.remove_message_ids
      : Array.isArray(frame.removed_message_ids)
        ? frame.removed_message_ids
        : [];
    const removedSet = new Set(removedList);

    const byId = new Map();
    for (const msg of currentSnap.messages || []) {
      if (!removedSet.has(msg.message_id)) {
        byId.set(msg.message_id, msg);
      }
    }

    const incoming = Array.isArray(frame.upsert_messages)
      ? frame.upsert_messages
      : Array.isArray(frame.changed_messages)
        ? frame.changed_messages
        : Array.isArray(frame.messages)
          ? frame.messages
          : [];
    for (const rawMsg of incoming) {
      if (removedSet.has(rawMsg.message_id)) continue;
      byId.set(rawMsg.message_id, normalizeV02Message(rawMsg, baseMembers));
    }

    const nextMessages = pruneDanglingReferences(Array.from(byId.values()));

    return {
      ...currentSnap,
      members: baseMembers,
      server_mode: attrs.mode || attrs.data_mode || currentSnap.server_mode,
      available_native_count:
        typeof attrs.available_native_count === 'number'
          ? attrs.available_native_count
          : baseMembers.filter((m) => m.kind === 'native_agent' && m.availability === AVAILABILITY.AVAILABLE)
              .length,
      readiness_level: attrs.readiness_level || currentSnap.readiness_level,
      unattended_proactive_enabled:
        attrs.controls?.unattended_proactive_enabled ??
        attrs.unattended_proactive_enabled ??
        currentSnap.unattended_proactive_enabled,
      quiet_hours: Object.hasOwn(attrs, 'quiet_hours')
        ? attrs.quiet_hours
        : attrs.controls && Object.hasOwn(attrs.controls, 'quiet_hours')
          ? attrs.controls.quiet_hours
          : currentSnap.quiet_hours ?? null,
      settings: Object.hasOwn(attrs, 'settings')
        ? normalizeSettings(attrs.settings, baseMembers)
        : Object.hasOwn(frame, 'settings')
          ? normalizeSettings(frame.settings, baseMembers)
          : currentSnap.settings || normalizeSettings(null, baseMembers),
      authority_version: attrs.authority_version ?? currentSnap.authority_version,
      cursor: frame.cursor || currentSnap.cursor,
      messages: nextMessages,
    };
  }

  return currentSnap;
}

/**
 * 对齐 AH-01 CONTRACT v0.2 (Blob cd621b7c) 的同源 HTTP + SSE 传输层
 * - 严格使用同源 Cookie（credentials: 'same-origin'），前端不存放任何本机 Bearer
 */
export class PublicGroupHttpTransport {
  constructor(baseUrl = '/api/v1/public-group') {
    this.baseUrl = baseUrl.replace(/\/$/, '');
    this.listeners = new Set();
    this.snapshot = null;
    this.eventSource = null;
    this.pollTimer = null;
    this.active = false;
  }

  subscribe(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  emit() {
    if (!this.snapshot) return;
    const copy = structuredClone(this.snapshot);
    for (const fn of this.listeners) fn(copy);
  }

  _setStreamStatus(status) {
    if (!this.snapshot) return;
    this.snapshot.stream_status = status;
    this.emit();
  }

  async connect() {
    this.disconnect();
    this.active = true;
    const snap = await this.fetchSnapshot();
    this.snapshot = snap;
    this._openEventStream();
    this.emit();
    return structuredClone(this.snapshot);
  }

  disconnect() {
    this.active = false;
    if (this.eventSource) {
      this.eventSource.close();
      this.eventSource = null;
    }
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  async fetchSnapshot() {
    const res = await fetch(this.baseUrl, {
      method: 'GET',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { Accept: 'application/json' },
    });
    if (res.status === 404) {
      const err = new Error('同源公共群服务未就位或当前会话无权访问（HTTP 404）');
      err.code = 'not_found';
      throw err;
    }
    if (!res.ok) {
      throw new Error(`拉取公共群快照失败（HTTP ${res.status}）`);
    }
    const raw = await res.json();
    return normalizeV02Snapshot(raw);
  }

  async fetchMessages() {
    const res = await fetch(`${this.baseUrl}/messages`, {
      method: 'GET',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { Accept: 'application/json' },
    });
    if (!res.ok) throw new Error(`拉取历史失败（HTTP ${res.status}）`);
    return res.json();
  }

  async sendMessage({ clientRequestId, body, mentionedIds = [], replyTo = null }) {
    const payload = {
      client_request_id: clientRequestId,
      body: (body || '').trim(),
      mentioned_member_ids: [...new Set(mentionedIds)],
      reply_to_message_id: replyTo?.message_id || null,
    };

    const res = await fetch(`${this.baseUrl}/messages`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(payload),
    });

    let data = null;
    try {
      data = await res.json();
    } catch {
      data = null;
    }

    if (res.status === 409) {
      const code = data?.error || data?.code || 'conflict';
      if (code === 'no_live_member') {
        return {
          ok: false,
          code: 'no_live_member',
          keepDraft: true,
          error: '当前 0 名原生 Agent 可用（409 no_live_member），本机草稿已原样保留，未发出。',
        };
      }
      if (code === 'request_conflict') {
        return {
          ok: false,
          code: 'request_conflict',
          keepDraft: true,
          error: '同一 client_request_id 已登记不同语义（409 request_conflict），请微调或作为新请求重发，原草稿未丢失。',
        };
      }
      return {
        ok: false,
        code,
        keepDraft: true,
        error: `提交被拒绝（HTTP 409 · ${code}），本机草稿已保留。`,
      };
    }

    if (res.status === 404) {
      return {
        ok: false,
        code: 'not_found',
        keepDraft: true,
        error: '当前对象不可用或无权操作（404 not_found），本机草稿已保留。',
      };
    }

    if (!res.ok || !data?.ok) {
      return {
        ok: false,
        code: 'http_error',
        keepDraft: true,
        error: data?.error || `发送失败（HTTP ${res.status}），本机草稿已保留且 client_request_id 可安全复送。`,
      };
    }

    this.pullChanges().catch(() => {});

    return {
      ok: true,
      message: data.message,
      deduplicated: Boolean(data.deduplicated),
    };
  }

  async fetchMessageEvidence(messageId) {
    const res = await fetch(`${this.baseUrl}/messages/${encodeURIComponent(messageId)}/evidence`, {
      method: 'GET',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { Accept: 'application/json' },
    });
    if (res.status === 404) return null; // CONTRACT v0.2：无权与未知 ID 统一 404
    if (!res.ok) throw new Error(`拉取证据失败（HTTP ${res.status}）`);
    const raw = await res.json();
    // 兼容 host.mjs { message: view } 包装与平铺返回
    return raw?.message ? raw.message : raw;
  }

  async pullChanges() {
    if (!this.snapshot) return;
    const before = this.snapshot.cursor;
    const after = before ? `?after=${encodeURIComponent(before)}` : '';
    const res = await fetch(`${this.baseUrl}/changes${after}`, {
      method: 'GET',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { Accept: 'application/json' },
    });
    if (!res.ok) return;
    const frame = await res.json();
    if (!this.active || this.snapshot?.cursor !== before) return;
    await this._handleFrame(frame, { fromPoll: true });
  }

  async setUnattendedProactive(enabled) {
    const res = await fetch(`${this.baseUrl}/controls`, {
      method: 'PATCH',
      credentials: 'same-origin',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({ unattended_proactive_enabled: Boolean(enabled) }),
    });
    if (!res.ok) throw new Error(`更新控制项失败（HTTP ${res.status}）`);
    const data = await res.json();
    const actual = Boolean(
      data?.unattended_proactive_enabled ?? data?.controls?.unattended_proactive_enabled ?? enabled,
    );
    if (this.snapshot) {
      this.snapshot.unattended_proactive_enabled = actual;
      if (data?.settings) {
        this.snapshot.settings = normalizeSettings(data.settings, this.snapshot.members);
      }
      this.emit();
    }
    return actual;
  }

  /** 休息时段：{ start, end }（HH:MM，可跨午夜）或 null 取消 */
  async setQuietHours(quiet) {
    const res = await fetch(`${this.baseUrl}/controls`, {
      method: 'PATCH',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ quiet_hours: quiet }),
    });
    let data = null;
    try {
      data = await res.json();
    } catch {
      data = null;
    }
    if (!res.ok) {
      const err = new Error(friendlySettingsError(data, res.status));
      err.code = data?.error || 'http_error';
      err.field = data?.field || 'quiet_hours';
      err.status = res.status;
      throw err;
    }
    const actual = data?.quiet_hours ?? null;
    if (this.snapshot) {
      this.snapshot.quiet_hours = actual;
      if (data?.settings) {
        this.snapshot.settings = normalizeSettings(data.settings, this.snapshot.members);
      }
      this.emit();
    }
    return actual;
  }

  /** 自主发言参数：传部分字段；字段值为 null 表示恢复默认 */
  async setAutonomy(partial) {
    const res = await fetch(`${this.baseUrl}/controls`, {
      method: 'PATCH',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ autonomy: partial }),
    });
    let data = null;
    try {
      data = await res.json();
    } catch {
      data = null;
    }
    if (!res.ok) {
      const err = new Error(friendlySettingsError(data, res.status));
      err.code = data?.error || 'invalid_autonomy';
      err.field = data?.field || null;
      err.status = res.status;
      throw err;
    }
    if (this.snapshot) {
      if (data?.settings) {
        this.snapshot.settings = normalizeSettings(data.settings, this.snapshot.members);
      }
      if (typeof data?.authority_version === 'number') {
        this.snapshot.authority_version = data.authority_version;
      }
      this.emit();
    }
    return this.snapshot?.settings || normalizeSettings(data?.settings);
  }

  /** 改名：{ human?: string|null, members?: { [member_id]: string|null } } */
  async setNames({ human, members } = {}) {
    const payload = {};
    if (human !== undefined) payload.human = human;
    if (members !== undefined) payload.members = members;
    const res = await fetch(`${this.baseUrl}/controls`, {
      method: 'PATCH',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ names: payload }),
    });
    let data = null;
    try {
      data = await res.json();
    } catch {
      data = null;
    }
    if (!res.ok) {
      const err = new Error(friendlySettingsError(data, res.status));
      err.code = data?.error || 'invalid_name';
      err.field = data?.field || data?.member_id || null;
      err.status = res.status;
      throw err;
    }
    if (this.snapshot) {
      if (Array.isArray(data?.members)) {
        this.snapshot.members = normalizeV02Snapshot({
          ...this.snapshot,
          members: data.members,
          settings: data.settings || this.snapshot.settings,
          messages: [],
        }).members;
      } else if (data?.settings) {
        const nextSettings = normalizeSettings(data.settings, this.snapshot.members);
        for (const m of this.snapshot.members) {
          if (m.kind === 'human' && nextSettings.names.human) {
            m.display_name = nextSettings.names.human;
            m.avatar_char = firstAvatarChar(m.display_name);
          } else if (m.kind === 'native_agent') {
            const override = nextSettings.names.members[m.member_id];
            if (override) {
              m.display_name = override;
              m.avatar_char = firstAvatarChar(override);
            } else if (m.default_display_name) {
              m.display_name = m.default_display_name;
              m.avatar_char = firstAvatarChar(m.default_display_name);
            }
          }
        }
      }
      if (data?.settings) {
        this.snapshot.settings = normalizeSettings(data.settings, this.snapshot.members);
      }
      if (typeof data?.authority_version === 'number') {
        this.snapshot.authority_version = data.authority_version;
      }
      this.emit();
      this.pullChanges().catch(() => {});
    }
    return this.snapshot?.settings || normalizeSettings(data?.settings);
  }

  async _handleFrame(frame, { fromPoll = false } = {}) {
    if (!this.snapshot || !frame) return;
    const before = this.snapshot.cursor;
    if (frame.cursor === before) return;
    if (Object.hasOwn(frame, 'from_cursor') && frame.from_cursor !== before) {
      if (!fromPoll) await this.pullChanges();
      return;
    }
    const next = applyV02ChangeFrame(this.snapshot, frame);
    if (next.needs_full_resync) {
      const fresh = await this.fetchSnapshot();
      if (!this.active || this.snapshot?.cursor !== before) return;
      fresh.stream_status = this.snapshot.stream_status;
      this.snapshot = fresh;
      this.emit();
      return;
    }
    this.snapshot = next;
    this.emit();
  }

  _openEventStream() {
    if (typeof EventSource === 'undefined') {
      this._startPollingFallback();
      return;
    }

    const afterQuery = this.snapshot?.cursor
      ? `?after=${encodeURIComponent(this.snapshot.cursor)}`
      : '';
    const es = new EventSource(`${this.baseUrl}/events${afterQuery}`, { withCredentials: true });
    this.eventSource = es;

    es.onopen = () => {
      if (!this.active) return;
      this._setStreamStatus(STREAM_STATUS.CONNECTED);
      if (this.pollTimer) {
        clearInterval(this.pollTimer);
        this.pollTimer = null;
      }
      // 重连后补拉一次游标变更，防止断流窗口漏帧
      this.pullChanges().catch(() => {});
    };

    es.onmessage = (evt) => {
      if (!this.active) return;
      try {
        const frame = JSON.parse(evt.data);
        this._handleFrame(frame).catch(() => {});
      } catch {
        // ignore malformed frame
      }
    };

    es.onerror = () => {
      if (!this.active) return;
      this._setStreamStatus(STREAM_STATUS.RECONNECTING);
      this._startPollingFallback();
    };
  }

  _startPollingFallback() {
    if (this.pollTimer || !this.active) return;
    this.pollTimer = setInterval(() => {
      if (!this.active) return;
      this.pullChanges().catch(() => {
        this._setStreamStatus(STREAM_STATUS.DISCONNECTED);
      });
    }, 3500);
  }
}

export { PublicGroupHttpTransport as HttpHubTransport };

export class MockHubTransport {
  constructor() {
    this.listeners = new Set();
    this.timers = [];
    this.scenarioId = SCENARIOS[0].id;
    this.viewerId = 'mem_jia';
    this.state = this._initScenarioState(SCENARIOS[0].build());
  }

  _initScenarioState(built) {
    for (const m of built.members || []) {
      if (!m.default_display_name) {
        m.default_display_name = m.display_name;
      }
    }
    built.settings = normalizeSettings(built.settings, built.members);
    return built;
  }

  subscribe(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  emit() {
    const snap = this.getSnapshot();
    for (const fn of this.listeners) fn(snap);
  }

  clearTimers() {
    for (const t of this.timers) clearTimeout(t);
    this.timers = [];
  }

  getSnapshot() {
    const clone = structuredClone(this.state);
    clone.data_mode = DATA_MODE.MOCK;
    clone.viewer_id = this.viewerId;
    clone.read_only = false;
    clone.messages = filterMessagesForViewer(clone.messages, this.viewerId);
    return clone;
  }

  setViewer(viewerId) {
    this.viewerId = viewerId || 'mem_jia';
    this.emit();
    return this.getSnapshot();
  }

  loadScenario(scenarioId) {
    this.clearTimers();
    const found = SCENARIOS.find((s) => s.id === scenarioId) || SCENARIOS[0];
    this.scenarioId = found.id;
    this.viewerId = 'mem_jia';
    this.state = this._initScenarioState(found.build());
    this.emit();
    return this.getSnapshot();
  }

  setMemberAvailability(memberId, availability) {
    const member = this.state.members.find((m) => m.member_id === memberId);
    if (!member || member.kind !== 'native_agent') return;
    member.availability = availability;
    member.last_observed_at = new Date().toISOString();
    member.availability_reason =
      availability === AVAILABILITY.AVAILABLE
        ? '模拟原生会话已连通（非实测）'
        : availability === AVAILABILITY.UNREACHABLE
          ? '模拟原生通道不可达（手动演练）'
          : '模拟状态未知（待重连核对）';
    this.state.authority_version += 1;
    this.emit();
  }

  setUnattendedProactive(enabled) {
    this.state.unattended_proactive_enabled = Boolean(enabled);
    this.state.authority_version += 1;
    this.emit();
  }

  setQuietHours(quiet) {
    this.state.quiet_hours = quiet ? { start: quiet.start, end: quiet.end } : null;
    this.state.authority_version += 1;
    this.emit();
  }

  setAutonomy(partial) {
    const current = this.state.settings || normalizeSettings(null, this.state.members);
    const check = validateAutonomyPatch(partial, current.autonomy, current.autonomy_defaults);
    if (!check.ok) {
      const err = new Error(check.error);
      err.code = check.code;
      err.field = check.field;
      throw err;
    }
    const changed = Object.keys(check.next).some((k) => check.next[k] !== current.autonomy[k]);
    this.state.settings = {
      ...current,
      autonomy: check.next,
    };
    if (changed) {
      this.state.authority_version += 1;
      this.emit();
    }
    return structuredClone(this.state.settings);
  }

  setNames({ human, members } = {}) {
    const current = this.state.settings || normalizeSettings(null, this.state.members);
    const workingMembers = structuredClone(this.state.members);
    const nextNames = {
      human: current.names.human,
      members: { ...current.names.members },
    };
    let changed = false;

    if (human !== undefined) {
      const humanMember = workingMembers.find((m) => m.kind === 'human');
      const defaultHuman = humanMember?.default_display_name || '我';
      const check = validateMemberName(human, {
        targetId: humanMember?.member_id || 'mem_jia',
        members: workingMembers,
        defaultName: defaultHuman,
      });
      if (!check.ok) {
        const err = new Error(check.error);
        err.code = check.code;
        err.field = 'human';
        throw err;
      }
      if (humanMember && humanMember.display_name !== check.effectiveName) {
        humanMember.display_name = check.effectiveName;
        humanMember.avatar_char = firstAvatarChar(check.effectiveName);
        changed = true;
      }
      if (nextNames.human !== check.effectiveName) {
        nextNames.human = check.effectiveName;
        changed = true;
      }
    }

    if (members && typeof members === 'object') {
      for (const [memberId, rawName] of Object.entries(members)) {
        const target = workingMembers.find((m) => m.member_id === memberId && m.kind === 'native_agent');
        if (!target) {
          const err = new Error('找不到要改名的成员');
          err.code = 'invalid_name';
          err.field = memberId;
          throw err;
        }
        const defaultName = target.default_display_name || target.display_name;
        const check = validateMemberName(rawName, {
          targetId: memberId,
          members: workingMembers,
          defaultName,
        });
        if (!check.ok) {
          const err = new Error(check.error);
          err.code = check.code;
          err.field = memberId;
          throw err;
        }
        if (target.display_name !== check.effectiveName) {
          target.display_name = check.effectiveName;
          target.avatar_char = firstAvatarChar(check.effectiveName);
          changed = true;
        }
        if (check.value === null || check.effectiveName === defaultName) {
          if (Object.hasOwn(nextNames.members, memberId)) {
            delete nextNames.members[memberId];
            changed = true;
          }
        } else if (nextNames.members[memberId] !== check.value) {
          nextNames.members[memberId] = check.value;
          changed = true;
        }
      }
    }

    if (changed) {
      this.state.members = workingMembers;
      this.state.settings = {
        ...current,
        names: nextNames,
      };
      this.state.authority_version += 1;
      this.emit();
    }
    return structuredClone(this.state.settings);
  }

  /** 演示断网与恢复：只改推送状态，用于体验离线排队，不代表真实连接 */
  setStreamStatus(status) {
    this.state.stream_status = status;
    this.emit();
  }

  sendMessage({ body, mentionedIds = [], replyTo = null, clientRequestId = null }) {
    if (this.state.stream_status === STREAM_STATUS.DISCONNECTED) {
      throw new TypeError('模拟断网：请求没有发出');
    }
    const trimmed = (body || '').trim();
    if (!trimmed) {
      return { ok: false, keepDraft: true, error: '消息内容为空' };
    }
    if (this.viewerId !== 'mem_jia') {
      return { ok: false, keepDraft: true, error: '当前处于无权读者视角（只读对照），不可代表本机操作者发送' };
    }

    const nativeAgents = this.state.members.filter((m) => m.kind === 'native_agent');
    const availableAgents = nativeAgents.filter((m) => m.availability === AVAILABILITY.AVAILABLE);
    if (availableAgents.length === 0) {
      return {
        ok: false,
        code: 'no_live_member',
        keepDraft: true,
        error: '当前 0 名原生 Agent 可用（no_live_member），实时互动暂不可用；本机草稿已原样保留，未发出。',
      };
    }

    const reqId = clientRequestId || nextId('req');
    const existing = this.state.messages.find((m) => m.client_request_id === reqId);
    if (existing) {
      if (existing.body !== trimmed) {
        return {
          ok: false,
          code: 'request_conflict',
          keepDraft: true,
          error: '同一 client_request_id 已登记不同内容（409 request_conflict），本机草稿已保留。',
        };
      }
      return { ok: true, message: existing, deduplicated: true };
    }

    const now = new Date().toISOString();
    const messageId = nextId('msg');
    const mentionedNames = mentionedIds
      .map((id) => this.state.members.find((m) => m.member_id === id)?.display_name)
      .filter(Boolean);

    const audienceLabel =
      mentionedNames.length > 0
        ? `唯一公共群 · 提及 ${mentionedNames.map((n) => `@${n}`).join(' ')}（群内有权成员可见）`
        : availableAgents.length === 1
          ? `唯一公共群（当前仅 ${availableAgents[0].display_name} 可达）`
          : '唯一公共群（全体有权成员）';

    const deliveries = nativeAgents.map((agent) => {
      const attId = `att_${messageId.replace('msg_', '')}_${agent.member_id === 'mem_shenbai' ? 'sb' : 'bz'}`;
      if (agent.availability !== AVAILABILITY.AVAILABLE) {
        return {
          member_id: agent.member_id,
          display_name: agent.display_name,
          attempt_id: attId,
          delivery_state: 'not_sent',
          outcome_kind: OUTCOME_KIND.UNREACHABLE,
          reply_message_id: null,
          reason: `提交时 ${agent.display_name} 通道不可达，未送达其原生会话，未由他人代发`,
          observed_at: now,
        };
      }
      return {
        member_id: agent.member_id,
        display_name: agent.display_name,
        attempt_id: attId,
        delivery_state: 'delivered',
        outcome_kind: OUTCOME_KIND.PENDING,
        reply_message_id: null,
        reason: '中枢已登记并投递至模拟原生会话，等待结果回执',
        observed_at: now,
      };
    });

    const humanMember = this.state.members.find((m) => m.kind === 'human');
    const humanDisplayName = humanMember?.display_name || '我';
    const humanAvatarChar = humanMember?.avatar_char || firstAvatarChar(humanDisplayName);

    const msg = {
      message_id: messageId,
      client_request_id: reqId,
      created_at: now,
      author: {
        member_id: humanMember?.member_id || 'mem_jia',
        display_name: humanDisplayName,
        kind: 'human',
        avatar_key: 'human',
        avatar_char: humanAvatarChar,
        platform_label: '本机人类入口',
      },
      audience: {
        scope: 'public_group',
        label: audienceLabel,
        mentioned_member_ids: [...mentionedIds],
        visible_member_ids: [...this.state.members.map((m) => m.member_id), 'viewer_guest'],
      },
      reply_to: replyTo ? { ...replyTo } : null,
      natural_followup_of_message_id: null,
      natural_followup_author: null,
      body: trimmed,
      visibility_state: 'visible',
      receipt: {
        host_status: 'accepted',
        host_accepted_at: now,
        authority_version: this.state.authority_version,
        deliveries,
      },
      guard_events: [],
    };

    this.state.messages.push(msg);
    this.emit();
    this._scheduleSimulatedResponses(msg, availableAgents, mentionedIds);
    return { ok: true, message: msg, deduplicated: false };
  }

  _scheduleSimulatedResponses(humanMsg, availableAgents, mentionedIds) {
    const wantsUnknownDemo = /超时|未知|卡住|断连/.test(humanMsg.body);
    const hasMention = mentionedIds.length > 0;
    const shenbaiAvail = availableAgents.find((m) => m.member_id === 'mem_shenbai');
    const bizaiAvail = availableAgents.find((m) => m.member_id === 'mem_bizai');

    const primaryAgent =
      hasMention && mentionedIds.includes('mem_shenbai') && shenbaiAvail
        ? shenbaiAvail
        : hasMention && mentionedIds.includes('mem_bizai') && bizaiAvail
          ? bizaiAvail
          : bizaiAvail || shenbaiAvail;

    const secondaryAgent = availableAgents.find((a) => a.member_id !== primaryAgent?.member_id);

    if (primaryAgent) {
      const t1 = setTimeout(() => {
        const targetMsg = this.state.messages.find((m) => m.message_id === humanMsg.message_id);
        if (!targetMsg) return;
        const delivery = targetMsg.receipt.deliveries.find((d) => d.member_id === primaryAgent.member_id);

        if (wantsUnknownDemo) {
          if (delivery) {
            delivery.outcome_kind = OUTCOME_KIND.UNKNOWN_OUTCOME;
            delivery.reason = `模拟通道回执超时；保留原尝试 ${delivery.attempt_id} 待重连核对，未自动重发`;
            delivery.observed_at = new Date().toISOString();
          }
          this.emit();
          return;
        }

        const replyId = nextId('msg');
        const replyBody = this._composeReply(primaryAgent, humanMsg, null);
        const replyMsg = {
          message_id: replyId,
          client_request_id: null,
          created_at: new Date().toISOString(),
          author: {
            member_id: primaryAgent.member_id,
            display_name: primaryAgent.display_name,
            kind: 'native_agent',
            avatar_key: primaryAgent.avatar_key,
            avatar_char: primaryAgent.avatar_char,
            platform_label: primaryAgent.native_binding.platform_label,
            native_origin: {
              platform: primaryAgent.native_binding.platform,
              session_ref: primaryAgent.native_binding.native_session_id,
              binding_revision: 1,
            },
          },
          audience: {
            scope: 'public_group',
            label: '唯一公共群（全体有权成员）',
            mentioned_member_ids: [],
            visible_member_ids: [...this.state.members.map((m) => m.member_id), 'viewer_guest'],
          },
          reply_to: {
            message_id: humanMsg.message_id,
            author_name: humanMsg.author?.display_name || '我',
            excerpt: humanMsg.body.slice(0, 48),
          },
          natural_followup_of_message_id: null,
          natural_followup_author: null,
          body: replyBody,
          visibility_state: 'visible',
          receipt: {
            host_status: 'accepted',
            host_accepted_at: new Date().toISOString(),
            authority_version: this.state.authority_version,
            deliveries: [],
          },
          guard_events: [],
        };

        if (delivery) {
          delivery.delivery_state = 'replied';
          delivery.outcome_kind = OUTCOME_KIND.REPLIED;
          delivery.reply_message_id = replyId;
          delivery.reason = `${primaryAgent.native_binding.platform_label}已生成回复（模拟）`;
          delivery.observed_at = replyMsg.created_at;
        }
        this.state.messages.push(replyMsg);
        this.emit();

        if (secondaryAgent) {
          const t2 = setTimeout(() => {
            const secDelivery = targetMsg.receipt.deliveries.find((d) => d.member_id === secondaryAgent.member_id);
            const mentionedOnlyPrimary = hasMention && !mentionedIds.includes(secondaryAgent.member_id);

            if (mentionedOnlyPrimary || this.scenarioId === 's2_silence_vs_unknown') {
              if (secDelivery) {
                secDelivery.outcome_kind = OUTCOME_KIND.LEGITIMATE_SILENCE;
                secDelivery.reason = mentionedOnlyPrimary
                  ? `本轮已点名 ${primaryAgent.display_name} 且已回复，${secondaryAgent.display_name}确认已阅后合法保持安静`
                  : `${primaryAgent.display_name}已给出完整回应，${secondaryAgent.display_name}避免重复发言，合法保持安静`;
                secDelivery.observed_at = new Date().toISOString();
              }
              this.emit();
              return;
            }

            const followId = nextId('msg');
            const followMsg = {
              message_id: followId,
              client_request_id: null,
              created_at: new Date().toISOString(),
              author: {
                member_id: secondaryAgent.member_id,
                display_name: secondaryAgent.display_name,
                kind: 'native_agent',
                avatar_key: secondaryAgent.avatar_key,
                avatar_char: secondaryAgent.avatar_char,
                platform_label: secondaryAgent.native_binding.platform_label,
                native_origin: {
                  platform: secondaryAgent.native_binding.platform,
                  session_ref: secondaryAgent.native_binding.native_session_id,
                  binding_revision: 1,
                },
              },
              audience: {
                scope: 'public_group',
                label: '唯一公共群（全体有权成员）',
                mentioned_member_ids: [],
                visible_member_ids: [...this.state.members.map((m) => m.member_id), 'viewer_guest'],
              },
              reply_to: {
                message_id: replyId,
                author_name: primaryAgent.display_name,
                excerpt: replyBody.slice(0, 48),
              },
              natural_followup_of_message_id: replyId,
              natural_followup_author: primaryAgent.display_name,
              body: this._composeReply(secondaryAgent, humanMsg, primaryAgent),
              visibility_state: 'visible',
              receipt: {
                host_status: 'accepted',
                host_accepted_at: new Date().toISOString(),
                authority_version: this.state.authority_version,
                deliveries: [],
              },
              guard_events: [],
            };

            if (secDelivery) {
              secDelivery.delivery_state = 'replied';
              secDelivery.outcome_kind = OUTCOME_KIND.REPLIED;
              secDelivery.reply_message_id = followId;
              secDelivery.reason = `${secondaryAgent.native_binding.platform_label}自然承接 ${primaryAgent.display_name} 的回复（模拟）`;
              secDelivery.observed_at = followMsg.created_at;
            }
            this.state.messages.push(followMsg);
            this.emit();
          }, 720);
          this.timers.push(t2);
        }
      }, 480);
      this.timers.push(t1);
    }
  }

  _composeReply(agent, humanMsg, prevAgent) {
    const snippet = humanMsg.body.length > 26 ? `${humanMsg.body.slice(0, 26)}…` : humanMsg.body;
    if (prevAgent) {
      if (agent.member_id === 'mem_shenbai') {
        return `接一下${prevAgent.display_name}的话（模拟样本）：围绕「${snippet}」，我这边会顺手把相关边界用例和断点记录补齐，保持同一公共群上下文可查。`;
      }
      return `补一句${prevAgent.display_name}的看法（模拟样本）：关于「${snippet}」，工程侧我会按最小接口和原尝试留证先跑通验证，避免过度设计。`;
    }
    if (agent.member_id === 'mem_shenbai') {
      return `收到（模拟样本 · DSH 原生）：关于「${snippet}」，我先按当前有权历史核对要点，有需要补测试反例的随时说。`;
    }
    return `收到（模拟样本 · Codex 原生）：关于「${snippet}」，我已按本机公共群上下文接住，具体实现和验证边界可以继续展开聊。`;
  }
}

export function mapAh01EvidenceToSnapshot(envelope) {
  const ev = envelope.evidence;
  const pos = ev.positive;
  const neg = ev.negative;
  const posAccept = pos.attempts.find((a) => a.phase === 'accept');
  const posProduce = pos.attempts.find((a) => a.phase === 'produce');
  const negProduce = neg.attempts.find((a) => a.phase === 'produce');

  const dshModel = `${posAccept?.runtime?.provider || '未记录服务商'} / ${posAccept?.runtime?.model || 'deepseek-v4.1-flash'}`;
  const lastObserved = neg.receipts[neg.receipts.length - 1]?.timeUtc || pos.receipts[pos.receipts.length - 1]?.timeUtc;

  const members = [
    {
      member_id: 'ah01-test-operator',
      display_name: '本机测试操作者',
      kind: 'human',
      role_label: '受信任本机调用方（ah01-test-operator）',
      avatar_key: 'human',
      avatar_char: '操',
      native_binding: {
        platform: 'local_cli',
        platform_label: 'AH-01 本机 CLI',
        native_session_id: `node-${ev.node}`,
        binding_revision: 1,
        evidence_level: 'ROUNDTRIP_VERIFIED',
      },
      availability: AVAILABILITY.AVAILABLE,
      availability_reason: `本机隔离工程样本 ${ev.sample} 已落盘复核`,
      last_observed_at: lastObserved,
    },
    {
      member_id: 'ah01-isolated-dsh',
      display_name: '深白（隔离 DSH 实测）',
      kind: 'native_agent',
      role_label: `单原生实证成员 · ${dshModel}`,
      avatar_key: 'dsh',
      avatar_char: '白',
      native_binding: {
        platform: 'dsh',
        platform_label: 'DSH 原生（headless）',
        native_session_id: `sha256:${(posAccept?.sessionSha256 || '').slice(0, 12)}…`,
        binding_revision: 1,
        evidence_level: 'ROUNDTRIP_VERIFIED',
      },
      availability: AVAILABILITY.AVAILABLE,
      availability_reason: 'E1–E3 单原生往返与会话接续已实证（原生消息/会话接续 ROUNDTRIP_VERIFIED；唤醒/停止/权限/用量 PARTIAL）',
      last_observed_at: lastObserved,
    },
    {
      member_id: 'codex-cli-candidate',
      display_name: 'Codex CLI（第二原生待验）',
      kind: 'native_agent',
      role_label: '本机探测候选 · Codex CLI 0.174.0-alpha.17',
      avatar_key: 'codex',
      avatar_char: '闭',
      native_binding: {
        platform: 'codex',
        platform_label: 'Codex 原生（未实测）',
        native_session_id: '未建立真实会话',
        binding_revision: 0,
        evidence_level: 'DETECTED',
      },
      availability: AVAILABILITY.UNKNOWN,
      availability_reason: '仅完成本机 CLI 版本探测（DETECTED），本轮未执行真实往返，不可标为在线',
      last_observed_at: lastObserved,
    },
  ];

  const messages = [
    {
      message_id: `ah01_pos_${pos.actionId.slice(0, 8)}`,
      action_id: pos.actionId,
      client_request_id: `ah01:positive:${ev.sample}`,
      created_at: pos.receipts[0]?.timeUtc,
      author: {
        member_id: 'ah01-test-operator',
        display_name: '本机测试操作者',
        kind: 'human',
        avatar_key: 'human',
        avatar_char: '操',
        platform_label: 'AH-01 本机 CLI',
      },
      audience: {
        scope: 'isolated_single_native',
        label: '隔离单成员样本（ah01-test-operator + ah01-isolated-dsh）',
        mentioned_member_ids: ['ah01-isolated-dsh'],
        visible_member_ids: ['ah01-test-operator', 'ah01-isolated-dsh'],
      },
      reply_to: null,
      natural_followup_of_message_id: null,
      natural_followup_author: null,
      body: `【E1/E2 真实正例 · actionId ${pos.actionId}】向隔离 DSH 原生成员发起可逆合成盘点任务。中枢登记后经历 2 次原生尝试（接责 nativeSeq=${posAccept?.nativeSeq}、制作 nativeSeq=${posProduce?.nativeSeq}），制作阶段真实断开 worker IPC 保留未知，重开按原尝试收回唯一产物并完成技术检查（${ev.check?.method}：${ev.check?.passed ? '通过' : '未通过'}）。`,
      visibility_state: 'visible',
      receipt: {
        host_status: 'accepted',
        host_accepted_at: pos.receipts[0]?.timeUtc,
        authority_version: 1,
        ah01_receipts: pos.receipts,
        ah01_attempts: pos.attempts,
        artifact_sha256: ev.artifactSha256,
        deliveries: [
          {
            member_id: 'ah01-isolated-dsh',
            display_name: '深白（隔离 DSH 实测）',
            attempt_id: posProduce?.attemptId,
            delivery_state: 'effect_committed',
            outcome_kind: OUTCOME_KIND.EFFECT_COMMITTED,
            reply_message_id: null,
            reason: `接责与产出均退出 0；中途 IPC 断连后由同一尝试收回，SQLite 唯一写入已提交（artifactSha256: ${ev.artifactSha256.slice(0, 12)}…）`,
            observed_at: pos.receipts[pos.receipts.length - 1]?.timeUtc,
          },
        ],
      },
      guard_events: [],
    },
    {
      message_id: `ah01_neg_${neg.actionId.slice(0, 8)}`,
      action_id: neg.actionId,
      client_request_id: `ah01:negative:${ev.sample}`,
      created_at: neg.receipts[0]?.timeUtc,
      author: {
        member_id: 'ah01-test-operator',
        display_name: '本机测试操作者',
        kind: 'human',
        avatar_key: 'human',
        avatar_char: '操',
        platform_label: 'AH-01 本机 CLI',
      },
      audience: {
        scope: 'isolated_single_native',
        label: '隔离单成员反例（撤权 grantRevision=2）',
        mentioned_member_ids: ['ah01-isolated-dsh'],
        visible_member_ids: ['ah01-test-operator', 'ah01-isolated-dsh'],
      },
      reply_to: null,
      natural_followup_of_message_id: null,
      natural_followup_author: null,
      body: `【E3 真实反例 · actionId ${neg.actionId}】同类合成任务已进入原生制作回合（attemptId ${negProduce?.attemptId}）后，中枢撤销写权限（scope_changed，grantRevision=${ev.blockedGrantRevision}）。原生回合晚到输出仍按原尝试留存，但受控写入点（${ev.blockedAt}）实际拒绝落盘，产物为零，且先前合法产物仍可读。`,
      visibility_state: 'visible',
      receipt: {
        host_status: 'accepted',
        host_accepted_at: neg.receipts[0]?.timeUtc,
        authority_version: ev.blockedGrantRevision,
        ah01_receipts: neg.receipts,
        ah01_attempts: neg.attempts,
        deliveries: [
          {
            member_id: 'ah01-isolated-dsh',
            display_name: '深白（隔离 DSH 实测）',
            attempt_id: negProduce?.attemptId,
            delivery_state: 'effect_blocked',
            outcome_kind: OUTCOME_KIND.EFFECT_BLOCKED,
            reply_message_id: null,
            reason: `撤权后晚到 native_output 已保留记录，受控写入点 ${ev.blockedAt} 拒绝落盘（grantRevision=${ev.blockedGrantRevision}）`,
            observed_at: neg.receipts[neg.receipts.length - 1]?.timeUtc,
          },
        ],
      },
      guard_events: [
        {
          guard_id: `ah01_blk_${neg.actionId.slice(0, 8)}`,
          kind: 'effect_blocked',
          summary: `实证拦截（E3）：已撤权任务在 ${ev.blockedAt}（grantRevision=${ev.blockedGrantRevision}）被 SQLite 写入点真实拒绝，原尝试晚到输出保留可核。`,
          observed_at: neg.receipts[neg.receipts.length - 1]?.timeUtc,
        },
      ],
    },
  ];

  return {
    group_id: 'ah01_e1_e3_readonly',
    title: 'AH-01 单成员实证映射（只读）',
    host_id: 'host_local_windows_ah01',
    data_mode: DATA_MODE.AH01_REAL_READONLY,
    read_only: true,
    viewer_id: 'ah01-test-operator',
    source_commit: envelope.sourceCommit,
    contract_blob: envelope.contractBlob,
    unattended_proactive_enabled: false,
    authority_version: ev.blockedGrantRevision || 2,
    members,
    messages,
    pending_verification: [
      '第二原生 Agent（Codex CLI 0.174.0-alpha.17）真实往返尚未执行，当前为 1/2 单成员实证、双成员 F1 待验',
      '普通公共群的“有据沉默（legitimate_silence）”在 e1-e3.json 中未取证，本模式绝不伪造该信号',
      '公共群同源 HTTP/SSE 服务（CONTRACT v0.2）就位后，点击顶栏「v0.2 同源接驳」即可通过 Cookie 实时接入',
      '真实原生回合取消/停止、跨主机/跨账户及非原作者独立验收仍待后续取证',
    ],
  };
}

export class Ah01ReadOnlyTransport {
  constructor(endpoint = '/api/ah01/e1-e3') {
    this.endpoint = endpoint;
  }

  async loadSnapshot() {
    const res = await fetch(this.endpoint, { cache: 'no-store' });
    const data = await res.json();
    if (!res.ok || !data.ok) {
      throw new Error(data.error || `HTTP ${res.status}`);
    }
    return mapAh01EvidenceToSnapshot(data);
  }
}
