import assert from 'node:assert/strict';
import { test } from 'node:test';
import { extractMentionedIds } from './mentions.js';

const claude = { member_id: 'mem_claude', display_name: 'Claude' };
const claude2 = { member_id: 'mem_claude2', display_name: 'Claude2' };
const shenbai = { member_id: 'mem_shenbai', display_name: '深白' };

test('a name that is only a prefix of what was typed is not mentioned', () => {
  assert.deepEqual(extractMentionedIds('@Claude2 你看看', [claude]), []);
  assert.deepEqual(extractMentionedIds('@Claudette', [claude]), []);
});

test('with two names sharing a prefix, the longest one at that spot wins', () => {
  assert.deepEqual(extractMentionedIds('@Claude2 你看看', [claude, claude2]), ['mem_claude2']);
  assert.deepEqual(extractMentionedIds('@Claude 和 @Claude2', [claude, claude2]), ['mem_claude', 'mem_claude2']);
});

test('ordinary mentions still work, including a Chinese name followed directly by text', () => {
  assert.deepEqual(extractMentionedIds('@深白你好', [shenbai, claude]), ['mem_shenbai']);
  assert.deepEqual(extractMentionedIds('@Claude，@深白 一起看', [shenbai, claude]), ['mem_claude', 'mem_shenbai']);
  assert.deepEqual(extractMentionedIds('@Claude', [claude]), ['mem_claude']);
  assert.deepEqual(extractMentionedIds('@Claude @Claude', [claude]), ['mem_claude']);
});

test('no @ or no names means no mentions', () => {
  assert.deepEqual(extractMentionedIds('Claude 你好', [claude]), []);
  assert.deepEqual(extractMentionedIds('', [claude]), []);
  assert.deepEqual(extractMentionedIds('@Claude', []), []);
});
