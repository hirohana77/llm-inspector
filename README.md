# LLM Inspector

零依赖本地 LLM 透明反向代理 + 结构化观察器，专为学习各家 coding-agent harness（`opencode`、`Claude Code`、`Codex` 等）的提示词、工具定义、缓存断点与执行链路设计。

## 启动

```bash
cp config.example.json config.json
# 按需修改 config.json 中的 defaultUpstream 和 upstreams
npm start
```

- **Web 观察台**：`http://127.0.0.1:8787/_inspector`
- **默认代理地址**：`http://127.0.0.1:8787/v1`（转发到 `config.json` 中的 `defaultUpstream`）
- **多上游路由**：`/u/<alias>/v1/...`（在 `config.json` 的 `upstreams` 中配置）

## 已支持协议与解析内容
- Anthropic `/v1/messages`
- OpenAI `/v1/chat/completions`
- OpenAI `/v1/responses`
- 自动拆分：`System Prompt`、`Tools Schema`、`Messages`（标注 `cache_control` 断点）、`Thinking`、`Response`、`Tool Calls`、`SSE 流分片时间线`、`Headers & Raw JSON`
- 完整记录保存于 `data/records/*.json`（重启不丢失）
- 自动兼容 `HTTPS_PROXY` / `NO_PROXY`
