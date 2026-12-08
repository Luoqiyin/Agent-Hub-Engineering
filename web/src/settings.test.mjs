import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  AUTONOMY_DEFAULTS,
  friendlySettingsError,
  normalizeSettings,
  validateAutonomyField,
  validateAutonomyPatch,
  validateMemberName,
} from './settings.js';

const sampleMembers = [
  { member_id: 'mem_jia', display_name: '甲', kind: 'human' },
  { member_id: 'mem_shenbai', display_name: '深白', kind: 'native_agent' },
  { member_id: 'mem_bizai', display_name: 'Codex', kind: 'native_agent' },
];

test('normalizeSettings fills defaults and keeps custom overrides', () => {
  const s = normalizeSettings(
    {
      autonomy: { hard_cap_percent: 85, budget_mode: 'cap_only' },
      names: { human: '阿明', members: { mem_shenbai: '小白' } },
    },
    sampleMembers,
  );
  assert.equal(s.autonomy.hard_cap_percent, 85);
  assert.equal(s.autonomy.budget_mode, 'cap_only');
  assert.equal(s.autonomy.budget_floor_percent, 5);
  assert.equal(s.autonomy.stale_minutes, 15);
  assert.equal(s.autonomy.idle_first_minutes, 10);
  assert.equal(s.autonomy.idle_max_minutes, 240);
  assert.deepEqual(s.autonomy_defaults, AUTONOMY_DEFAULTS);
  assert.equal(s.names.human, '阿明');
  assert.deepEqual(s.names.members, { mem_shenbai: '小白' });
});

test('validateAutonomyField enforces integer bounds and idle_first <= idle_max', () => {
  assert.equal(validateAutonomyField('hard_cap_percent', '49').ok, false);
  assert.equal(validateAutonomyField('hard_cap_percent', '96').ok, false);
  assert.equal(validateAutonomyField('hard_cap_percent', '80.5').ok, false);
  assert.equal(validateAutonomyField('hard_cap_percent', '80').value, 80);

  assert.equal(validateAutonomyField('budget_floor_percent', '0').ok, true);
  assert.equal(validateAutonomyField('budget_floor_percent', '21').ok, false);
  assert.equal(validateAutonomyField('stale_minutes', '4').ok, false);
  assert.equal(validateAutonomyField('stale_minutes', '60').ok, true);

  // idle_max_minutes cannot be smaller than current idle_first_minutes
  const badMax = validateAutonomyField('idle_max_minutes', '20', { ...AUTONOMY_DEFAULTS, idle_first_minutes: 30 });
  assert.equal(badMax.ok, false);
  assert.match(badMax.error, /不能小于/);

  // idle_first_minutes cannot be greater than current idle_max_minutes
  const badFirst = validateAutonomyField('idle_first_minutes', '60', { ...AUTONOMY_DEFAULTS, idle_max_minutes: 45 });
  assert.equal(badFirst.ok, false);
  assert.match(badFirst.error, /不能大于/);

  // null restores default
  const reset = validateAutonomyField('hard_cap_percent', null, { ...AUTONOMY_DEFAULTS, hard_cap_percent: 75 });
  assert.equal(reset.ok, true);
  assert.equal(reset.value, null);
  assert.equal(reset.effectiveValue, 90);
});

test('validateAutonomyPatch validates multi-field changes together', () => {
  const ok = validateAutonomyPatch({ idle_first_minutes: 30, idle_max_minutes: 60 }, AUTONOMY_DEFAULTS);
  assert.equal(ok.ok, true);
  assert.equal(ok.next.idle_first_minutes, 30);
  assert.equal(ok.next.idle_max_minutes, 60);

  const bad = validateAutonomyPatch({ idle_first_minutes: 50, idle_max_minutes: 40 }, AUTONOMY_DEFAULTS);
  assert.equal(bad.ok, false);
  assert.equal(bad.code, 'invalid_autonomy');
});

test('validateMemberName rejects @, >20 chars, case-insensitive duplicates, and resets on empty', () => {
  const withAt = validateMemberName('小@白', { targetId: 'mem_shenbai', members: sampleMembers, defaultName: '深白' });
  assert.equal(withAt.ok, false);
  assert.equal(withAt.code, 'invalid_name');

  const tooLong = validateMemberName('一二三四五六七八九十一二三四五六七八九十一', {
    targetId: 'mem_shenbai',
    members: sampleMembers,
    defaultName: '深白',
  });
  assert.equal(tooLong.ok, false);
  assert.equal(tooLong.code, 'invalid_name');

  const dupCase = validateMemberName('codex', {
    targetId: 'mem_shenbai',
    members: sampleMembers,
    defaultName: '深白',
  });
  assert.equal(dupCase.ok, false);
  assert.equal(dupCase.code, 'duplicate_name');

  const dupHuman = validateMemberName('深白', {
    targetId: 'mem_jia',
    members: sampleMembers,
    defaultName: '甲',
  });
  assert.equal(dupHuman.ok, false);
  assert.equal(dupHuman.code, 'duplicate_name');

  const trimmed = validateMemberName('  阿白  ', {
    targetId: 'mem_shenbai',
    members: sampleMembers,
    defaultName: '深白',
  });
  assert.equal(trimmed.ok, true);
  assert.equal(trimmed.value, '阿白');

  const reset = validateMemberName('   ', {
    targetId: 'mem_shenbai',
    members: sampleMembers,
    defaultName: '深白',
  });
  assert.equal(reset.ok, true);
  assert.equal(reset.value, null);
  assert.equal(reset.effectiveName, '深白');
});

test('friendlySettingsError translates backend error codes to plain Chinese', () => {
  assert.match(
    friendlySettingsError({ error: 'invalid_autonomy', field: 'autonomy.hard_cap_percent' }, 400),
    /额度上限.*50–95%/,
  );
  assert.match(friendlySettingsError({ error: 'invalid_name', field: 'names.human' }, 400), /1–20.*@/);
  assert.match(friendlySettingsError({ error: 'duplicate_name', field: 'names.members.mem_shenbai' }, 400), /重名/);
});
