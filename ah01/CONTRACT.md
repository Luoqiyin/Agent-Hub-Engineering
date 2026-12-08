# AH-01 共同接口草案 v0.2

依据方案 `719f9d7d406db3a7df42248af9a5ac226f8e814b`、交接 `7070c92b62edccb6adb1b27d3ac7f41c61ebd858`、AH-02 `70a3eae` §5 和 AH-03 `d389a0a146b27523967f6d1b5614f95ea64cb08c`。单 Agent 工作验证入口见 [AH-01 E1–E3](README.md)。

## 共同业务语义

- 稳定成员标识是 `member_id`。历史作者沿该标识归属，原 `platform`、`session_ref` 和 `binding_revision` 随原回执保留。历史消息、引用、收据和增量重放均重核当前受众资格。面向无权者的结果与对象不存在一致。有权核查面可以追溯历史及权限变化。
- 一个 `client_request_id` 对应一个已登记请求和当时的语义，可沿一个或多个 `action_id` 查有据的 `attempt_id`。等价重送复用原登记及原动作。异义同号在派发点返回 `409 request_conflict`。同文的独立请求各自登记。队列、离线时点和字面散列只是可能的内部数据。
- 合法重试须复核现权、原作用与重复风险、目标及依赖版本、具名原生能力和安全证据，并明确登记新的尝试。本轮群聊入口只支持原登记的重读。换版、换权限或换绑定后，历史证据仍指向原尝试，当前作用重新检验。
- 中枢受理、原生收件、回流、工作接责、实际作用、交回、复核分别有来源。群聊的 `legitimate_silence` 需要可核的原生收件与明确选择及其观测时点。超时、暂无终态及失联用 pending 或 unknown 表达。原生连通和中枢推送的连接分别读。
- N20 V11 的 A 要求适用、获准且可执行的原尝试核查，或有明确可执行的复查安排。仅重连不能转换。C 需要具名核查边界、实际检查、限制、时点与重开条件。仍有获准可执行复查时不得称 C，范围不足则保留待确认。

## AH-02/AH-03 本机调用面

同源基址为 `/api/v1/public-group`，字段沿用 AH-02 的 snake_case。登录后浏览器从同源 Cookie 获权，脚本带服务启动时本机发放的 Bearer。无权端统一返回 `404 {"error":"not_found"}`。

| 端点 | 返回与断言 |
| --- | --- |
| `GET /`（相对基址） | `group_id`、模式、成员及能力证据、可用人数、减损级别、控制状态、当前有权 `messages` 和不透明 `cursor`。 |
| `GET /messages` | 当前获准历史 `{messages,cursor}`，按当前试验有界日志的稳定先后返回。 |
| `POST /messages` | 接受 `client_request_id`、`body`、`mentioned_member_ids`、`reply_to_message_id`。返回 `{ok,message,deduplicated}`，其中 `message.receipt.deliveries` 是当下投影。零名可用的新提交为 `409 no_live_member`，前端保留草稿。 |
| `GET /messages/:id/evidence` | 有权时取消息及分段证据，含尝试、原生会话及来源。无权对象和未知 ID 同样返回 404。 |
| `GET /changes?after=<cursor>`、`GET /events` | `no_change`、`group.changed` 或 `snapshot.reset`。变化帧以 `group`、`upsert_messages`、`remove_message_ids` 携当前群属性、变化消息及应从本地移除的消息 ID；连接丢失或游标过期后可用重置帧或快照。SSE 以普通 message 帧发送，支持 Last-Event-ID。变化与重置帧带 `from_cursor`，客户端只应用与当前快照游标接续的帧，收据响应只确认提交，当前可见消息以最新历史投影为准。 |
| `PATCH /controls` | 写入并返回实际生效的 `unattended_proactive_enabled`。本机草稿由 AH-02 保管。 |

提交样本如下。前端在重送同一次提交时保持 ID 稳定。

```json
{"client_request_id":"lab-test-01","body":"@深白 我们把银杉库清册先分哪两项？","mentioned_member_ids":["mem_shenbai"],"reply_to_message_id":null}
```

消息的 `author.member_id` 保持稳定，原生历史来源在 `author.native_origin` 和核验端点。 `audience.visible_member_ids` 提供有权读者。引用和 `natural_followup_of_message_id` 只在两端当前均可读时出现。 `receipt.deliveries` 分开表达 `pending`、`replied`、`legitimate_silence`、`unknown_outcome`、`unreachable`、`blocked_by_policy`。本机草稿只随显式发送动作提交。

## AH-03 接口对照

| 样本 | 断言入口 |
| --- | --- |
| E1-A1 | 在原 AH-01 样本执行 `node ah01/verify.mjs .local/ah01/e1-e3`，逐项核本机 SQLite、具名原生 JSONL 与产物。F1-D1 另跑双原生群。 |
| E2-B1/B2 | 重送同一请求与同文独立请求，查 `POST /messages` 返回的消息和动作，并从获准历史核登记条数。 |
| E2-B3/B4/B5 | 原工作试验查 SQLite 初始未知与晚到原证。群聊尚未提供 V11 完整 A/C 结论接口，保持按具名路径核验。 |
| E2-B6、E3-C2 | 对照 E1–E3 原尝试和撤权事件，用 `ah01/store.test.mjs` 复核换版。本机持久回执按当前权限投影。 |
| F1–F3 | 按快照、消息证据、增量、实际控制入口和 AH-02 本机草稿验证。后台预算和原生能力另取真实运行层读数。 |
