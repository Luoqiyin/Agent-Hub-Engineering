import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DATA_MODE, READINESS } from './types.js';
import { planInlineNotices } from './notices.js';

const twoMembers = [
  { member_id: 'mem_a', display_name: '甲', kind: 'human', availability: 'available' },
  { member_id: 'mem_b', display_name: '深白', kind: 'native_agent', availability: 'available' },
  { member_id: 'mem_c', display_name: '闭崽', kind: 'native_agent', availability: 'unreachable' },
];

test('offline + degraded_single + briefing merges degradation into primary bar and compacts briefing', () => {
  const plan = planInlineNotices({
    mode: DATA_MODE.MOCK,
    snapshot: { members: twoMembers },
    readiness: { availableCount: 1, totalNative: 2, level: READINESS.DEGRADED_SINGLE },
    isOffline: true,
    showBriefing: true,
    briefingDismissed: false,
    briefingExpanded: false,
  });

  assert.equal(plan.primary?.kind, 'offline');
  assert.equal(plan.primary?.secondaryTag, '仅 1/2 成员在线');
  assert.equal(plan.briefing?.mode, 'compact');
  assert.equal(plan.briefing?.expanded, false);
});

test('offline + degraded_zero merges zero-member tag into offline bar without stacking a second card', () => {
  const plan = planInlineNotices({
    mode: DATA_MODE.HTTP_LIVE,
    snapshot: { members: twoMembers, service_unavailable: false },
    readiness: { availableCount: 0, totalNative: 2, level: READINESS.DEGRADED_ZERO },
    isOffline: true,
    showBriefing: true,
    briefingDismissed: false,
  });

  assert.equal(plan.primary?.kind, 'offline');
  assert.equal(plan.primary?.secondaryTag, '当前 0 名成员可用');
  assert.equal(plan.briefing?.mode, 'compact');
});

test('mock ready state yields to full briefing instead of stacking two cards', () => {
  const plan = planInlineNotices({
    mode: DATA_MODE.MOCK,
    snapshot: { members: twoMembers },
    readiness: { availableCount: 2, totalNative: 2, level: READINESS.READY_MULTI },
    isOffline: false,
    showBriefing: true,
    briefingDismissed: false,
  });

  assert.equal(plan.primary, null);
  assert.equal(plan.briefing?.mode, 'full');
  assert.equal(plan.briefing?.expanded, true);
});

test('fresh install with 0 native members produces fresh_zero notice containing 当前 0 名', () => {
  const plan = planInlineNotices({
    mode: DATA_MODE.HTTP_LIVE,
    snapshot: { members: [{ member_id: 'mem_jia', display_name: '甲', kind: 'human' }], service_unavailable: false },
    readiness: { availableCount: 0, totalNative: 0, level: READINESS.DEGRADED_ZERO },
    isOffline: false,
    showBriefing: false,
    briefingDismissed: true,
  });

  assert.equal(plan.primary?.kind, 'fresh_zero');
  assert.ok(plan.primary?.title.includes('当前 0 名'));
  assert.equal(plan.primary?.action, null);
});
