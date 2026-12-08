# AH-03 公共群验收入口

在整合仓 `<整合仓目录>` 运行。原 H 组来自 AH-03 `61533ae1c2174a7b73f6930882b7c8915934aa38`，其中的测试字典用于定位判据。实际请求字段以 [v0.2 契约](../ah01/CONTRACT.md) 为准。

## 实际 HTTP 与 SSE

```powershell
node --disable-warning=ExperimentalWarning group/verify-ah03.mjs
```

该入口启动实际同源 HTTP 服务，监听 `127.0.0.1` 的临时端口。每次生成自己的 Bearer 和临时 SQLite，原生输入输出由测试适配器提供。JSON 结果包含断言范围。进程退出时关闭监听并清理自己的临时目录。可独立重跑，无新增模型回合。

| 场景 | 实际断言 |
| --- | --- |
| H-01、H-02 | 快照身份、可用数、减损、控制和游标；历史中的独立请求按发送先后保留。 |
| H-03、H-11 | 授权时可读证据。缺 Bearer、撤权与未知对象的证据响应等价。撤权移除引用，独立的有权历史保留。 |
| H-04 | `no_change`、`group.changed`、`snapshot.reset`。SSE 发回 `Last-Event-ID` 对应变更，无法继续的旧游标取得完整快照。 |
| H-05 | 未授权控制请求 404，获准控制生效，重开仍读到同一值。 |
| H-06、H-07 | 首次 POST 为 201，等价重送为 200 且保留原消息和尝试，异义同号为 409。同文独立提交分别办理。 |
| H-08 HTTP 部分 | 零名可用返回 `409 no_live_member`，历史没有新登记。 |
| H-09 `pending`（中间态） | 注入适配器故意不给终态：派发已登记，投递停在 `pending`（`delivery_state=dispatched`、`native_evidence=null`、`reply_message_id=null`、尝试已预留、带 `observed_at`）；放行终态后再读转 `replied`，且沿同一 `attempt_id`。**来源：注入回归。** 此块位于重开 host 之前，因启动时会把遗留 `pending` 转 `unknown_outcome`。 |

[本次 HTTP 读数](evidence/ah03-http.json)中的 `OTHER_EVIDENCE` 项可沿[联调读数](INTEGRATION.md)检查本机草稿及原生场景。**H-09 的 `pending` 已由上表最后一行在本入口 PASS（注入回归）；其余五态（`replied`、`legitimate_silence`、`unknown_outcome`、`unreachable`、`blocked_by_policy`）仍按 `f1-f3-02` 的具名原生证据核。** H-10 的每项前提按 `f1-f3-02` 的 `native_evidence.completed` / `exit` / `evidence_held_in_lab` 与 `reason` 核对。H-12 等待 V11 完整 A/C 接口，保留 SKIP。

## 手动隔离鉴权

```powershell
node --disable-warning=ExperimentalWarning group/serve.mjs ah03-manual-01 <端口> web
```

运行对象为本机独立样本。浏览器使用该进程输出的 `/lab/open?key=...` 本机入口，跳转后由 `HttpOnly`、`SameSite=Strict` Cookie 鉴权。脚本把同一实例入口的 `key` 作为 `Authorization: Bearer <key>` 发送到 `http://127.0.0.1:<端口>/api/v1/public-group`。缺鉴权的 API 返回 404。启动服务只打开本机入口。真实原生探测须显式调用 `POST /lab/probe`，发送群消息须显式提交到 `/messages`。

## 分别复核两条原生证据

- **单原生 DSH**。工程执行基线 `3a788193`，先用 Work 已获准的 `e1-e3` 隔离副本运行 `node --disable-warning=ExperimentalWarning ah01/verify.mjs <e1-e3 副本路径>`。四个真实回合、原会话、SQLite 写入及产物 SHA-256 可重算。[单路径脱敏证据](../ah01/evidence/e1-e3.json)
- **第二原生 Codex**。取实际样本 `<第二原生隔离样本目录>/.local/public-group/f1-f3-02`，运行 `node --disable-warning=ExperimentalWarning group/verify-evidence.mjs <f1-f3-02 路径>`。本机具名 Codex rollout 输入、原生终态、同会话回复和群 SQLite 可回查。该样本有四个 Codex 和五个 DSH 真实回合，Codex 的一条群聊终态在隔离边界扣留。[第二路径脱敏证据](evidence/f1-f3-02.json)

这两条复核命令只重查现存证据。真实样本判定范围见[原生取证说明](README.md)。
