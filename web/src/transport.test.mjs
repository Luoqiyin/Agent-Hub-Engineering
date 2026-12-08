import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openGroupHost } from '../../group/host.mjs'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  applyV02ChangeFrame,
  MockHubTransport,
  normalizeV02Snapshot,
  pruneDanglingReferences,
  PublicGroupHttpTransport,
} from './transport.js'
import { LocalDraftStore } from './draft-store.js'

test('live endpoint delta updates the two native members and removes revoked history', () => {
  const current = normalizeV02Snapshot({ members: [], messages: [
    { message_id: 'restricted', author: { member_id: 'mem_jia' }, body: 'restricted' },
    { message_id: 'allowed', author: { member_id: 'mem_jia' }, body: 'allowed' },
  ] })
  const next = applyV02ChangeFrame(current, {
    type: 'group.changed', cursor: 'next',
    group: { data_mode: 'live', members: [{ member_id: 'mem_bizai', kind: 'native_agent', availability: 'available' }],
      available_native_count: 1, readiness_level: 'degraded_single', unattended_proactive_enabled: true },
    upsert_messages: [{ message_id: 'new', author: { member_id: 'mem_bizai' }, body: 'native reply' }],
    remove_message_ids: ['restricted'],
  })
  assert.equal(next.available_native_count, 1)
  assert.equal(next.unattended_proactive_enabled, true)
  assert.equal(next.members[0].member_id, 'mem_bizai')
  assert.deepEqual(next.messages.map(message => message.message_id), ['allowed', 'new'])
})

test('public evidence reads the message envelope and the original delivery facts', async t => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({ message: {
    message_id: 'nested', receipt: { deliveries: [{ native_evidence: { native_seq: 21 } }] },
  } }))
  const evidence = await new PublicGroupHttpTransport().fetchMessageEvidence('nested')
  assert.equal(evidence.message_id, 'nested')
  assert.equal(evidence.receipt.deliveries[0].native_evidence.native_seq, 21)
})

const restricted = { message_id: 'restricted', author: { member_id: 'mem_shenbai' }, body: 'restricted body' };

function activeTransport(cursor) {
  const transport = new PublicGroupHttpTransport();
  transport.active = true;
  transport.snapshot = normalizeV02Snapshot({ cursor, members: [], messages: [] });
  return transport;
}

test('a delayed poll cannot restore a message after SSE revokes it', async t => {
  const transport = activeTransport('before');
  let respond;
  t.mock.method(globalThis, 'fetch', () => new Promise(resolve => { respond = resolve; }));
  const polling = transport.pullChanges();
  await transport._handleFrame({ type: 'group.changed', cursor: 'revoked', from_cursor: 'before',
    group: {}, upsert_messages: [], remove_message_ids: ['restricted'] });
  respond(Response.json({ type: 'group.changed', cursor: 'old-poll', from_cursor: 'before',
    group: {}, upsert_messages: [restricted], remove_message_ids: [] }));
  await polling;
  assert.equal(transport.snapshot.cursor, 'revoked');
  assert.deepEqual(transport.snapshot.messages, []);
});

test('late send response acknowledges the request without republishing a revoked projection', async t => {
  const transport = activeTransport('before');
  let respond;
  t.mock.method(globalThis, 'fetch', (_url, options) => options.method === 'POST'
    ? new Promise(resolve => { respond = resolve; })
    : Promise.resolve(Response.json({ type: 'no_change', cursor: 'revoked' })));
  const sending = transport.sendMessage({ clientRequestId: 'same-request', body: 'synthetic' });
  await transport._handleFrame({ type: 'group.changed', cursor: 'revoked', from_cursor: 'before',
    group: {}, upsert_messages: [], remove_message_ids: ['restricted'] });
  respond(Response.json({ ok: true, message: restricted }, { status: 201 }));
  assert.equal((await sending).ok, true);
  assert.deepEqual(transport.snapshot.messages, []);
});

test('an SSE delta based on an older cursor rechecks the current projection', async t => {
  const transport = activeTransport('revoked');
  let pulled = false;
  t.mock.method(globalThis, 'fetch', async url => {
    assert.match(url, /changes\?after=revoked$/);
    pulled = true;
    return Response.json({ type: 'no_change', cursor: 'revoked' });
  });
  await transport._handleFrame({ type: 'group.changed', cursor: 'stale-sse', from_cursor: 'before',
    group: {}, upsert_messages: [restricted], remove_message_ids: [] });
  assert.equal(pulled, true);
  assert.equal(transport.snapshot.cursor, 'revoked');
  assert.deepEqual(transport.snapshot.messages, []);
});

