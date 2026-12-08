# 公共群前后端整合

整合分支 `ah-01/public-group-joint` 使用 AH-02 前端 `ab348622a6160ec2e4d255a18f0d2f9e76d686b2` 和 AH-01 公共群后端。联调修正了实际增量帧和证据响应的解包、撤权后的引用与草稿表现。前端草稿存正文和引用定位，摘要从当前有权群记录取得。

```powershell
node --disable-warning=ExperimentalWarning group/serve.mjs <隔离样本名> <端口> web
node --disable-warning=ExperimentalWarning --test group/host.test.mjs group/claude-member.test.mjs group/autonomy.test.mjs group/quota.test.mjs ah01/store.test.mjs ah01/env-config.test.mjs hub.test.mjs web/src/transport.test.mjs web/src/outbox.test.mjs web/src/mentions.test.mjs
```

通过启动命令给出的本机地址进入页面，选择「v0.2 同源接驳」。原生成员在本次主机的真实探测前显示为未知，命令和接口详见 [公共群取证说明](README.md)。浏览器的证据面接受实际中枢投影。

## 联验读数

- `joint-live-02` 在 `2f7b366` 上用 Chrome Headless 做真实浏览器联试。一次显式用户提交后，DSH 与 Codex 在同群真实回话，SSE 分别显示回复，第二条引用第一条。撤销原文可见资格后，受限原文、由它生成的回复及草稿引用摘要同时移除，用户撰写的草稿正文保留。达到零名可用时刷新，草稿原样恢复。浏览器全过程到主机 `/messages` 的 POST 只有一次。[浏览器读数](evidence/joint-live-02.json)
- 后端 `f1-f3-02` 验真实沉默、故障注入未知、后台权限和零预算、2→1→0、重启和有权历史。整合工作树独立 Chrome 复验使用同一试验库副本，在 0 名可用时读取了四条已保留的有权历史，本机草稿跨刷新可查。[后端原生取证](evidence/f1-f3-02.json)
- 深白的独立回执为 AH-03 本机提交 `e09022b`，对第二组做了原生证据离线重算和样本核验。运行时终态扣留是隔离故障注入，真实上游失联、实际原生取消、持续后台预算和发布放行另有取证要求。

已有获准环境可用以下入口重现，使用一次新样本。该命令会启动两个探测和两个真实群聊回合，Chrome 使用隔离配置。

```powershell
node --disable-warning=ExperimentalWarning group/browser-check.mjs <新隔离样本名>
```

## 增量顺序复验

整合提交 `1a5f27ffb8e2d823a8f6c7ca6a63aa332e3bea27` 合入 Gemini 同源接驳 `e6e7016`。实际 HTTP 增量帧经过前端合并后，新增消息先显示，撤权后从当前缓存删除，证据端返回与未知对象相同的 404。已用延迟轮询、晚到提交回执和旧基线 SSE 补测，更新游标后不会被旧投影覆盖。Chrome 用原始样本的隔离副本复验有权历史、撤权后草稿引用清理、正文刷新恢复，全程零模型回合。此前双原生实测仍对应 `joint-live-02`。

## AH-02 草稿引用合入

合入 Gemini `c1c2b4564ee225ce5feb8f426c3424352529ff8d`（含 `f34054f`、`fb74bed`）。两侧都已改为本机草稿只存引用标识，冲突按以下取舍解决：

- `draft-store.js` 取 AH-02 版本，读写都只保留 `message_id`。
- `app.js` 保留 AH-02 的快照核验函数，引用条仍按整合侧做法，每次从当前有权快照取作者和摘要。服务不可用或原文已移除时不显示内存里的旧摘要。
- `transport.test.mjs` 合并两组用例，原 6 项与 AH-02 的 3 项同在一个文件。

复验结果：上方 Node 回归 16/16 通过，`group/verify-ah03.mjs` 仍为 PASS 4、OTHER_EVIDENCE 1、SKIP 1，`web/test_v02_synthetic_server.py --check` 通过。均为注入回归与实际本机 HTTP，零模型回合。

合并后浏览器复验使用 `f1-f3-02` 的隔离副本，在应用内浏览器以 v0.2 同源接驳打开，处于 0 名可用。选择引用后引用条从当前快照显示作者与摘要，本机草稿只存 `message_id`；刷新后引用和正文恢复。经 `/lab/hide` 撤销被引用原文的可见资格后，SSE 移除原文，引用条和本机引用标识同时清理，草稿正文保留；再次刷新结果不变。控制台无错误，副本原生记录前后一致，零模型回合。属于真实浏览器自动化，不是真人操作。

## 真人体验前的界面修复

合入猪咪狸 `aff6d4a9def1ec118cda1809a0b14838251e90bc`，修复体验观察中的 P0-1、P0-2、P1-1、P1-2、P1-3 和 P2-1：窄窗抽屉可关闭且不遮顶栏，点名胶囊与正文同步，默认界面不显示工程术语（收进默认折叠的「工程详情」），0 名可用时用白话说明且不出现 409，证据面板显示可读字段并可展开完整原始数据。`transport.js`、`draft-store.js` 未改。

合并后回归：Node 19/19（含 `ah01/env-config.test.mjs`），`group/verify-ah03.mjs` 为 PASS 5、OTHER_EVIDENCE 1、SKIP 1，本机路径检索为零。总控非作者抽查使用 `f1-f3-02` 的隔离副本，0 名可用：初屏无 409 与工程术语；点名胶囊插入、移除与手打点亮一致，受众条回显已点名对象；引用条显示且草稿只存引用标识；900 宽度下抽屉位于顶栏下方，收起按钮可点，Esc 可关闭。属于真实浏览器自动化，零模型回合。
