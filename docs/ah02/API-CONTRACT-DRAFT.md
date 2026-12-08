# AH-02 · 唯一公共群前端最小接口契约草案（供 Codex / Work 对齐）

> **状态**：接口需求草案 v0.1（由 Gemini 依 `N03/N04/N06/N08/N19/N20` 及 `14 §二` 提出，待工程 Codex 结合 AH-01 实际后端架构评审与定稿，经 Work 协调跨组同步）
> **原则**：只约定前端需要消费的**最小产品事实、状态分层与操作语义**，不限制 Codex 的底层语言、数据库表结构、传输协议实现（HTTP+SSE / WebSocket / 本地 IPC 桥均可）。前端 `web/src/transport.js` 已通过 `HubTransport` 抽象接口解耦，后端就绪后仅需对接 `HttpHubTransport`。

---

## 1. 前端消费的 6 项核心能力清单

| 编号 | 能力 | 对应正式条款 / 验收 | 是否首期必需 |
|---|---|---|---|
| `C1` | 获取唯一公共群快照（空间信息、成员身份与实时接入状态、降级等级 `0/1/2`） | `N04`, `N06 §2`, `N19 V24`, `F1/F3` | **必需** |
| `C2` | 拉取当前有权公共群历史消息（含真实作者、受众、引用、分级回执、沉默/未知记录） | `N06 §3`, `N20 V04`, `F1/F3` | **必需** |
| `C3` | 提交人类群消息（支持 `@点名`、引用 `reply_to_message_id`、客户端幂等键 `client_request_id`） | `N06 §3–4`, `N10 V09`, `F1/F2` | **必需** |
| `C4` | 增量事件流（新消息、回执层级推进、成员在线/不可达变更、有据沉默、结果未知、后台派生拦截事件） | `N03 §4.6`, `N08 §2–3`, `N19 V25`, `F2` | **必需** |
| `C5` | 查询单条消息/原尝试的核验详情（按需下钻：`attempt_id`、原生会话映射、各成员投递/结果依据） | `N05 §4`, `N10 §6.1`, `E1/E2` | **必需** |
| `C6` | 最小控制动作（切换无人值守开关、单次记录 `N20 3B` 简报已读/跳过、可选主机草稿读写） | `N08 §2.2`, `N20 §4.1 3B`, `N17 §3.1` | 无人值守开关必需；其余可渐进 |

---

## 2. 最小数据语义模型（建议字段）

### 2.1 成员身份与连接状态（`MemberSnapshot`）

> 严格遵守 `N04` 与 `N05 §4`：稳定身份锚点（`member_id`）与原生运行承载（`native_binding`）分离；不可用时绝不报在线。

```json
{
  "member_id": "mem_shenbai",
  "display_name": "深白",
  "kind": "native_agent",
  "role_label": "辅助研发与持续运营",
  "native_binding": {
    "platform": "dsh",
    "platform_label": "DSH 原生",
    "native_session_id": "dsh_sess_demo_01",
    "evidence_level": "SIMULATED"
  },
  "availability": "available",
  "availability_reason": "原生会话连通（模拟样本）",
  "last_observed_at": "2026-12-07T00:35:00+08:00"
}
```

- `kind`: `"human" | "native_agent"`
- `availability`: `"available" | "unreachable" | "degraded" | "unknown"`
- `evidence_level`: `"ROUNDTRIP_VERIFIED" | "DETECTED" | "DOCUMENTED" | "UNKNOWN" | "SIMULATED"`（前端据此诚实渲染，绝不把 `SIMULATED` 或 `DETECTED` 渲染成已实证在线）

### 2.2 公共群与降级摘要（`PublicGroupSnapshot`）

```json
{
  "group_id": "public_group_main",
  "title": "唯一公共群",
  "host_id": "host_local_primary",
  "data_mode": "mock",
  "available_native_count": 2,
  "required_native_for_v1": 2,
  "readiness_level": "ready_multi",
  "unattended_proactive_enabled": false,
  "authority_version": 12,
  "members": []
}
```