test('the merged frontend consumes the actual HTTP upsert and revocation frames', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'ah01-live-frame-'));
  const token = 'same-origin-frame-check';
  const host = await openGroupHost({ directory, token, dataMode: 'injected_test', adapter:
    async ({ memberId, sessionRef, purpose }) => ({ session: sessionRef ?? 'test-' + memberId,
      received: true, terminal: true, text: purpose === 'probe' ? 'ready' : '合成回复' }) });
  t.after(async () => {
    await host.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const call = async (route = '', body) => {
    const result = await fetch(host.url + '/api/v1/public-group' + route, {
      method: body ? 'POST' : 'GET', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: result.status, data: await result.json() };
  };
  await call('/lab/probe', { member_id: 'mem_shenbai' });
  const before = normalizeV02Snapshot((await call()).data);
  const send = await call('/messages', { client_request_id: 'same-frame-case', body: '合成正文' });
  assert.equal(send.status, 201);
  const id = send.data.message.message_id;
  const upsert = (await call('/changes?after=' + before.cursor)).data;
  const shown = applyV02ChangeFrame(before, upsert);
  assert.ok(shown.messages.some(message => message.message_id === id));
  await call('/lab/hide', { message_id: id });
  const removal = (await call('/changes?after=' + shown.cursor)).data;
  assert.equal(removal.from_cursor, shown.cursor);
  assert.ok(removal.remove_message_ids.includes(id));
  const hidden = applyV02ChangeFrame(shown, removal);
  assert.ok(!hidden.messages.some(message => message.message_id === id));
  assert.deepEqual(await call('/messages/' + id + '/evidence'), await call('/messages/missing/evidence'));
});

// AH-02 回归：applyV02ChangeFrame 与仅存引用标识的草稿（合入 c1c2b45）

function makeHostSnapshot({
  available = 2,
  enabled = false,
  revision = 1,
  messages = [],
  cursor = 'cur-init',
} = {}) {
  return {
    group_id: 'public_group_main',
    title: '唯一公共群',
    host_id: 'ah01-isolated-host',
    data_mode: 'live',
    available_native_count: available,
    required_native_for_v1: 2,
    readiness_level: available === 2 ? 'ready_multi' : available === 1 ? 'degraded_single' : 'degraded_zero',
    unattended_proactive_enabled: enabled,
    authority_version: revision,
    cursor,
    members: [
      { member_id: 'mem_jia', display_name: '甲', kind: 'human', platform_label: '本机人类入口', avatar_char: '甲' },
      {
        member_id: 'mem_shenbai',
        display_name: '深白',
        kind: 'native_agent',
        avatar_char: '深',
        native_binding: {
          platform: 'dsh',
          platform_label: 'DSH 原生',
          native_session_id: 'dsh-sess-1',
          binding_revision: 1,
          evidence_level: available >= 1 ? 'ROUNDTRIP_VERIFIED' : 'UNKNOWN',
        },
        availability: available >= 1 ? 'available' : 'unreachable',
        availability_reason: available >= 1 ? '具名隔离会话原生收件及回复已核对' : '不可达',
        last_observed_at: '2026-12-07T02:00:00Z',
      },
      {
        member_id: 'mem_bizai',
        display_name: '闭崽',
        kind: 'native_agent',
        avatar_char: '闭',
        native_binding: {
          platform: 'codex',
          platform_label: 'Codex 原生',
          native_session_id: 'codex-sess-1',
          binding_revision: 1,
          evidence_level: available >= 2 ? 'ROUNDTRIP_VERIFIED' : 'UNKNOWN',
        },
        availability: available >= 2 ? 'available' : 'unreachable',
        availability_reason: available >= 2 ? '具名隔离会话原生收件及回复已核对' : '不可达',
        last_observed_at: '2026-12-07T02:00:00Z',
      },
    ],
    messages,
  };
}

test('applyV02ChangeFrame merges host.mjs group.changed upsert_messages, group attributes, and remove_message_ids', () => {
  const initial = normalizeV02Snapshot(makeHostSnapshot({ available: 2, enabled: false, revision: 1 }));
  assert.equal(initial.messages.length, 0);
  assert.equal(initial.unattended_proactive_enabled, false);

  const origMsg = {
    message_id: 'msg_orig',
    client_request_id: 'req-1',
    created_at: '2026-12-07T02:01:00Z',
    author: { member_id: 'mem_jia', display_name: '甲', kind: 'human', platform_label: '本机人类入口' },
    audience: { scope: 'public_group', label: '唯一公共群', mentioned_member_ids: ['mem_shenbai'], visible_member_ids: ['mem_jia', 'mem_shenbai', 'mem_bizai'] },
    reply_to: null,
    natural_followup_of_message_id: null,
    body: '原消息',
    receipt: { host_status: 'accepted', authority_version: 2, deliveries: [] },
    guard_events: [],
  };
  const derivedReply = {
    message_id: 'msg_derived',
    client_request_id: null,
    created_at: '2026-12-07T02:01:05Z',
    author: { member_id: 'mem_shenbai', display_name: '深白', kind: 'native_agent', platform_label: 'DSH 原生' },
    audience: { scope: 'public_group', label: '唯一公共群', mentioned_member_ids: [], visible_member_ids: ['mem_jia', 'mem_shenbai', 'mem_bizai'] },
    reply_to: { message_id: 'msg_orig', author_name: '甲', excerpt: '原消息' },
    natural_followup_of_message_id: 'msg_orig',
    natural_followup_author: '甲',
    body: '派生回复',
    receipt: { host_status: 'accepted', authority_version: 2, deliveries: [] },
    guard_events: [],
  };
  const unrelatedWithDanglingQuote = {
    message_id: 'msg_keep',
    client_request_id: 'req-2',
    created_at: '2026-12-07T02:01:10Z',
    author: { member_id: 'mem_jia', display_name: '甲', kind: 'human', platform_label: '本机人类入口' },
    audience: { scope: 'public_group', label: '唯一公共群', mentioned_member_ids: [], visible_member_ids: ['mem_jia', 'mem_shenbai', 'mem_bizai'] },
    reply_to: { message_id: 'msg_derived', author_name: '深白', excerpt: '派生回复' },
    natural_followup_of_message_id: 'msg_derived',
    natural_followup_author: '深白',
    body: '应保留的独立消息',
    receipt: { host_status: 'accepted', authority_version: 2, deliveries: [] },
    guard_events: [],
  };

  // 1. 新增消息 + group 属性刷新（1/2 降级 + unattended=true）
  const nextGroupAttrs = makeHostSnapshot({ available: 1, enabled: true, revision: 2 });
  delete nextGroupAttrs.messages;
  delete nextGroupAttrs.cursor;

  const afterAdd = applyV02ChangeFrame(initial, {
    type: 'group.changed',
    cursor: 'cur-2',
    group: nextGroupAttrs,
    upsert_messages: [origMsg, derivedReply, unrelatedWithDanglingQuote],
    remove_message_ids: [],
  });

  assert.equal(afterAdd.messages.length, 3);
  assert.equal(afterAdd.available_native_count, 1);
  assert.equal(afterAdd.readiness_level, 'degraded_single');
  assert.equal(afterAdd.unattended_proactive_enabled, true);
  assert.equal(afterAdd.authority_version, 2);
  assert.equal(afterAdd.cursor, 'cur-2');
  assert.equal(afterAdd.messages[2].reply_to?.message_id, 'msg_derived');

  // 2. 撤权帧：同时移除原文与派生回复，并自动剥离保留消息上的悬空引用与自然承接
  const afterRevoke = applyV02ChangeFrame(afterAdd, {
    type: 'group.changed',
    cursor: 'cur-3',
    group: { ...nextGroupAttrs, authority_version: 3, unattended_proactive_enabled: false },
    upsert_messages: [],
    remove_message_ids: ['msg_orig', 'msg_derived'],
  });

  assert.deepEqual(
    afterRevoke.messages.map((m) => m.message_id),
    ['msg_keep'],
  );
  assert.equal(afterRevoke.messages[0].reply_to, null);
  assert.equal(afterRevoke.messages[0].natural_followup_of_message_id, null);
  assert.equal(afterRevoke.messages[0].natural_followup_author, null);
  assert.equal(afterRevoke.unattended_proactive_enabled, false);
  assert.equal(afterRevoke.authority_version, 3);
});

test('applyV02ChangeFrame handles snapshot.reset and pruneDanglingReferences', () => {
  const initial = normalizeV02Snapshot(makeHostSnapshot({ available: 2, revision: 1 }));
  const resetSnap = makeHostSnapshot({ available: 0, enabled: false, revision: 5, cursor: 'cur-reset' });
  const afterReset = applyV02ChangeFrame(initial, {
    type: 'snapshot.reset',
    cursor: 'cur-reset',
    snapshot: resetSnap,
  });

  assert.equal(afterReset.available_native_count, 0);
  assert.equal(afterReset.readiness_level, 'degraded_zero');
  assert.equal(afterReset.cursor, 'cur-reset');

  const pruned = pruneDanglingReferences([
    { message_id: 'm1', reply_to: { message_id: 'missing', author_name: 'x', excerpt: 'secret' } },
  ]);
  assert.equal(pruned[0].reply_to, null);
});

test('LocalDraftStore stores id-only quote without caching author_name or excerpt', () => {
  const mem = new Map();
  globalThis.window = {
    localStorage: {
      getItem: (k) => (mem.has(k) ? mem.get(k) : null),
      setItem: (k, v) => mem.set(k, String(v)),
      removeItem: (k) => mem.delete(k),
    },
  };
  const store = new LocalDraftStore('test_group');
  store.save({
    text: '用户自写草稿',
    mentionedIds: ['mem_shenbai'],
    replyTo: { message_id: 'msg_secret', author_name: '甲', excerpt: '受限原文不应落盘' },
    pendingClientRequestId: 'req-stable-1',
    explicitSaved: true,
  });

  const rawJson = mem.get('agent_hub_ah02_local_draft_v1::test_group');
  assert.ok(rawJson.includes('msg_secret'));
  assert.ok(!rawJson.includes('受限原文不应落盘'));
  assert.ok(!rawJson.includes('author_name'));
  assert.ok(!rawJson.includes('excerpt'));

  const loaded = store.load();
  assert.equal(loaded.text, '用户自写草稿');
  assert.deepEqual(loaded.replyTo, { message_id: 'msg_secret' });
  assert.equal(loaded.pendingClientRequestId, 'req-stable-1');
});

test('normalizeV02Snapshot and applyV02ChangeFrame carry and update settings', () => {
  const initial = normalizeV02Snapshot({
    ...makeHostSnapshot(),
    settings: {
      autonomy: { hard_cap_percent: 80, budget_mode: 'cap_only' },
      names: { human: '阿明', members: { mem_shenbai: '小白' } },
    },
  });
  assert.equal(initial.settings.autonomy.hard_cap_percent, 80);
  assert.equal(initial.settings.autonomy.budget_mode, 'cap_only');
  assert.equal(initial.settings.autonomy.stale_minutes, 15);
  assert.equal(initial.settings.names.human, '阿明');
  assert.equal(initial.settings.names.members.mem_shenbai, '小白');

  const updated = applyV02ChangeFrame(initial, {
    type: 'group.changed',
    cursor: 'cur-settings',
    group: {
      authority_version: 4,
      settings: {
        autonomy: { hard_cap_percent: 75, budget_mode: 'pace', stale_minutes: 30 },
        names: { human: '甲', members: {} },
      },
    },
    upsert_messages: [],
    remove_message_ids: [],
  });
  assert.equal(updated.settings.autonomy.hard_cap_percent, 75);
  assert.equal(updated.settings.autonomy.budget_mode, 'pace');
  assert.equal(updated.settings.autonomy.stale_minutes, 30);
  assert.equal(updated.settings.names.human, '甲');
  assert.deepEqual(updated.settings.names.members, {});
});

test('PublicGroupHttpTransport.setAutonomy and setNames PATCH /controls, update snapshot, and translate 400 errors', async (t) => {
  const transport = new PublicGroupHttpTransport('/api/v1/public-group');
  transport.active = true;
  transport.snapshot = normalizeV02Snapshot(makeHostSnapshot());

  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options = {}) => {
    calls.push({ url, method: options.method || 'GET', body: options.body ? JSON.parse(options.body) : null });
    if (options.method === 'PATCH') {
      const payload = JSON.parse(options.body);
      if (payload.autonomy?.hard_cap_percent === 99) {
        return Response.json({ error: 'invalid_autonomy', field: 'autonomy.hard_cap_percent' }, { status: 400 });
      }
      if (payload.names?.members?.mem_shenbai === '闭崽') {
        return Response.json({ error: 'duplicate_name', field: 'names.members.mem_shenbai' }, { status: 400 });
      }
      if (payload.autonomy) {
        return Response.json({
          authority_version: 2,
          settings: {
            autonomy: { ...transport.snapshot.settings.autonomy, ...payload.autonomy },
            autonomy_defaults: transport.snapshot.settings.autonomy_defaults,
            names: transport.snapshot.settings.names,
          },
        });
      }
      if (payload.names) {
        return Response.json({
          authority_version: 3,
          settings: {
            autonomy: transport.snapshot.settings.autonomy,
            autonomy_defaults: transport.snapshot.settings.autonomy_defaults,
            names: { human: payload.names.human || '甲', members: payload.names.members || {} },
          },
        });
      }
    }
    return Response.json({ type: 'no_change', cursor: transport.snapshot.cursor });
  });

  const nextSettings = await transport.setAutonomy({ hard_cap_percent: 82, idle_first_minutes: 15 });
  assert.equal(nextSettings.autonomy.hard_cap_percent, 82);
  assert.equal(nextSettings.autonomy.idle_first_minutes, 15);
  assert.equal(transport.snapshot.authority_version, 2);
  assert.deepEqual(calls[0], {
    url: '/api/v1/public-group/controls',
    method: 'PATCH',
    body: { autonomy: { hard_cap_percent: 82, idle_first_minutes: 15 } },
  });

  await assert.rejects(() => transport.setAutonomy({ hard_cap_percent: 99 }), /额度上限.*50–95%/);

  const afterRename = await transport.setNames({ human: '小林', members: { mem_shenbai: '小白' } });
  assert.equal(afterRename.names.human, '小林');
  assert.equal(transport.snapshot.members.find((m) => m.member_id === 'mem_jia').display_name, '小林');
  assert.equal(transport.snapshot.members.find((m) => m.member_id === 'mem_shenbai').display_name, '小白');
  assert.equal(transport.snapshot.members.find((m) => m.member_id === 'mem_shenbai').avatar_char, '小');

  await assert.rejects(() => transport.setNames({ members: { mem_shenbai: '闭崽' } }), /重名/);
});

