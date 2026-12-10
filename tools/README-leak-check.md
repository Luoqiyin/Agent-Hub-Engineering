# 公开仓泄露自动检查

两个 GitHub 仓库都是公开的：提交里不能有本机路径、会话 ID、端口、凭据或私人资料。
这个工具把「推送前手动扫一遍」变成机械检查。

**不依赖第三方包**，只用 Node 内置模块（需要 Node ≥ 18）。

## 怎么跑

```bash
node tools/leak-check.mjs --staged                    # 查暂存区
node tools/leak-check.mjs --range origin/main..HEAD   # 查一段提交（含提交说明）
node tools/leak-check.mjs --all                       # 查整个仓库
node tools/leak-check.mjs --all --update-baseline     # 重定存量基线（慎用，见下）
```

退出码：`0` 通过；`1` 有新增命中；`2` 用法错误。

**输出只有「文件 + 行号 + 规则名」，不回显命中原文。**

## 查什么

通用规则（随仓库提交，见 `leak-check.mjs` 的 `GENERIC_RULES`）：

| 规则 | 抓什么 |
|---|---|
| `win-user-path` / `win-doc-settings-path` | Windows 用户目录形式的绝对路径 |
| `posix-home-path` | macOS / Linux 的家目录路径 |
| `loopback-port` | 本机回环地址带端口 |
| `session-id` / `uuid` | 看起来像会话 ID 或 UUID 的字符串 |
| `email` | 邮箱（只放行提交说明里 AI 协作署名用的公开地址 `noreply@anthropic.com`） |
| `api-key-sk` / `bearer-token` | `sk-` 开头的密钥、Bearer 令牌 |

私有规则（**不入库**）：`.local/leak-patterns.txt`，一行一条纯文本片段，`#` 开头是注释。
账号名、本机用户名这类具体字符串放这里。文件不存在时只查通用规则，并提示一句。

`.local/` 已在 `.gitignore` 里。

## 存量基线

`tools/leak-baseline.json` 记着仓库里**已经有**的命中（只记文件、行号、规则名，不记原文）。

规则是**存量只许减少，不许增加**：同一文件同一规则的数量比基线多，就判为新增并失败；
比基线少则提示减少了多少，通过。

**不要把基线当成消音器**：确认是误报就先改规则，再 `--update-baseline`。
直接把基线放大等于把漏洞记成常态。

## 推送前钩子（可选）

```bash
node tools/install-pre-push.mjs            # 装
node tools/install-pre-push.mjs --remove   # 卸
```

装好后每次 `git push` 前跑 `--range origin/main..HEAD`，有新增命中就拦住这次推送。
**默认不装**，由使用者自己决定；已存在别人的 `pre-push` 钩子时本脚本不覆盖。

## 回归

```bash
node --test tools/leak-check.test.mjs
```

覆盖：各类规则的命中、干净文本不命中、**报错只给行号不给原文**、私有规则缺失时的降级、
私有规则命中、基线的「减少通过」与「增加失败」。样例一律是合成字符串。
