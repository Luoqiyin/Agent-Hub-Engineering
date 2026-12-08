/**
 * 本机发送队列（离线排队）
 *
 * 草稿与排队是两回事（N02 §草稿提交分界、X28、N03 恢复先核对）：
 * - 草稿：输入框里尚未点发送的内容，只存本机，绝不自动发出；
 * - 排队：用户已经点了发送，但当时连不上服务。每条排队消息在入队时就领到自己的
 *   client_request_id，恢复连接后先用最新快照核对哪些已被受理，其余按入队顺序用原 ID 发出。
 *   服务端对同 ID 同内容只登记一次，所以断线时「不知道发没发出」的那条重发也不会重复。
 *
 * 队列可以有多条；某条被服务端拒绝时停在那一条，后面的保持排队，免得顺序错乱。
 */

const STORAGE_KEY_PREFIX = 'agent_hub_ah02_outbox_v1::';

export const OUTBOX_STATE = {
  QUEUED: 'queued',
  SENDING: 'sending',
  FAILED: 'failed',
};

export class Outbox {
  constructor(storage, groupId = 'public_group_main') {
    this.storage = storage;
    this.key = `${STORAGE_KEY_PREFIX}${groupId}`;
    this.items = this._load();
  }

  _load() {
    try {
      const parsed = JSON.parse(this.storage?.getItem(this.key) || '[]');
      if (!Array.isArray(parsed)) return [];
      return parsed
        .filter((item) => item && typeof item.id === 'string' && typeof item.body === 'string' && item.body.trim())
        .map((item) => ({
          id: item.id,
          body: item.body,
          mentionedIds: Array.isArray(item.mentionedIds) ? item.mentionedIds : [],
          replyToId: typeof item.replyToId === 'string' ? item.replyToId : null,
          queuedAt: item.queuedAt || null,
          // 上次停在「发送中」说明页面在等结果时关掉了，结果未知，按排队处理，用原 ID 重发由服务端去重
          state: item.state === OUTBOX_STATE.FAILED ? OUTBOX_STATE.FAILED : OUTBOX_STATE.QUEUED,
          error: item.state === OUTBOX_STATE.FAILED ? item.error || null : null,
        }));
    } catch {
      return [];
    }
  }

  _save() {
    try {
      if (this.items.length) this.storage?.setItem(this.key, JSON.stringify(this.items));
      else this.storage?.removeItem(this.key);
    } catch {
      // 存储受限时保留内存态
    }
  }

  list() {
    return this.items.map((item) => ({ ...item, mentionedIds: [...item.mentionedIds] }));
  }

  get size() {
    return this.items.length;
  }

  add({ id, body, mentionedIds = [], replyToId = null, queuedAt = new Date().toISOString() }) {
    if (!id || !String(body || '').trim()) throw new Error('排队消息需要请求号和正文');
    if (this.items.some((item) => item.id === id)) return this.list();
    this.items.push({
      id,
      body: String(body),
      mentionedIds: [...new Set(mentionedIds)],
      replyToId: replyToId || null,
      queuedAt,
      state: OUTBOX_STATE.QUEUED,
      error: null,
    });
    this._save();
    return this.list();
  }

  update(id, patch) {
    const item = this.items.find((entry) => entry.id === id);
    if (!item) return;
    Object.assign(item, patch);
    this._save();
  }

  remove(id) {
    const before = this.items.length;
    this.items = this.items.filter((item) => item.id !== id);
    if (this.items.length !== before) this._save();
  }

  /** 失败的那条改回排队，下次恢复时再发 */
  retry(id) {
    this.update(id, { state: OUTBOX_STATE.QUEUED, error: null });
  }
}

/**
 * 按顺序发出排队消息。
 * @param {Outbox} outbox
 * @param {object} options
 * @param {(item) => Promise<{ok: boolean, code?: string, error?: string}>} options.send
 *   抛出异常表示网络不通（结果未知）。
 * @param {Iterable<string>} [options.acceptedIds] 最新快照里已受理消息的 client_request_id
 * @param {(item, index, total) => void} [options.onProgress]
 * @returns {Promise<{sent: number, confirmed: number, failed: number, stopped: null | 'offline' | 'no_live_member'}>}
 *   failed 是结束时仍留在队里、等用户处理的未发出条数。
 */
export async function flushOutbox(outbox, { send, acceptedIds = [], onProgress = () => {} }) {
  const accepted = new Set(acceptedIds);
  let confirmed = 0;
  // 恢复先核对：快照里已经有的，说明断线前其实已受理，直接出队不再发
  for (const item of outbox.list()) {
    if (accepted.has(item.id)) {
      outbox.remove(item.id);
      confirmed += 1;
    }
  }

  let sent = 0;
  const failedCount = () => outbox.list().filter((item) => item.state === OUTBOX_STATE.FAILED).length;
  const pending = outbox.list().filter((item) => item.state !== OUTBOX_STATE.FAILED);
  const total = pending.length;
  for (const item of pending) {
    // 被拒绝的那条留在原处等用户处理；其余合格的消息照常按顺序发出，不被它挡住（N17-V20）
    outbox.update(item.id, { state: OUTBOX_STATE.SENDING, error: null });
    onProgress(item, sent, total);
    let result;
    try {
      result = await send(item);
    } catch {
      outbox.update(item.id, { state: OUTBOX_STATE.QUEUED });
      return { sent, confirmed, failed: failedCount(), stopped: 'offline' };
    }
    if (result?.ok) {
      outbox.remove(item.id);
      sent += 1;
      continue;
    }
    if (result?.code === 'no_live_member') {
      // 没有可用成员不是这条消息的错：保持排队，等有成员时再发
      outbox.update(item.id, { state: OUTBOX_STATE.QUEUED });
      return { sent, confirmed, failed: failedCount(), stopped: 'no_live_member' };
    }
    outbox.update(item.id, { state: OUTBOX_STATE.FAILED, error: result?.error || '服务未受理这条消息' });
  }
  return { sent, confirmed, failed: failedCount(), stopped: null };
}
