# LLM Inspector

零依赖本地 LLM **透明反向代理 + 结构化观察器**，专为学习与调试各家 coding-agent harness（`opencode`、`Claude Code`、`Codex`、WorkBuddy 等）的提示词设计、工具定义、`cache_control` 缓存断点、上下文演进与 ReAct 执行循环而打造。

> 纯 Node.js 内置模块 + 单页 HTML（零 npm 运行时依赖），原样透传不改写请求与响应字节，数据全存本地磁盘。

---

## 实机截图

### 1. 任务时间轴 & 交互式复现（浅色模式）
按 `Session → Task → Request` 三级树状展开，点击任意 Task 进入垂直时间轴与复现模式：不同环节（`USER` / `LLM #i` / `THINK` / `TOOL` / `RESULT` / `ANSWER`）通过**图标 + 边框造型 + 缩进 + 方向标签**五重区分；右侧粘性检查器同步展示**本阶段作用 / 输入 / 输出**以及紧凑的 **`dsh-context` 上下文洞察微型看板**。

![Task Timeline and Replay (Light Mode)](docs/screenshots/task-timeline-light.png)

### 2. 单次请求结构化解析 & 上下文组成（浅色模式）
点进任意 Request 可查看 8 项核心指标卡（状态码、TTFT、总耗时、Token 用量、Cache Read/Write、`cache_control` 断点、`stop_reason`、`stream`）、**上下文组成（Context Composition）**分段占比条、请求参数与 Thinking 预览。

![Request Detail Overview and Context Composition (Light Mode)](docs/screenshots/request-overview-light.png)

### 3. Messages 结构化视图 & 缓存断点（深色模式）
内置 **`浅色 / 深色 / 跟随系统`** 三档主题切换，完整拆解 `user` / `assistant` / `thinking` / `tool_use` / `tool_result` 消息块，并高亮标注每一处 **`cache_control`** 断点。

![Messages Structured View (Dark Mode)](docs/screenshots/messages-dark.png)

---

## 核心功能

- **零改写透明流式反代**
  - 自动兼容 `HTTPS_PROXY` / `HTTP_PROXY` / `NO_PROXY`（内置 `CONNECT` 隧道）；
  - 实时透传并记录每个 SSE 流式分片的到达时间偏移与首字延迟（TTFT）；
  - 自动识别 **Anthropic `/v1/messages`**、**OpenAI `/v1/chat/completions`** 与 **OpenAI `/v1/responses`**。
- **三级层级树状视图（`Session → Task → Request`）**
  - 自动读取 `x-opencode-session-id` / `x-opencode-session` / `x-session-id` 归类 **Session**（其他 harness 自动按首条 user 消息聚合）；
  - 自动读取 W3C `traceparent` 归类 **Task**（其他 harness 按最新 user 指令聚合）；
  - 支持 `树状 / 列表` 切换、实时搜索、协议筛选、隐藏非对话探测请求以及侧边栏折叠。
- **任务时间轴 & 交互式复现（Replay）**
  - 一键 **`▶ 复现` / `⏸ 暂停`**、**`⏮ 上一步` / `⏭ 下一步`**、**`重置`**、**`0.5x / 1x / 2x`** 倍速播放；
  - 自动从下一轮 `messages` 中匹配回填 `tool_result`，还原完整的 `TOOL → RESULT` 配对；
  - 右侧粘性检查器实时显示本阶段**作用 / 输入 / 输出**（均支持一键复制）。
- **上下文洞察（借鉴 `dsh-context`）**
  - **Context Composition**：中英文混合估算 Token，拆解 `System` / `Tools` / `User` / `Assistant` / `Thinking` / `Tool Calls` / `Tool Results` 占比；
  - **Context Evolution**：Session / Task 视图提供 SVG 堆叠演进柱状图，点击柱子直达对应请求；
  - **自动漂移与压缩检测**：对比相邻请求哈希，自动标出 **`Sys 变化`**、**`Tools 变化`**、**`压缩/剪枝`** 与 **`+N tok / +N msg`** 增量。