- `readiness_level`:
  - `"ready_multi"`: `>= 2` 名身份独立且真实接入的原生 Agent 可用；
  - `"degraded_single"`: 仅 `1` 名可用（前端明示多成员未达标，不阻断该成员合法交流）；
  - `"degraded_zero"`: `0` 名可用（前端禁用实时发送、明示实时互动不可用，但保持有权历史与本机草稿可用）。

### 2.3 消息与分段回执（`GroupMessage`）

```json
{
  "message_id": "msg_1001",
  "client_request_id": "req_human_01",
  "group_id": "public_group_main",
  "created_at": "2026-12-07T00:36:12+08:00",
  "author": {
    "member_id": "mem_jia",
    "display_name": "甲",
    "kind": "human",
    "platform_label": "本机人类入口"
  },
  "audience": {
    "scope": "public_group",
    "label": "唯一公共群（全体有权成员）",
    "mentioned_member_ids": ["mem_shenbai"],
    "visible_member_ids": ["mem_jia", "mem_shenbai", "mem_bizai"]
  },
  "reply_to": {
    "message_id": "msg_1000",
    "author_name": "闭崽",
    "excerpt": "先把单 Agent 本地任务闭环跑通..."
  },
  "natural_followup_of_message_id": null,
  "body": "@深白 顺便帮我看一下这两条边界测试用例。",
  "visibility_state": "visible",
  "receipt": {
    "host_status": "accepted",
    "host_accepted_at": "2026-12-07T00:36:12+08:00",
    "authority_version": 12,
    "deliveries": [
      {
        "member_id": "mem_shenbai",
        "attempt_id": "att_1001_sb",
        "delivery_state": "replied",
        "outcome_kind": "replied",
        "reply_message_id": "msg_1002",
        "reason": "原生会话已接收并生成回复",
        "observed_at": "2026-12-07T00:36:14+08:00"
      },
      {
        "member_id": "mem_bizai",
        "attempt_id": "att_1001_bz",
        "delivery_state": "delivered",
        "outcome_kind": "legitimate_silence",
        "reply_message_id": null,
        "reason": "本轮已被点名给深白，闭崽确认已阅后保持安静",
        "observed_at": "2026-12-07T00:36:15+08:00"
      }
    ]
  },
  "guard_events": []
}
```

**关键枚举区分（`outcome_kind` 绝不混用）**：
- `"pending"`：原生已送达或投递中，等待可核结果；
- `"replied"`：该成员产生了真实回复（关联 `reply_message_id`）；
- `"legitimate_silence"`：**有据沉默**（成员真实收到/评估后合法选择不发言，须附 `reason` 与 `observed_at`）；
- `"unknown_outcome"`：**结果未知**（通道超时、进程失联或回执缺失；须保留 `attempt_id` 供后续核查，前端绝不自动重发，也不伪装成沉默）；
- `"unreachable"`：提交时该成员已不可达，未送达其原生会话；
- `"blocked_by_policy"`：因现行权限/预算/后台派生边界被拦截（用于 `F2` 可核证据展示，不影响正常群聊）。

**权限变化隔离（`visibility_state`）**：
- `"visible"`：当前有权可见；
- `"redacted_revoked"`：权限撤销后受限材料已隔离（仅给最小脱敏占位说明，不泄露原受限正文，不连坐隐藏其他合法消息）。

---

## 3. 建议 HTTP + SSE 最小端点草案（供 Codex 调整）

| 方法与路径 | 用途 | 备注 |
|---|---|---|
| `GET /api/v1/public-group` | 读取 `PublicGroupSnapshot` 与最近有权历史消息 | 支持 `?limit=50&before=<msg_id>` |
| `POST /api/v1/public-group/messages` | 提交人类消息（`client_request_id`、`body`、`mentioned_member_ids`、`reply_to_message_id`） | 同 `client_request_id` 幂等返回原主机受理记录，绝不重复派发；`0/2` 降级态返回 `409` 或明确状态说明 |
| `GET /api/v1/public-group/messages/:id/evidence` | 按需下钻单条消息的完整 `attempt_id`、分段回执与边界拦截记录 | 仅在用户点击「依据」时调用，平时低打扰 |
| `PATCH /api/v1/public-group/controls` | 切换 `unattended_proactive_enabled`（无人值守开关）等合法控制项 | 必须返回实际生效状态；关闭无人值守不得阻断同群自然接话 |
| `GET /api/v1/public-group/events`（SSE） | 实时推送 `message.created`、`delivery.updated`、`member.availability`、`guard.triggered` | 断流时前端保留原状态并标「连接待恢复」，不清空历史与本机草稿 |

