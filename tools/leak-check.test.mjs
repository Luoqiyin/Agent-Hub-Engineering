// node --test 回归。样例一律是合成字符串。
import test from 'node:test';
import assert from 'node:assert/strict';
import { scanText, loadPrivatePatterns, compareToBaseline, GENERIC_RULES } from './leak-check.mjs';

const synth = {
  winPath: 'D' + ':' + '\\Users\\example-user\\proj\\a.txt',
  posixPath: '/Users/' + 'example-user/x',
  loopback: '127.0.0.' + '1:8099',
  session: 'session-' + 'deadbeefcafe',
  uuid: ['123e4567', 'e89b', '12d3', 'a456', '426614174000'].join('-'),
  email: 'someone' + '@' + 'example.com',
  skKey: 'sk-' + 'A'.repeat(24),
  bearer: 'Bearer ' + 'B'.repeat(28),
  clean: '这是一段完全干净的文字，没有任何敏感形状。',
};

test('通用规则：命中各类形状', () => {
  for (const [rule, sample] of [
    ['win-user-path', synth.winPath],
    ['posix-home-path', synth.posixPath],
    ['loopback-port', synth.loopback],
    ['session-id', synth.session],
    ['uuid', synth.uuid],
    ['email', synth.email],
    ['api-key-sk', synth.skKey],
    ['bearer-token', synth.bearer],
  ]) {
    const hits = scanText(sample);
    assert.ok(hits.some((h) => h.rule === rule), `应命中 ${rule}，实际 ${JSON.stringify(hits.map((h) => h.rule))}`);
  }
});

test('不命中：干净文本返回空', () => {
  assert.deepEqual(scanText(synth.clean), []);
});

test('不命中：行内只报行号，不返回原文', () => {
  const hits = scanText(`第一行\n${synth.email}\n第三行`);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].line, 2);
  assert.equal(Object.keys(hits[0]).sort().join(','), 'line,rule');
});

test('私有规则：文件缺失时 missing=true 且不抛错', () => {
  const r = loadPrivatePatterns('不存在的路径/leak-patterns.txt');
  assert.equal(r.missing, true);
  assert.deepEqual(r.patterns, []);
});

test('私有规则：命中与大小写不敏感', () => {
  const hits = scanText('这里提到 ExAmPlE-Acct', { privatePatterns: ['example-acct'] });
  assert.equal(hits.length, 1);
  assert.equal(hits[0].rule, 'private-pattern');
});

test('基线：数量不增时通过，并统计减少量', () => {
  const baseline = { hits: [
    { file: 'a.mjs', rule: 'email', line: 3 },
    { file: 'a.mjs', rule: 'email', line: 9 },
    { file: 'b.md', rule: 'uuid', line: 1 },
  ] };
  const now = [
    { file: 'a.mjs', rule: 'email', line: 3 },
    { file: 'b.md', rule: 'uuid', line: 1 },
  ];
  const r = compareToBaseline(now, baseline);
  assert.equal(r.increased.length, 0);
  assert.equal(r.decreased, 1);
});

test('基线：数量变多时判为新增', () => {
  const baseline = { hits: [{ file: 'a.mjs', rule: 'email', line: 3 }] };
  const now = [
    { file: 'a.mjs', rule: 'email', line: 3 },
    { file: 'a.mjs', rule: 'email', line: 7 },
  ];
  const r = compareToBaseline(now, baseline);
  assert.equal(r.increased.length, 1);
  assert.equal(r.increased[0].file, 'a.mjs');
  assert.equal(r.increased[0].rule, 'email');
  assert.equal(r.increased[0].current, 2);
  assert.equal(r.increased[0].allowed, 1);
});

test('基线：全新文件的全新命中判为新增', () => {
  const r = compareToBaseline([{ file: 'new.md', rule: 'loopback-port', line: 5 }], { hits: [] });
  assert.equal(r.increased.length, 1);
});

test('规则表本身完整：每条都有 id 与正则', () => {
  for (const r of GENERIC_RULES) {
    assert.equal(typeof r.id, 'string');
    assert.ok(r.re instanceof RegExp);
  }
});