- **7-Tab 请求详情解析器**
  - `总览` / `System` / `Tools`（支持搜索与折叠）/ `Messages` / `响应与思考` / `SSE 流` / `Raw / Headers`。
- **外部抓包接入 & 热重启**
  - 提供 `POST /_inspector/api/ingest` 接口，方便 `mitmproxy` 等外部抓包工具实时推入记录（附 [adapters/mitm_export.py](adapters/mitm_export.py) 示例，见 [adapters/README.md](adapters/README.md)）；
  - Web UI 左上角内置 **`↻` 一键热重启**按钮，修改 `server.mjs` 或 `config.json` 后直接刷新。

---

## 快速开始

### 1. 配置与启动

```bash
git clone https://github.com/hirohana77/llm-inspector.git
cd llm-inspector
cp config.example.json config.json
# 按需修改 config.json 中的 defaultUpstream 和 upstreams
npm start
```

- **Web 观察台**：`http://127.0.0.1:8787/_inspector`
- **默认代理地址**：`http://127.0.0.1:8787/v1`（转发至 `config.json` 的 `defaultUpstream`）
- **多上游路由**：`http://127.0.0.1:8787/u/<alias>/v1/...`（对应 `config.json` 中的 `upstreams`）

> 环境变量也可覆盖配置：`PORT`、`HOST`、`UPSTREAM`。

### 2. 接入示例（以 `opencode` 为例）

在 `~/.config/opencode/opencode.jsonc` 中将对应 provider 的 `baseURL` 指向本地代理：

```jsonc
{
  "provider": {
    "custom": {
      "npm": "@ai-sdk/anthropic",
      "options": {
        "baseURL": "http://127.0.0.1:8787/v1",
        "apiKey": "your-api-key"
      },
      "models": {
        "your-model-id": { "name": "your-model-id" }
      }
    }
  }
}
```

### 3. 通过外部工具推送（如 `mitmproxy`）

详见 [adapters/README.md](adapters/README.md)，可配合 `adapters/mitm_export.py` 将桌面端应用的内置模型流量推送至 `http://127.0.0.1:8787/_inspector/api/ingest`。

---

## 目录结构

```text
llm-inspector/
├── server.mjs               # 零依赖反向代理、协议解析、SSE 广播与持久化 API
├── public/index.html        # 单页 Web 观察台（浅/深/跟随系统主题 + 时间轴复现 + SVG 演进图）
├── adapters/
│   ├── mitm_export.py       # mitmproxy → /_inspector/api/ingest 推送脚本
│   └── README.md            # 外部抓包接入指南
├── config.example.json      # 配置模板（复制为 config.json 使用，已加入 .gitignore）
├── docs/screenshots/        # 实机截图（脱敏演示数据）
└── package.json
```

## 内置 API 一览

| 方法与路径 | 说明 |
| :--- | :--- |
| `GET /_inspector` | 打开 Web 观察台界面 |
| `GET /_inspector/api/config` | 查看监听地址、上游与记录总数 |
| `GET /_inspector/api/records` | 获取全部请求摘要列表 |
| `GET /_inspector/api/records/:id` | 获取单条完整记录 |
| `DELETE /_inspector/api/records` | 清空全部记录 |
| `DELETE /_inspector/api/records/:id` | 删除单条记录 |
| `GET /_inspector/api/events` | SSE 实时推送流 |
| `POST /_inspector/api/ingest` | 接收外部抓包工具推送的请求/响应 |
| `POST /_inspector/api/restart` | 热重启服务并重载 `server.mjs` / `config.json` |

## 致谢与设计灵感

- 界面风格与会话/任务层级灵感：[deepseek-ai/deepseek-harness](https://github.com/deepseek-ai/deepseek-harness)
- 上下文组成与演进洞察灵感：[bowenliang123/dsh-context](https://github.com/bowenliang123/dsh-context)
- 请求详情结构化解析灵感：[lbjlaq/Antigravity-Manager](https://github.com/lbjlaq/Antigravity-Manager)
