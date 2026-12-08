import assert from 'node:assert/strict';
import { test } from 'node:test';
import { OUTBOX_STATE, Outbox, flushOutbox } from './outbox.js';

// 零模型：内存存储加注入的发送函数，不连服务。

function memoryStorage() {
  const map = new Map();
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: (key) => map.delete(key),
    map,
  };
}

function queued(storage, count) {
  const outbox = new Outbox(storage);
  for (let i = 1; i <= count; i += 1) outbox.add({ id: `req-${i}`, body: `第 ${i} 条`, mentionedIds: i === 1 ? ['mem_claude'] : [] });
  return outbox;
}

test('several messages queue in order, each with its own request id, and survive a reload', () => {
  const storage = memoryStorage();
  const outbox = queued(storage, 3);
  outbox.add({ id: 'req-2', body: '重复的号不会再入队' });
  const reloaded = new Outbox(storage);
  assert.deepEqual(reloaded.list().map((item) => item.id), ['req-1', 'req-2', 'req-3']);
  assert.deepEqual(reloaded.list()[0].mentionedIds, ['mem_claude']);
  assert.throws(() => reloaded.add({ id: 'req-4', body: '   ' }));
});

test('a message left mid-send by a closed page comes back as queued, a rejected one stays rejected', () => {
  const storage = memoryStorage();
  const outbox = queued(storage, 2);
  outbox.update('req-1', { state: OUTBOX_STATE.SENDING });
  outbox.update('req-2', { state: OUTBOX_STATE.FAILED, error: '被拒绝' });
  const reloaded = new Outbox(storage).list();
  assert.equal(reloaded[0].state, OUTBOX_STATE.QUEUED);
  assert.equal(reloaded[1].state, OUTBOX_STATE.FAILED);
  assert.equal(reloaded[1].error, '被拒绝');
});

test('reconnect first drops what the server already accepted, then sends the rest in order with their own ids', async () => {
  const storage = memoryStorage();
  const outbox = queued(storage, 3);
  const sentIds = [];
  const result = await flushOutbox(outbox, {
    acceptedIds: ['req-1'],
    send: async (item) => {
      sentIds.push(item.id);
      return { ok: true };
    },
  });
  assert.deepEqual(sentIds, ['req-2', 'req-3']);
  assert.deepEqual(result, { sent: 2, confirmed: 1, failed: 0, stopped: null });
  assert.equal(outbox.size, 0);
  assert.equal(storage.map.size, 0);
});

test('losing the connection mid-flush keeps the unsent ones queued for the next reconnect', async () => {
  const outbox = queued(memoryStorage(), 3);
  let calls = 0;
  const result = await flushOutbox(outbox, {
    send: async () => {
      calls += 1;
      if (calls === 2) throw new TypeError('Failed to fetch');
      return { ok: true };
    },
  });
  assert.deepEqual(result, { sent: 1, confirmed: 0, failed: 0, stopped: 'offline' });
  assert.deepEqual(outbox.list().map((item) => [item.id, item.state]), [['req-2', 'queued'], ['req-3', 'queued']]);
});

test('no available member keeps the whole queue waiting instead of marking it failed', async () => {
  const outbox = queued(memoryStorage(), 2);
  const result = await flushOutbox(outbox, { send: async () => ({ ok: false, code: 'no_live_member' }) });
  assert.equal(result.stopped, 'no_live_member');
  assert.deepEqual(outbox.list().map((item) => item.state), ['queued', 'queued']);
});

test('a rejected message stays where it is for the user, and the other eligible ones still go out in order (N17-V20)', async () => {
  const outbox = queued(memoryStorage(), 3);
  const sentIds = [];
  const result = await flushOutbox(outbox, {
    send: async (item) => {
      sentIds.push(item.id);
      return item.id === 'req-2' ? { ok: false, code: 'invalid_message', error: '点名了不在群里的成员' } : { ok: true };
    },
  });
  assert.deepEqual(result, { sent: 2, confirmed: 0, failed: 1, stopped: null });
  assert.deepEqual(sentIds, ['req-1', 'req-2', 'req-3']);
  assert.deepEqual(outbox.list().map((item) => [item.id, item.state]), [['req-2', 'failed']]);
  assert.equal(outbox.list()[0].error, '点名了不在群里的成员');

  // 失败那条还在时再次恢复：不会自动重发它，新排的消息照常发出
  outbox.add({ id: 'req-4', body: '第 4 条' });
  const again = await flushOutbox(outbox, {
    send: async (item) => {
      assert.notEqual(item.id, 'req-2', '被拒绝的那条要等用户处理，不自动重发');
      return { ok: true };
    },
  });
  assert.deepEqual(again, { sent: 1, confirmed: 0, failed: 1, stopped: null });
  assert.deepEqual(outbox.list().map((item) => item.id), ['req-2']);
});

test('retry puts a rejected message back in the queue', async () => {
  const outbox = queued(memoryStorage(), 1);
  outbox.update('req-1', { state: OUTBOX_STATE.FAILED, error: '被拒绝' });
  outbox.retry('req-1');
  assert.equal(outbox.list()[0].state, OUTBOX_STATE.QUEUED);
  const result = await flushOutbox(outbox, { send: async () => ({ ok: true }) });
  assert.equal(result.sent, 1);
});
