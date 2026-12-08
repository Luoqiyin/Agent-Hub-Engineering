# AH-02 · 唯一公共群可运行前端原型（隔离目录）

> **分支**：`feat/ah02-public-group-ui`（起点 `1a459e37e5035042609b91afc898464053a3426b`，保留原有 REF-121 原型文件与 `evidence/` 不动）
> **数据声明**：当前默认运行 `MockHubTransport`（明显标记的本地模拟样本），**仅用于验证界面、文案、交互与降级状态呈现，不代表真实原生 Agent 接入或产品验收通过**。

## 一键运行

无需安装 npm 依赖，任意 Python 3 或静态文件服务器均可直接运行：

```powershell
# 方式 1：使用内置无缓存预览脚本（推荐）
python web/serve.py --port <端口>

# 方式 2：使用标准库静态服务
python -m http.server <端口> --directory web
```

随后在浏览器打开 `http://127.0.0.1:<端口>/`。

## 文件结构

- `index.html`：唯一公共群主界面结构
- `styles/tokens.css` & `styles/app.css`：低打扰浅色纸墨视觉规范与响应式布局
- `src/types.js`：状态枚举与降级计算（与 `docs/ah02/API-CONTRACT-DRAFT.md` 对齐）
- `src/draft-store.js`：本机草稿持久化（`localStorage`，跨刷新/切场景保留，绝不自动派发）
- `src/mock-scenarios.js`：对应 `F1–F3` 的 5 个一键验收模拟场景（`S1`–`S5`）
- `src/transport.js`：`MockHubTransport`（完整模拟引擎）与 `HttpHubTransport`（对接 Codex AH-01 真实接口骨架）
- `src/app.js`：主界面交互控制器（发送、点名、引用与跳转、分段回执下钻、0/1/2 降级、N20 3B 一次性可跳过简报）

## 相关文档

- [交互方案与未覆盖项](../docs/ah02/INTERACTION-SPEC.md)
- [给 Codex / Work 的最小接口契约草案](../docs/ah02/API-CONTRACT-DRAFT.md)
