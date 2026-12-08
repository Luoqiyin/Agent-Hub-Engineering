#!/usr/bin/env node
// 推送前钩子安装脚本 —— 由用户自己决定装不装，本工具不会自动装。
//
//   node tools/install-pre-push.mjs           # 安装
//   node tools/install-pre-push.mjs --remove  # 卸载
//
// 装好后每次 git push 前会跑：node tools/leak-check.mjs --range origin/main..HEAD
// 有新增命中就拦住这次推送。

import { execFileSync } from 'node:child_process';
import { writeFileSync, existsSync, unlinkSync, chmodSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';

const REPO = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
const HOOKS = join(REPO, '.git', 'hooks');
const HOOK = join(HOOKS, 'pre-push');

const MARKER = '# leak-check: 公开仓泄露自动检查（tools/install-pre-push.mjs 安装）';

if (process.argv.includes('--remove')) {
  if (existsSync(HOOK) && require('node:fs').readFileSync(HOOK, 'utf8').includes(MARKER)) {
    unlinkSync(HOOK);
    console.log('已卸载 pre-push 钩子。');
  } else {
    console.log('没有本工具装的 pre-push 钩子，未改动。');
  }
  process.exit(0);
}

if (existsSync(HOOK)) {
  console.log('已存在 pre-push 钩子，本工具不覆盖别人的钩子。要装请先手动移走它。');
  process.exit(1);
}

mkdirSync(HOOKS, { recursive: true });
writeFileSync(HOOK, `#!/bin/sh
${MARKER}
node "$(git rev-parse --show-toplevel)/tools/leak-check.mjs" --range origin/main..HEAD || {
  echo ""
  echo "推送被拦下：公开仓泄露检查未通过。处置办法见 tools/README-leak-check.md"
  exit 1
}
`, 'utf8');
try { chmodSync(HOOK, 0o755); } catch { /* Windows 上不需要 */ }
console.log('已安装 pre-push 钩子。卸载：node tools/install-pre-push.mjs --remove');
