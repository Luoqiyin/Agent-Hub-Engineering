# AH-01 首批工程取证

2026-12-07 北京时间 · `ah-01/native-roundtrip`。方案依据 `719f9d7d406db3a7df42248af9a5ac226f8e814b`，交接 `7070c92b62edccb6adb1b27d3ac7f41c61ebd858` 的 13、14，工程起点 `1a459e37e5035042609b91afc898464053a3426b`。[共同接口](CONTRACT.md)和[实施计划](PLAN.md)供 AH-02、AH-03 对接。

## E1–E3 实际读数

| 项目 | 本次结果 | 证据范围 |
| --- | --- | --- |
| E1 | 单原生工程样本已取证。具名隔离成员明确接责，随后在同一原生会话完成合成盘点文本。中枢实际写入一条 SQLite 产物并交回，重开仍可核原会话、原生事件序号、原尝试和产物。 | Agent 完成内容任务。SQLite 事务是中枢唯一受控业务写入，Markdown 文件是可复验导出。内容与摘要通过技术检查，适用独立复核待安排。 |
| E2 | 同一请求在真实接入前后重投仍保留同一动作。原生收件后断开中枢与本地 worker 的 IPC，新数据库连接仍读到 `UNKNOWN_OUTCOME`。重开从原 worker 的持久凭证取得同一尝试，正常样本最终只有一次产物写入。 | 精确覆盖本地 IPC、原生进程继续运行、凭证最终落盘的情况。仅恢复连通、上游失联、进程或主机崩溃、无法回查原对象的真实负例待补。 |
| E3 | 正例在有效许可下实际落盘；另一项真实同类任务已进入原生回合后撤回目标写权限。原生回合继续并交回晚到输出，原尝试记录保留，SQLite 写入点拒绝，产物为零。之前的合法产物仍可读。 | 新派发阻断、授权恢复但版本变化、独立对象继续写入、受众存在性均有本地自动测试。真实原生回合停止、Web/桌面/系统隔离、外部写回点及其版本冲突未知。 |

四个原生回合均退出 0，原生接收事件及 completed 输出和 SQLite 行逐项匹配。运行样本 `e1-e3` 的受信任入口使用本机操作者和单一隔离 DSH 成员，原生会话按两个样本分开。受控配置为 Windows 同一主机、Node 24.22.3、DSH 0.2.2-rc.5 新建 headless profile、既有本机订阅代理路由 `opencode2 / deepseek-v4.1-flash`。两份现存配置文件仅用于读取既有路由和凭据引用，所发任务只有合成文本。每个试验目录最多四次显式登记的原生启动，未取得上游用量、费用或硬额度读数。

正常两次回合使用 `45336d1b6a99875fa47d3775be3953aa0b0847c6`。首次协调进程在 IPC 脱离后等待子进程 `close`，出现未解决的顶层 await 并退出。原 worker 已落盘，随后通过 `recover` 复验同一尝试，无额外模型回合。改为等待 `exit` 并修正续接目录后，`f1b2db67b1e34f87d38eaa561c7f4f0d5060352d` 办理撤权样本，完成整组读取和报告。

## 六项能力护照

| N02 §7.3 能力 | N05 等级 | 本次可核范围 |
| --- | --- | --- |
| 持续存在与唤醒 | PARTIAL | 显式启动隔离 DSH 进程投递，第二次进程启动后接回同会话。后台唤醒、桌面退出与主机重启未知。 |
| 原生消息与事件回流 | ROUNDTRIP_VERIFIED | 限本机 DSH headless 合成任务。取到了 prompt 摘要匹配的原生输入、原生终态和实际输出，以及同一尝试的目标侧处置。 |
| 会话接续 | ROUNDTRIP_VERIFIED | 限该隔离 profile 中 CLI 进程退出后按原生会话引用接回。两份样本各自核同一原生会话。跨主机、跨账户或更换执行体未知。 |
| 并发、取消与停止 | PARTIAL | 观察本地 worker 脱离 IPC 后继续；应用写入点能挡已撤许可的晚到回执。原生取消、真实停止和在途释放未知。 |
| 权限及信任 | PARTIAL | 使用隔离 profile、禁常规工具、read-only 预设。实际验证 SQLite 对已撤权限的拒绝。更强的操作系统隔离及敏感资源拒绝未知。 |
| 用量与资源 | PARTIAL | 试验启动配额为本机 SQLite 的四次原生预约，并观察四个真实成功回合。上游计量、账户额度限制和实际费用未知。 |

Codex CLI 0.174.0-alpha.17 为本机探测候选。其当前版本的真实往返未在本轮执行。双原生公共群、0/1/2 可用体验、独立验收和版本放行另有验收条件。

## 重查和复现

```powershell
node --disable-warning=ExperimentalWarning --test ah01/store.test.mjs ah01/env-config.test.mjs hub.test.mjs
node --disable-warning=ExperimentalWarning ah01/pilot.mjs status e1-e3
node --disable-warning=ExperimentalWarning ah01/verify.mjs .local/ah01/e1-e3
```

## 启动 DSH 原生路径所需的环境变量

本仓是公开仓，不内置任何本机路径。走 DSH 原生回合时必须先设两项，缺任一项会在**启动模型回合之前**报错并列出缺的变量名：

```powershell
$env:HUB_DSH_MODULES = '<DSH 的 @deepseek-ai 模块目录>'   # dsh-base、dsh-credentials-local、dsh/lib/bin.js 都在这里
$env:HUB_DSH_SOURCE  = '<DSH 源目录>'                     # 下含 profiles/desktop/cordis.patch.yml 与 .credentials.yaml
```

校验只在 `dshRuntime`（真正启动 DSH 时）触发，模块顶层不抛错：Codex 第二原生入口与离线 `verify` / `status` / `recover` 在未配置 DSH 时仍可正常工作。`ah01/pilot.mjs` 会在预留账本尝试之前先查这两项，避免缺配置留下要靠 `recover` 处理的待核尝试；它 fork 的 worker 继承父进程的这两项，不再剥离。

**教训：去掉一个配置项的默认值之前，要沿它的整条传递链查一遍——读取、过滤、剥离、fork——不能只看定义处。**
本仓踩过一次：「默认值」遮住了上游主动破坏（`ah01/pilot.mjs` 每回合把 `HUB_DSH_MODULES`/`HUB_DSH_SOURCE` 删掉再 fork worker），只改 `native.mjs` 时用户配了也没用。
这条链现在由 `ah01/env-config.test.mjs` 固定住（零模型）：传递、缺配置不留待核尝试与半成品、未配置时 Codex 路径与离线命令仍可用。

`recover e1-e3` 只采集已有原尝试凭证。需要获准的全新实机样本时使用 `run <新名称>`，同名发现未知时先用 `status` 和 `recover` 查原证据。`continue <现有名称>` 明确续办尚未登记的阶段，已登记且未核清的回合保持未知。原始 SQLite、原生 JSONL、回执和本机报告留在工程 `.local/ah01/e1-e3/`，通过离线校验脚本可重建[脱敏读数](evidence/e1-e3.json)。[合成 Markdown 产物](evidence/inventory.md)保留原字节。

AH-03 可拿这一构建复核原证据、接状态回归，并补 E2/E3 真实缺口。AH-02 可使用接口草案继续准备群消息和权限投影，整合时用 F1–F3 的真实链路核验。
