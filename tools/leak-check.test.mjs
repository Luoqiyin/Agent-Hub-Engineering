// node --test 回归。样例一律是合成字符串。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { scanText, loadPrivatePatterns, compareToBaseline, GENERIC_RULES } from './leak-check.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));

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

test('中文文件名：--staged 与 --all 都能读到内容（core.quotepath 回归）', () => {
  // 修复前：git 把中文路径输出成带引号的八进制，读文件失败后**静默跳过**
  // ⇒ 中文文件里的命中检不出来，推送闸门形同虚设。这里用「能检出」来证明读到了。
  const dir = mkdtempSync(join(tmpdir(), 'leak-cn-'));
  try {
    const gitD = (args) => execFileSync('git', ['-c', 'core.quotepath=false', ...args], { cwd: dir, encoding: 'utf8' });
    gitD(['init', '-q']);
    gitD(['config', 'user.email', 'someone' + '@' + 'example.com']);
    gitD(['config', 'user.name', 'test']);
    // 同时覆盖：纯中文名、中文+空格、中文子目录
    const email = 'someone' + '@' + 'example.com';
    writeFileSync(join(dir, '方案-中文名.md'), `干净一行\n${email}\n`, 'utf8');
    writeFileSync(join(dir, '带 空格 的名字.md'), `干净一行\n${email}\n`, 'utf8');
    gitD(['add', '-A']);

    for (const flag of ['--staged', '--all']) {
      let code = 0; let out = '';
      try {
        out = execFileSync(process.execPath, [join(HERE, 'leak-check.mjs'), flag],
          { cwd: dir, encoding: 'utf8' });
      } catch (e) {
        code = e.status;
        out = String(e.stdout || '') + String(e.stderr || '');
      }
      assert.equal(code, 1, `${flag}：应检出中文文件名里的命中（被静默跳过就会返回 0）`);
      assert.ok(!/does not exist/i.test(out), `${flag}：不应出现 does not exist\n${out}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('email 规则只放行 AI 协作署名用的公开地址', () => {
  const sig = 'Co-Authored-By: Claude <' + 'noreply' + '@' + 'anthropic.com>';
  assert.deepEqual(scanText(sig), []);
  assert.deepEqual(scanText(sig.toUpperCase()), []);
  assert.equal(scanText(sig + ' ' + synth.email).length, 1);
  assert.equal(scanText('x' + '@' + 'anthropic.com').length, 1);
  assert.equal(scanText('noreply' + '@' + 'anthropic.com.evil.io').length, 1);
});
