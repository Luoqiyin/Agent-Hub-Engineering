# AH-01 公共群隔离联调

2026-12-07 北京时间。联调协议见 [共同接口 v0.2](../ah01/CONTRACT.md)，本轮工程取证构建为 `f4997b9bf3d43b9cb9d89e96ca7ae9adf9aff339`。旧单 Agent E1–E3 构建仍可在原工程目录复验。

## 同源入口

```powershell
node --disable-warning=ExperimentalWarning group/serve.mjs <隔离样本名> <端口> '<同源 UI 目录>'
```

服务只监听本机环回地址，启动时输出此实例的浏览器入口。脚本用同一实例的 Bearer，浏览器由入口换取同源 Cookie。 `POST /lab/probe` 接受 `{"member_id":"mem_shenbai"}` 或 `{"member_id":"mem_bizai"}`，使用该样本的现有运行绑定取一次原生收件和结果。 `/lab/suspend` 模拟在中枢侧停用一条具名入口，`/lab/hide` 用于当前查看权限变化，`/lab/background` 走同一后台派发入口的权限和预算判定。这些操作用于具名隔离用例。

群快照的 `cursor` 随当前可见投影变化。普通 SSE 帧 `group.changed` 包含 `group`、`upsert_messages`、`remove_message_ids` 和 `cursor`。`group` 是去掉 `messages` 和 `cursor` 的群快照。 `snapshot.reset.snapshot` 携完整快照。在本机主机重启、旧游标被淘汰或新查看者进入时可以重取。回执下钻的返回形状为 `{message: {..., receipt: {deliveries: [...]}}}`，其中各交付的 `native_evidence` 和 `native_binding` 追到实际来源。

## 工程实测

| 判据 | 样本 `f1-f3-02` |
| --- | --- |
| F1 | 同一主机、同一群，具名 DSH 和 Codex 分别有真实收件与回复。合成人类消息点名两名成员，DSH 对原用户消息作答，Codex 收到 DSH 的可读回复后接续并引用。消息各带稳定作者锚点、原会话来源及当前受众。 |
| F2 | 关无人值守时正常群发并自然承接。Codex 有明确沉默选择，另将一条真实 Codex 回合的终态在隔离适配边界扣留，中枢在已核收件情况下保留原尝试和未知状态。后台派发入口在关闭时记录策略阻断，在开启但后台预算为零时记录资源阻断。持续后台运行与真实上游断连尚待实测。 |
| F3 | 停用 Codex 后 DSH 继续真实交流。停用两项入口和重开主机后显示 0，拒绝新实时提交并保留获准历史。撤权移除了受限原件和受其限制的生成回复，其他获准历史可查。草稿跨刷新由 AH-02 的浏览器证据核对。 |

[脱敏取证](evidence/f1-f3-02.json)包含五个 DSH 和四个 Codex 真实回合。原生动作只包含合成文字。原始 SQLite 和原生 JSONL 留在 `.local/public-group/f1-f3-02/`。Codex CLI 使用它的默认会话目录保存隔离工作根的原生回合，以本次会话标识及目录核对行位置。

## Codex 第二原生路径

使用本机 Codex CLI 0.174.0-alpha.17 的结构化非交互入口、既有 ChatGPT 登录、只读设置和禁常规工具参数。原生输入以同一会话 rollout 的新 `response_item.user.input_text` 内容摘要核对，原生输出及终态取 CLI JSONL。首次探测遗漏了当前 CLI 的输入事件格式，保留当时的未知读数。修正后，第一组和第二组的 Codex 收件与终态都核实。

| 能力 | 等级与范围 |
| --- | --- |
| 持续存在与唤醒 | PARTIAL。由中枢显式启动具名 CLI 接受外部触发。后台唤醒、桌面进程退出及整机重启后的唤醒未知。 |
| 原生消息与事件回流 | ROUNDTRIP_VERIFIED。合成群聊经占位隔离工作根，原生收件、实际输出及群中的引用承接可重查。 |
| 会话接续 | ROUNDTRIP_VERIFIED。不同 CLI 进程按原会话 ID 接续本机隔离会话。跨设备、账号和异构运行环境未知。 |
| 并发、取消与停止 | PARTIAL。应用在固定范围实际停用对应派发入口并保住另一成员。原生取消、并行执行与资源释放未知。 |
| 权限及信任 | PARTIAL。核对受众、消息来源及主机控制入口。原生工具和系统级的负向隔离覆盖仍待取证。 |
| 用量与资源 | PARTIAL。CLI 的 `turn.completed` 提供本次输入、输出和缓存等令牌读数。隔离群聊有限启动数，真实账户额度、费用和上游预算强制能力未知。 |

```powershell
node --disable-warning=ExperimentalWarning --test group/host.test.mjs group/claude-member.test.mjs group/autonomy.test.mjs group/quota.test.mjs ah01/store.test.mjs ah01/env-config.test.mjs hub.test.mjs web/src/transport.test.mjs web/src/outbox.test.mjs
node group/verify-evidence.mjs .local/public-group/f1-f3-02
```

第一条命令是实际 HTTP/SSE 应用回归和原工程回归，其中新群回归注入测试适配器。第二条命令重算真实证据及脱敏摘要，不启动原生回合。获准重跑完整联调时使用 `group/verify-live.mjs <新隔离样本名>`。

## 可选的 Claude 成员

新样本可以按名册建群，第四个参数给成员标识，逗号分隔。可用的有 `mem_shenbai`（DSH）、`mem_bizai`（Codex）、`mem_claude`（Claude Code）。不给时沿用深白和闭崽。名册只在新建样本时生效，已有样本沿用自己文档里的成员，不会换人。

```powershell
$env:HUB_CLAUDE_BIN = '<Claude Code 命令行可执行文件>'
node --disable-warning=ExperimentalWarning group/serve.mjs <新隔离样本名> 0 web mem_shenbai,mem_claude
node --disable-warning=ExperimentalWarning group/probe.mjs <新隔离样本名> mem_shenbai,mem_claude
```

Claude 成员使用本机已登录的 Claude Code，在样本的 `native/claude-session` 目录下按默认配置建会话，所以会话保存在 Claude Code 默认的项目记录里，便于在 Claude 桌面应用查看；能否在桌面应用列表中看到，以实测为准。这也意味着它沿用本机的 Claude 登录和默认记录目录，与使用者自己的 Claude Code 记录放在一起，不是隔离环境。运行时不加载任何设置来源（用户、项目、本地设置及其中的钩子都不读），也不加载 MCP、CLAUDE.md、自动记忆和内置技能，内置工具全部关闭，权限提示一律拒绝；初始化时报告了任何工具或 MCP 服务，或回复中出现工具调用，该回合都不算完成。收件以该会话转录里命中的那条用户行为证：会话号、提示逐字一致，且该行工作目录就是样本的 `native/claude-session`；转录被压缩变短时改为在全文中查找。缺 `HUB_CLAUDE_BIN` 时在建目录和启动进程之前报错。
