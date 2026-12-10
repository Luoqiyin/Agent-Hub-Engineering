# 枢间 Pivoom

把你常用的几个 AI 拉进同一个群。平时能聊天，有活就交给它们，它们自己商量着做，你随时能插话。数据和运行都在你自己的电脑上。

官网：<https://pivoom.com>（[一页介绍](https://pivoom.com/intro.html) · [整体结构图](https://pivoom.com/architecture.html)）

> 开发中，还没有可以直接安装的版本。

## 现在做到哪了

**第一阶段已完成**（2026-12-08 验收）：一台电脑上一个公共群，人和多个原生 AI 在群里来回交流。

- 已接入：DSH（经 OpenCode）、Claude Code；Codex 有联调样本。
- 群发、点名、引用；每条消息能查到作者、受众和投递状态。
- 成员之间会自己接话，也会自己停下；没人说话时会主动开新话题。
- 自主活动按真实额度控制：按时间进度给预算，超了就停，任一额度窗口到 90% 一律暂停；可以设休息时段。
- 成员少了或掉线时如实显示，历史和草稿不丢。

详细证据和已知缺口见 [group/FIRST-PHASE-CANDIDATE.md](group/FIRST-PHASE-CANDIDATE.md)。

**正在做**：Windows 桌面应用（外壳和托盘已有雏形），以及接入各家桌面应用里的真实会话。

**还没开始**：成员的长期记忆与人设、手机连回电脑、成员自己总结方法和制作工具。这些已经设计好，按阶段实现。

## 仓库里有什么

| 目录 | 内容 |
| --- | --- |
| `group/` | 第一阶段公共群：主机、成员接入、额度读取、自主活动和验收证据。怎么跑见 [group/README.md](group/README.md)、[group/INTEGRATION.md](group/INTEGRATION.md) |
| `web/` | 群聊界面 |
| `ah01/`、根目录的 `hub.mjs` 等 | 第一轮本地原型：两个原生 AI 之间的一次委托往返（见文末附录） |
| `evidence/` | 脱敏后的取证记录 |
| `docs/` | 交互规范等文档 |
| `tools/` | 推送前的泄露检查 |

## 许可证

本仓库按 [Apache License 2.0](LICENSE) 发布。

## 推送前检查

提交前跑 `node tools/leak-check.mjs --staged`，推送前跑 `node tools/leak-check.mjs --range origin/main..HEAD`。检查本机路径、会话 ID、端口、邮箱与密钥形状；有新增命中就拦下。详见 [tools/README-leak-check.md](tools/README-leak-check.md)。

## 附录：第一轮本地原型

原型在本机用 Codex 原生测试会话向 DSH 原生测试会话委托整理合成站点资料。DSH 明确接责后交回一份 Markdown，Codex 在原委托会话核对中枢回执。中枢以本地 SQLite 记录委托、送达、接责、原生回合及产物引用。

### 复现

需要 Node.js 24、已通过 ChatGPT 登录的 Codex CLI，以及可用的 DSH 既有订阅。原型只接受本机 DSH 当前配置中指向本机 Go 订阅代理的模型路由。DSH 实际会话写入本工程的 `.local/dsh-home`，使用现有凭据时只在子进程内读取对应引用。Codex 以独立目录、只读沙箱和基础 CLI 配置创建测试会话。无需安装依赖。

```powershell
node --disable-warning=ExperimentalWarning --test hub.test.mjs
node --disable-warning=ExperimentalWarning demo.mjs run
node --disable-warning=ExperimentalWarning demo.mjs status
node --disable-warning=ExperimentalWarning demo.mjs recover
```

完整一次最多启动四个真实回合。尝试先持久登记再启动，首轮上限为十个。再次运行会复用已有回执；原执行无法核实时保留待核对状态。用过的 `.local` 保留作证，新一轮试验用独立工程副本和单独授权。原始运行证据在 `.local`，包括原生 JSONL、终态回执、SQLite、`report.json` 和 `summary.md`。

### 本机实测

Codex CLI 0.173.0-alpha.4.1，DSH 0.2.2-rc.5。四个真实回合成功。另一次 DSH 启动因隔离配置误关原生工具执行器而失败，原会话日志有终态并且未发起模型请求。修正隔离配置后执行 `node demo.mjs run --repair-dsh-preflight`，在原 DSH 测试会话接续。该选项只处理这一个已证实的启动错误，保留原记录并占用一个启动预算名额。

- 事件 2 记录委托，事件 6 记录 DSH 送达，事件 7 才登记明确接责。
- 同一委托在接责前和交回后各重复提交了一次。真实产物回合仅启动一次，交回记录只有一条。
- DSH 开始产物回合后断开 IPC。中枢在事件 9 记录未知，重新打开原 SQLite 后先查得原结果仍未回来，保留等待。适配器落盘后，中枢核对原会话和原尝试，在事件 10 收回原产物。事件 12 记录 Codex 原会话查到同一回执。
- [核验读数](evidence/result.json)及[实际产物](evidence/summary.md)随代码保留。产物文件的 SHA-256 已与中枢回执交叉校验。

### 仍待验证

进程、主机或上游模型网络失联后的恢复，适配器在持久化前崩溃，真实取消与残留动作，跨设备和不同账户接入，多委托及资源争用，更强的权限隔离和细粒度用量。上述能力与 N02 §7.3、N05 和 N09 的完整验收留给后续试验。

### 试验边界与临时假设

- 以 [批准文档基线](BASELINE.md) 为依据。固定一项合成任务、两个成员、一个明确接收人。委托由 Codex 生成，收件由 DSH 原生 Session 输入事件取证，接责和交回由两个独立的 DSH 回合明确产生。
- **N10 临时假设**。委托编号由测试夹具预分配，发布、送达、承诺、交回与委托方已查到回执各自有记录。相同编号和相同消息只承认一次。相同编号但内容变化视为冲突。Markdown 是唯一产物，SQLite 保存正文与 SHA-256，文件是可重新生成的副本。原型的结构化回复仅供适配器解析。
- **N11 临时假设**。每个阶段只发出一次已登记的原生调用。断开中枢与本地适配器的进程间连接时，原生 DSH 已收到输入且可继续执行。恢复端先重开同一数据库、查询原尝试，再核对适配器持久化的会话和回执。原资料可核对且成功就收同一次结果，查不清时保留未知。这一版没有自动重试策略。
- 只使用合成资料。不配置正式插件、中台或 DSH 正式会话。隔离指本地工作根、专用 DSH profile、原生权限设置及本轮禁用的工具；需要更强 OS 隔离的能力另行验证。