---

## 4. 本机草稿与主机草稿的分界（对位 `G-03 / F8`）

1. **本阶段前端默认先实现「本机草稿」**（按 `group_id` 存入 `localStorage`），自动防丢且提供显式「仅存草稿」动作，刷新页面或遇到 `0/2` 离线降级均保留原文与引用对象。
2. **绝不自动发送旧草稿**：哪怕从 `0/2` 恢复到 `2/2`，也只把草稿保留在输入框中并提示「已有本机草稿，请确认后发送」。
3. 若后续接入在线主机草稿（`PUT /api/v1/public-group/draft`），前端将严格区分 `local_draft` 与 `host_draft` 两个徽章，离线草稿重连时绝不静默覆盖主机草稿。

---

## 5. 与 AH-01 工程接口草案（`ah-01/native-roundtrip`）对照与仍缺可观察证据

依据 Work 同步的工程 Codex 草案（`m-aed0b5cb2fe0`）：
- **已完全对齐的核心语义**：
  - `memberId` 与 `platform`、`sessionRef`、`bindingRevision` 分离（前端按 `memberId` 呈现稳定身份，原生入口显示 `platform` / `sessionRef` / `bindingRevision`）；
  - `requestId` 关联同一请求去重，`actionId` / `attemptId` 用于实核，原生回合及证据另留引用；
  - 六层分离记录：**中枢登记 → 原生收件 → 明确接责 → 实际作用 → 交回 → 复核**；
  - 连接状态与原尝试结果分开；读模型按当前受众过滤对象及其存在性；作者/说话者与承载平台分开。
- **前端围绕 `F1–F3` 场景仍需 AH-01 补充的可观察证据（供 Codex 定型时纳入）**：
  1. **`F1` 群聊自然承接、点名与引用**：消息读模型需带明确受众范围、`mentionedMemberIds`、`replyToMessageId`（及有权摘要）以及自然承接关联（如 `followupOfMessageId` 或同轮关联），用于区分回复人类与成员间自然承接。
  2. **`F2` 有据沉默 vs 结果未知**：普通群聊非任务轮次中，成员收件并合法选择安静时不走“接责/交回”链，需有独立可核结果态（`legitimate_silence` + 原因/依据 + 观测时点），与 `unknown_outcome`（保留 `attemptId`）和 `unreachable` 彻底区分。
  3. **`F2` 无人值守开关与后台派生拦截**：需暴露 `unattendedProactiveEnabled` 实际生效读数，及后台持续派生被权限/预算入口拦截的最小可核事件（时点、依据、受影响范围），证明正常群聊未被连坐。
  4. **`F3` 0/1/2 可用成员与真实证据等级**：除连接状态外，每名原生 Agent 需暴露可核证据等级（如 `ROUNDTRIP_VERIFIED` / `DETECTED` / `UNKNOWN` / `SIMULATED`）与最后观测时点，以及群级 `0/1/2` 减损读数，防前端把进程存在误绘成“原生在线”。
  5. **`F3` 历史续接与撤权隔离**：需明确区分“无权受众连存在性也不泄露”与“本机有权用户看到的单条材料撤权隔离态”，并附 `authorityVersion` 与稳定分页游标，确保不连坐隐藏其余获准历史、不自动派发本机草稿。
  6. **增量推送与双层断连区分**：提供增量更新机制（SSE / WebSocket / 游标轮询由 Codex 定），明确区分「前端↔中枢推送断连」与「中枢↔原生 Agent 不可达」。
