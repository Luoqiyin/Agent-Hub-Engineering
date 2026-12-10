#!/usr/bin/env node
// 公开仓泄露自动检查 —— 不依赖第三方包。
//
// 用法：
//   node tools/leak-check.mjs --staged                    # 查暂存区
//   node tools/leak-check.mjs --range origin/main..HEAD   # 查一段提交（含提交说明）
//   node tools/leak-check.mjs --all                       # 查整个仓库
//   node tools/leak-check.mjs --all --update-baseline     # 重定存量基线
//
// 输出只给「文件:行号 + 规则名」，**不回显命中原文**。
// 退出码：0 通过；1 有新增命中；2 用法或环境错误。
//
// 私有规则：.local/leak-patterns.txt（被 .gitignore 忽略，不入库），
// 一行一条纯文本片段，# 开头为注释。文件不存在时只查通用规则并提示一句。

import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync, statSync } from 'node:fs';
import { dirname, join, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
// Windows 上 git 默认把非 ASCII 路径转成带引号的八进制转义（core.quotepath=true），
// 拿这种字符串去读文件会报「does not exist」。所有 git 调用统一关掉 quotepath，
// 名字列表另外加 -z 用 NUL 分隔，彻底避开引号转义。
export const GIT_QUOTEPATH_OFF = ['-c', 'core.quotepath=false'];
const REPO = execFileSync('git', [...GIT_QUOTEPATH_OFF, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
const BASELINE_PATH = join(HERE, 'leak-baseline.json');
const PRIVATE_PATTERNS = join(REPO, '.local', 'leak-patterns.txt');

// 检查器自己的源码必须跳过：规则定义里天然含有这些形状的字符串。
const SELF_FILES = new Set([
  'tools/leak-check.mjs',
  'tools/leak-check.test.mjs',
  'tools/leak-baseline.json',
  'tools/install-pre-push.mjs',
]);

// ── 通用规则（随仓库提交）────────────────────────────────
export const GENERIC_RULES = [
  { id: 'win-user-path', re: /[A-Za-z]:[\\/]{1,2}Users[\\/]{1,2}[^\s\\/"'`<>|]+/g },
  { id: 'win-doc-settings-path', re: /[A-Za-z]:[\\/]{1,2}Documents and Settings[\\/]/g },
  { id: 'posix-home-path', re: /\/(?:Users|home)\/[A-Za-z0-9._-]+\//g },
  { id: 'loopback-port', re: /\b(?:127\.0\.0\.1|localhost|0\.0\.0\.0):\d{2,5}\b/g },
  { id: 'session-id', re: /\bsession-[0-9a-f]{8,}\b/gi },
  { id: 'uuid', re: /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi },
  // allow：只放行公开、非个人的固定地址（整串匹配，不分大小写）。
  // noreply@anthropic.com 是提交说明里 AI 协作署名用的公开不收信地址（老大 12-10 定）。
  { id: 'email', re: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, allow: ['noreply@anthropic.com'] },
  { id: 'api-key-sk', re: /\bsk-[A-Za-z0-9_-]{16,}\b/g },
  { id: 'bearer-token', re: /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}/gi },
];

/** 读私有规则；返回 {patterns, missing}。片段本身永不打印。 */
export function loadPrivatePatterns(path = PRIVATE_PATTERNS) {
  if (!existsSync(path)) return { patterns: [], missing: true };
  const patterns = readFileSync(path, 'utf8')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter((s) => s && !s.startsWith('#'));
  return { patterns, missing: false };
}

/** 扫一段文本，返回 [{rule, line}]。绝不返回命中内容。 */
export function scanText(text, { privatePatterns = [] } = {}) {
  const hits = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    for (const rule of GENERIC_RULES) {
      rule.re.lastIndex = 0;
      const found = line.match(rule.re) || [];
      const allow = rule.allow || [];
      if (found.some((m) => !allow.includes(m.toLowerCase()))) hits.push({ rule: rule.id, line: i + 1 });
    }
    for (const frag of privatePatterns) {
      if (line.toLowerCase().includes(frag.toLowerCase())) {
        hits.push({ rule: 'private-pattern', line: i + 1 });
      }
    }
  }
  return hits;
}

function git(args, opts = {}) {
  return execFileSync('git', [...GIT_QUOTEPATH_OFF, ...args], { cwd: REPO, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...opts });
}

/** 名字列表统一走 -z：NUL 分隔，任何引号转义都不会出现。 */
function gitNames(args) {
  return git([...args, '-z']).split('\u0000').filter(Boolean);
}

const BINARY_EXT = /\.(png|jpe?g|gif|webp|ico|pdf|zip|gz|tgz|woff2?|ttf|otf|mp[34]|wav|sqlite|db|exe|dll|node|wasm|zst)$/i;

function shouldSkip(file) {
  if (SELF_FILES.has(file)) return true;
  if (BINARY_EXT.test(file)) return true;
  return false;
}

/** 收集待查内容：返回 [{file, text}] */
export function collect(mode) {
  const out = [];
  if (mode.kind === 'staged') {
    for (const file of gitNames(['diff', '--cached', '--name-only', '--diff-filter=ACMR'])) {
      if (shouldSkip(file)) continue;
      try {
        out.push({ file, text: git(['show', `:${file}`]) });
      } catch { /* 删除或不可读 */ }
    }
  } else if (mode.kind === 'range') {
    for (const file of gitNames(['diff', '--name-only', '--diff-filter=ACMR', mode.range])) {
      if (shouldSkip(file)) continue;
      try {
        out.push({ file, text: git(['show', `HEAD:${file}`]) });
      } catch { /* 文件已不在 HEAD */ }
    }
    for (const sha of git(['rev-list', mode.range]).split('\n').filter(Boolean)) {
      out.push({ file: `commit-message:${sha.slice(0, 7)}`, text: git(['log', '-1', '--format=%B', sha]) });
    }
  } else {
    for (const file of gitNames(['ls-files'])) {
      if (shouldSkip(file)) continue;
      const abs = join(REPO, file);
      if (!existsSync(abs) || !statSync(abs).isFile()) continue;
      try {
        out.push({ file, text: readFileSync(abs, 'utf8') });
      } catch { /* 跳不过去的就跳 */ }
    }
  }
  return out;
}

function loadBaseline() {
  if (!existsSync(BASELINE_PATH)) return { hits: [] };
  try { return JSON.parse(readFileSync(BASELINE_PATH, 'utf8')); } catch { return { hits: [] }; }
}

const groupKey = (h) => `${h.file}\u0000${h.rule}`;

export function compareToBaseline(hits, baseline) {
  const base = new Map();
  for (const b of baseline.hits) {
    const k = groupKey(b);
    base.set(k, (base.get(k) || 0) + 1);
  }
  const cur = new Map();
  for (const h of hits) {
    const k = groupKey(h);
    cur.set(k, (cur.get(k) || 0) + 1);
  }
  const increased = [];
  for (const [k, n] of cur) {
    if (n > (base.get(k) || 0)) {
      const [file, rule] = k.split('\u0000');
      increased.push({ file, rule, current: n, allowed: base.get(k) || 0 });
    }
  }
  let decreased = 0;
  for (const [k, n] of base) {
    const now = cur.get(k) || 0;
    if (now < n) decreased += n - now;
  }
  return { increased, decreased };
}

function usage() {
  console.error('用法：node tools/leak-check.mjs (--staged | --range <rev-range> | --all) [--update-baseline]');
}

function main(argv) {
  const kind = argv.includes('--staged') ? 'staged'
    : argv.includes('--range') ? 'range'
      : argv.includes('--all') ? 'all' : null;
  if (!kind) { usage(); return 2; }
  const rangeIdx = argv.indexOf('--range');
  const range = rangeIdx >= 0 ? argv[rangeIdx + 1] : null;
  if (kind === 'range' && !range) { usage(); return 2; }

  const { patterns, missing } = loadPrivatePatterns();
  if (missing) {
    console.log('提示：未找到 .local/leak-patterns.txt，本次只查通用规则。');
  }

  const files = collect({ kind, range });
  const hits = [];
  for (const { file, text } of files) {
    for (const h of scanText(text, { privatePatterns: patterns })) {
      hits.push({ file, rule: h.rule, line: h.line });
    }
  }

  if (argv.includes('--update-baseline')) {
    writeFileSync(BASELINE_PATH, `${JSON.stringify({ version: 1, hits }, null, 2)}\n`, 'utf8');
    console.log(`已重定基线：${hits.length} 处，写入 tools/leak-baseline.json`);
    return 0;
  }

  const baseline = loadBaseline();
  const { increased, decreased } = compareToBaseline(hits, baseline);

  const byRule = new Map();
  for (const h of hits) byRule.set(h.rule, (byRule.get(h.rule) || 0) + 1);
  const summary = [...byRule.entries()].sort((a, b) => b[1] - a[1])
    .map(([r, n]) => `${r}=${n}`).join('  ');
  console.log(`命中 ${hits.length} 处${summary ? `（${summary}）` : ''}；存量基线 ${baseline.hits.length} 处`);

  if (increased.length) {
    console.error(`\n新增命中 ${increased.length} 组（基线里没有或数量变多）：`);
    for (const it of increased) {
      console.error(`  ${it.file}  [${it.rule}]  当前 ${it.current} 处 / 基线允许 ${it.allowed} 处`);
    }
    console.error('\n处置：删掉这些内容，或换成占位（如 APP_URL / SESSION_ID / PORT / ACCOUNT）。');
    console.error('      确认是误报时，先修规则再 --update-baseline，不要直接把基线放大。');
    return 1;
  }
  if (decreased > 0) console.log(`存量比基线少 ${decreased} 处（只许减少，符合预期）。`);
  console.log('通过。');
  return 0;
}

const invokedDirectly = process.argv[1] && isAbsolute(process.argv[1])
  && process.argv[1].replace(/\\/g, '/').endsWith(HERE.replace(/\\/g, '/') + '/leak-check.mjs');
if (invokedDirectly) process.exit(main(process.argv.slice(2)));
