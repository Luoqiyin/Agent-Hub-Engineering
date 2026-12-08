/**
 * 本机草稿持久化（localStorage）
 * 遵守 N03 T09 / N17 §3.2 / N20 V04 / AH-01 CONTRACT v0.2：
 * - 仅保存于本机，只在显式点击发送时提交；
 * - 为同一次发送稳定保留 client_request_id（重送复用同一 ID，改动内容后自动重置，避免 409 request_conflict）；
 * - 收到 409 no_live_member 时完整保留草稿与目标，绝不自动派发旧草稿。
 */

const STORAGE_KEY_PREFIX = 'agent_hub_ah02_local_draft_v1::';

export function generateClientRequestId() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `ah02-${crypto.randomUUID()}`;
  }
  return `ah02-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
}

export class LocalDraftStore {
  constructor(groupId = 'public_group_main') {
    this.key = `${STORAGE_KEY_PREFIX}${groupId}`;
  }

  load() {
    try {
      const raw = window.localStorage.getItem(this.key);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object') return null;
      const rawReply = parsed.replyTo;
      const replyId =
        typeof rawReply === 'string'
          ? rawReply
          : rawReply && typeof rawReply.message_id === 'string' && rawReply.message_id
            ? rawReply.message_id
            : null;
      return {
        text: typeof parsed.text === 'string' ? parsed.text : '',
        mentionedIds: Array.isArray(parsed.mentionedIds) ? parsed.mentionedIds : [],
        // 仅从本机恢复无正文的引用标识；作者与摘要须在有权快照核验后再投影，避免缓存受限正文
        replyTo: replyId ? { message_id: replyId } : null,
        pendingClientRequestId:
          typeof parsed.pendingClientRequestId === 'string' && parsed.pendingClientRequestId
            ? parsed.pendingClientRequestId
            : null,
        updatedAt: parsed.updatedAt || null,
        explicitSaved: Boolean(parsed.explicitSaved),
      };
    } catch {
      return null;
    }
  }

  save({
    text,
    mentionedIds = [],
    replyTo = null,
    pendingClientRequestId = null,
    explicitSaved = false,
  }) {
    const trimmed = (text || '').trim();
    if (!trimmed && !replyTo && mentionedIds.length === 0) {
      this.clear();
      return null;
    }
    const replyId =
      typeof replyTo === 'string'
        ? replyTo
        : replyTo && typeof replyTo.message_id === 'string' && replyTo.message_id
          ? replyTo.message_id
          : null;
    const payload = {
      text: text || '',
      mentionedIds: [...new Set(mentionedIds)],
      // 本机存储不缓存被引用消息的 author/excerpt，仅存无正文引用标识
      replyTo: replyId ? { message_id: replyId } : null,
      pendingClientRequestId: pendingClientRequestId || null,
      updatedAt: new Date().toISOString(),
      explicitSaved: Boolean(explicitSaved),
    };
    try {
      window.localStorage.setItem(this.key, JSON.stringify(payload));
    } catch {
      // 存储受限时静默保留内存态，不中断输入
    }
    return payload;
  }

  clear() {
    try {
      window.localStorage.removeItem(this.key);
    } catch {
      // ignore
    }
  }
}
