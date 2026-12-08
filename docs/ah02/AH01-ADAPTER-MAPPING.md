# AH-02 × AH-01 契约配接与实证范围对照

> **AH-01 依据**：分支 `ah-01/native-roundtrip`，提交 `3a788193305950479f92c9b41e51b3323f173ded`，契约 `ah01/CONTRACT.md`（Blob `583e26b5769c023571475abb91b653c374d01199`），脱敏实证读数 `ah01/evidence/e1-e3.json`。
> **AH-02 位置**：分支 `feat/ah02-public-group-ui`，核心适配文件 `web/src/transport.js`。

---

## 1. 真实单成员配接读数（来自 `e1-e3.json`，只读映射）

前端已通过 `Ah01ReadOnlyTransport`（配合 `web/serve.py` 的 `/api/ah01/e1-e3` 只读桥接）直接消费 AH-01 真实脱敏读数，并在顶部提供独立模式切换（**绝不与模拟样本混淆**）：

| 维度 | `e1-e3.json` 真实读数 | 前端严格映射表现 |
|---|---|---|
| 运行环境 | Windows 同一主机 · Node `v24.22.3` · DSH `0.2.2-rc.5` headless · `opencode2 / deepseek-v4.1-flash` | 展示真实环境与 `sourceCommit: 3a788193` |
| 单原生实证成员 | `ah01-isolated-dsh`（原生收发与会话接续 `ROUNDTRIP_VERIFIED`；唤醒/停止/权限/用量 `PARTIAL`） | 顶栏标为 **`1/2 单成员实证 · 双成员待验`**（暖琥珀降级态，绝不报双成员达标） |
| 第二原生候选 | `Codex CLI 0.174.0-alpha.17`（仅本机探测 `DETECTED`，未跑真实往返） | 诚实标为 **`待验 / 未知`（`DETECTED`）**，绝不给在线绿灯 |
| 正例（E1/E2） | `actionId: 89191b9c-013a-4bce-b430-f74571ef6a86`，2 次尝试（`accept` `nativeSeq=8`、`produce` `nativeSeq=21`），13 条真实 UTC 回执（含 IPC `observation_disconnected` 后由同一尝试收回并提交 `effect_committed`、`artifactSha256: 853dc8ef…`、`technical_check: passed`） | 完整展示全部 13 条时间戳回执与 `attemptId / sessionSha256 / artifactSha256` |
| 反例（E3） | `actionId: 80b99781-b4c2-42db-ac29-6a213f20a521`，2 次尝试，12 条真实 UTC 回执（`observation_disconnected` → `scope_changed` `grantRevision=2` → 晚到 `native_output` 保留 → `effect_blocked` 于 `artifact_transaction`） | 明确渲染 **受控写入点真实拦截（E3）** 与晚到原尝试记录，不伪造原生进程停止 |
| 无权读者存在性保护 | `ah01/store.mjs` `read(requestId, viewerId)` 对无权读者直接返回 `null` | `web/src/transport.js` `filterMessagesForViewer` 与 `S5` 同步执行：切换至无权读者时，受限消息与指向它的引用均彻底消失，零占位符、零计数泄露 |

---

## 2. 严格实证边界与双成员待验范围

在 `AH-01 真实单成员实证` 模式下，前端遵守「**只按实证呈现有据沉默、原生可用和拦截**」，明确标出以下未覆盖/待验范围（绝不自动补造）：

1. **双原生同群与自然承接（`F1`）待验**：第二原生（Codex CLI 或其他合格原生 Agent）尚未完成真实往返取证。
2. **有据沉默（`F2` `legitimate_silence`）未取证**：`e1-e3.json` 为单成员任务样本，不含群聊有据沉默事件；真实模式中不渲染任何模拟沉默标签。
3. **公共群实时 HTTP/SSE 接口与生产认证待集成**：AH-01 当前为本机 CLI；`web/src/transport.js` 中的 `HttpHubTransport` 已按 `CONTRACT.md` 逻辑字段预置（`requestId / actorId / spaceId / mentions / replyTo / viewerId`），待 Codex 公布服务端接口后直接联调。
4. **桌面悬浮窗（`REQ-f8m4`）**：是否与首期公共群主界面同期交付仍留甲决定。
5. **非原作者独立验收**：待真实双成员联通后另行安排。

---

## 3. 公共群契约 v0.2（`ce183f13` / Blob `cd621b7c`）接驳清单

前端 `web/src/transport.js` 中的 `PublicGroupHttpTransport` 及 `web/src/app.js` / `web/src/draft-store.js` 已按固定提交 `ce183f137c80cb76236c6841bf9814edd4f05feb` 的 `ah01/CONTRACT.md` v0.2 全部接驳到位：

| v0.2 契约要求 | 前端落位文件与行为 |
|---|---|
| 基址 `/api/v1/public-group` + `snake_case` | `PublicGroupHttpTransport` 全部端点与请求/响应体统一使用 `snake_case` |
| 浏览器同源 Cookie 鉴权，**前端无 Bearer** | 所有 `fetch` 使用 `credentials: 'same-origin'`，`EventSource` 使用 `{ withCredentials: true }`；`web/src/` 零 Bearer 凭据 |
| `GET /` 与 `GET /messages` | `fetchSnapshot()` / `fetchMessages()` 按当前有权快照重建，保留不透明 `cursor`；同源服务未就位时明示「级别未知」，绝不假报在线 |
| `POST /messages` 与 `client_request_id` 稳定复送 | 仅在显式点击「发送」时提交；`LocalDraftStore` 持久化 `pendingClientRequestId`，同一次发送重试复用同一 ID，改动草稿内容后自动重置防 `409 request_conflict`；收到 `409 no_live_member` 原样保留草稿 |
| `GET /messages/:id/evidence` | 点击「依据」按需下钻；收到 `404 {"error":"not_found"}` 统一返回 `null`，无权与不存在不可辨 |
| `GET /changes?after=` 与 `GET /events`（SSE） | 支持 `no_change`、`group.changed`（含 `removed_message_ids` 移除并剥离悬空 `reply_to` / `natural_followup_of_message_id`）及 `snapshot.reset` 重建；`stream_status` 与原生可用状态分开呈现 |
| `PATCH /controls` | 仅按服务端返回的实际 `unattended_proactive_enabled` 更新开关状态 |
| 模拟入口与真实入口隔离 | 顶栏保留「模拟样本 S1–S5」「AH-01 单成员实证 (3a788193)」「v0.2 同源接驳」三态显式标识，互不混淆 |