test('MockHubTransport.setAutonomy and setNames validate, reset defaults, and propagate renamed authors', () => {
  const mock = new MockHubTransport();
  const rev0 = mock.getSnapshot().authority_version;

  mock.setAutonomy({ hard_cap_percent: 85, budget_mode: 'cap_only' });
  const snap1 = mock.getSnapshot();
  assert.equal(snap1.settings.autonomy.hard_cap_percent, 85);
  assert.equal(snap1.settings.autonomy.budget_mode, 'cap_only');
  assert.equal(snap1.authority_version, rev0 + 1);

  // No-op does not bump authority_version
  mock.setAutonomy({ hard_cap_percent: 85 });
  assert.equal(mock.getSnapshot().authority_version, rev0 + 1);

  // null restores default
  mock.setAutonomy({ hard_cap_percent: null });
  assert.equal(mock.getSnapshot().settings.autonomy.hard_cap_percent, 90);

  // Out-of-range throws
  assert.throws(() => mock.setAutonomy({ hard_cap_percent: 40 }), /50–95%/);

  // Rename human and member
  mock.setNames({ human: '阿明', members: { mem_shenbai: '小白' } });
  const snap2 = mock.getSnapshot();
  assert.equal(snap2.members.find((m) => m.kind === 'human').display_name, '阿明');
  assert.equal(snap2.members.find((m) => m.kind === 'human').avatar_char, '阿');
  assert.equal(snap2.members.find((m) => m.member_id === 'mem_shenbai').display_name, '小白');
  assert.equal(snap2.members.find((m) => m.member_id === 'mem_shenbai').avatar_char, '小');

  // Case-insensitive duplicate and @ rejected
  assert.throws(() => mock.setNames({ members: { mem_bizai: '小白' } }), /重名/);
  assert.throws(() => mock.setNames({ human: '阿@明' }), /不能包含 @/);

  // Sending a message uses renamed human author
  const sent = mock.sendMessage({ body: '你好小白', mentionedIds: ['mem_shenbai'] });
  assert.equal(sent.ok, true);
  assert.equal(sent.message.author.display_name, '阿明');
  assert.equal(sent.message.author.avatar_char, '阿');
  mock.clearTimers();

  // null / empty restores default name
  mock.setNames({ human: null, members: { mem_shenbai: '' } });
  const snap3 = mock.getSnapshot();
  assert.equal(snap3.members.find((m) => m.kind === 'human').display_name, '甲');
  assert.equal(snap3.members.find((m) => m.member_id === 'mem_shenbai').display_name, '深白');
});
