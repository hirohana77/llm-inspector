import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const CONFIG_PATH = path.join(__dirname, 'config.json');
const DATA_DIR = path.join(__dirname, 'data', 'records');
const PUBLIC_DIR = path.join(__dirname, 'public');

fs.mkdirSync(DATA_DIR, { recursive: true });

function loadConfig() {
  const defaults = {
    port: 8787,
    host: '127.0.0.1',
    defaultUpstream: 'https://api.anthropic.com',
    upstreams: {},
  };
  let fileCfg = {};
  if (fs.existsSync(CONFIG_PATH)) {
    try {
      fileCfg = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    } catch (e) {
      console.error('[inspector] Failed to parse config.json:', e.message);
    }
  }
  return {
    ...defaults,
    ...fileCfg,
    port: Number(process.env.PORT || fileCfg.port || defaults.port),
    host: process.env.HOST || fileCfg.host || defaults.host,
    defaultUpstream: process.env.UPSTREAM || fileCfg.defaultUpstream || defaults.defaultUpstream,
  };
}

const config = loadConfig();

// ─── Proxy helper (supports HTTP(S)_PROXY & NO_PROXY) ────────────────────────
function shouldBypassProxy(hostname) {
  const noProxy = process.env.NO_PROXY || process.env.no_proxy || '';
  if (!noProxy) return false;
  const host = hostname.toLowerCase();
  return noProxy
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean)
    .some((entry) => {
      if (entry === '*') return true;
      if (entry.startsWith('.')) return host === entry.slice(1) || host.endsWith(entry);
      return host === entry || host.endsWith(`.${entry}`);
    });
}

function getProxyUrl(protocol) {
  if (protocol === 'https:') {
    return process.env.HTTPS_PROXY || process.env.https_proxy || process.env.ALL_PROXY || process.env.all_proxy || '';
  }
  return process.env.HTTP_PROXY || process.env.http_proxy || process.env.ALL_PROXY || process.env.all_proxy || '';
}

function openTunnel(proxyUrl, targetHost, targetPort) {
  return new Promise((resolve, reject) => {
    const p = new URL(proxyUrl);
    const req = http.request({
      host: p.hostname,
      port: p.port || 80,
      method: 'CONNECT',
      path: `${targetHost}:${targetPort}`,
      headers: { Host: `${targetHost}:${targetPort}` },
    });
    req.on('connect', (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        reject(new Error(`Proxy CONNECT failed with HTTP ${res.statusCode}`));
        return;
      }
      resolve(socket);
    });
    req.on('error', reject);
    req.end();
  });
}

async function sendUpstreamRequest(targetUrl, method, headers, bodyBuf) {
  const u = new URL(targetUrl);
  const isHttps = u.protocol === 'https:';
  const port = u.port ? Number(u.port) : isHttps ? 443 : 80;
  const proxyUrl = shouldBypassProxy(u.hostname) ? '' : getProxyUrl(u.protocol);

  const reqOpts = {
    protocol: u.protocol,
    hostname: u.hostname,
    port,
    path: u.pathname + u.search,
    method,
    headers: { ...headers },
  };

  if (proxyUrl && isHttps) {
    const socket = await openTunnel(proxyUrl, u.hostname, port);
    const tlsSocket = tls.connect({
      socket,
      servername: u.hostname,
    });
    reqOpts.createConnection = () => tlsSocket;
    return new Promise((resolve, reject) => {
      const req = https.request(reqOpts, resolve);
      req.on('error', reject);
      if (bodyBuf && bodyBuf.length > 0) req.write(bodyBuf);
      req.end();
    });
  }

  if (proxyUrl && !isHttps) {
    const p = new URL(proxyUrl);
    reqOpts.hostname = p.hostname;
    reqOpts.port = p.port || 80;
    reqOpts.path = targetUrl;
    return new Promise((resolve, reject) => {
      const req = http.request(reqOpts, resolve);
      req.on('error', reject);
      if (bodyBuf && bodyBuf.length > 0) req.write(bodyBuf);
      req.end();
    });
  }

  const lib = isHttps ? https : http;
  return new Promise((resolve, reject) => {
    const req = lib.request(reqOpts, resolve);
    req.on('error', reject);
    if (bodyBuf && bodyBuf.length > 0) req.write(bodyBuf);
    req.end();
  });
}

// ─── Storage & SSE live broadcast ────────────────────────────────────────────
const recordIndex = new Map(); // id -> summary
const sseClients = new Set();

function broadcast(event, payload) {
  const frame = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const res of sseClients) {
    try {
      res.write(frame);
    } catch {
      sseClients.delete(res);
    }
  }
}

function extractTextPreview(msg) {
  if (!msg) return '';
  if (typeof msg.content === 'string') return msg.content.trim().replace(/\s+/g, ' ').slice(0, 80);
  if (Array.isArray(msg.content)) {
    for (const blk of msg.content) {
      if (blk && (blk.type === 'text' || blk.type === 'input_text') && blk.text) {
        return String(blk.text).trim().replace(/\s+/g, ' ').slice(0, 80);
      }
    }
  }
  return '';
}

function extractGrouping(rec) {
  const h = rec.requestHeaders || {};
  const protocol = rec.protocol || detectProtocol(rec.path || '');
  const sessionId =
    h['x-opencode-session-id'] ||
    h['x-opencode-session'] ||
    h['x-session-id'] ||
    h['x-session-affinity'] ||
    '';
  const projectId = h['x-opencode-project'] || '';

  // W3C traceparent: 00-<traceId>-<spanId>-<flags>
  let traceId = '';
  let spanId = '';
  const tp = String(h['traceparent'] || '');
  if (tp) {
    const parts = tp.split('-');
    if (parts.length >= 3) {
      traceId = parts[1];
      spanId = parts[2];
    }
  }

  const msgs = rec.parsedRequest?.messages || [];
  let firstUserText = '';
  let lastUserText = '';
  for (const m of msgs) {
    if (m.role === 'user') {
      const txt = extractTextPreview(m);
      if (txt) {
        if (!firstUserText) firstUserText = txt;
        lastUserText = txt;
      }
    }
  }

  const resolvedSessionId =
    sessionId ||
    (protocol === 'models' || protocol === 'other'
      ? `_system_${rec.harness || 'unknown'}`
      : firstUserText
        ? `auto_${crypto.createHash('sha1').update(`${rec.harness}|${firstUserText}`).digest('hex').slice(0, 10)}`
        : `auto_${rec.id}`);

  const resolvedTaskId =
    traceId ||
    (lastUserText
      ? `task_${crypto.createHash('sha1').update(`${resolvedSessionId}|${lastUserText}`).digest('hex').slice(0, 10)}`
      : `task_${rec.id}`);

  return {
    sessionId: resolvedSessionId,
    isExplicitSession: Boolean(sessionId),
    projectId,
    traceId,
    spanId,
    taskId: resolvedTaskId,
    sessionTitle: firstUserText || (protocol === 'models' ? '模型列表 / 探测' : rec.path || 'Untitled Session'),
    taskTitle: lastUserText || firstUserText || rec.path || 'Task',
  };
}

function estimateTokens(str) {
  if (!str) return 0;
  let cjk = 0;
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code >= 0x4e00 && code <= 0x9fff) cjk++;
  }
  const other = str.length - cjk;
  return Math.ceil(cjk * 0.7 + other / 4);
}

function addBlockMetrics(buckets, blk) {
  if (blk == null) return;
  if (typeof blk === 'string') {
    buckets.user += estimateTokens(blk);
    return;
  }
  const t = blk.type || '';
  if (t === 'thinking') {
    buckets.thinking += estimateTokens(blk.thinking || '');
  } else if (t === 'tool_use' || t === 'function_call') {
    buckets.toolCalls += estimateTokens(JSON.stringify(blk.input ?? blk.arguments ?? blk));
  } else if (t === 'tool_result' || t === 'function_call_output') {
    const c = blk.content ?? blk.output ?? '';
    buckets.toolResults += estimateTokens(typeof c === 'string' ? c : JSON.stringify(c));
  } else if (t === 'text' || t === 'input_text' || t === 'output_text') {
    return estimateTokens(blk.text || '');
  } else {
    return estimateTokens(JSON.stringify(blk));
  }
}

function computeComposition(parsedRequest) {
  const b = { system: 0, tools: 0, user: 0, assistant: 0, thinking: 0, toolCalls: 0, toolResults: 0 };
  if (!parsedRequest) return { ...b, total: 0 };
  if (parsedRequest.system?.length) {
    b.system = estimateTokens(JSON.stringify(parsedRequest.system));
  }
  if (parsedRequest.tools?.length) {
    b.tools = estimateTokens(JSON.stringify(parsedRequest.tools));
  }
  for (const m of parsedRequest.messages || []) {
    const role = m.role || '';
    if (typeof m.content === 'string') {
      const tok = estimateTokens(m.content);
      if (role === 'assistant') b.assistant += tok;
      else if (role === 'tool') b.toolResults += tok;
      else b.user += tok;
    } else if (Array.isArray(m.content)) {
      for (const blk of m.content) {
        const textTok = addBlockMetrics(b, blk);
        if (textTok) {
          if (role === 'assistant') b.assistant += textTok;
          else if (role === 'tool') b.toolResults += textTok;
          else b.user += textTok;
        }
      }
    } else if (m.content != null) {
      const tok = estimateTokens(JSON.stringify(m.content));
      if (role === 'assistant') b.assistant += tok;
      else b.user += tok;
    }
    if (Array.isArray(m.tool_calls)) {
      b.toolCalls += estimateTokens(JSON.stringify(m.tool_calls));
    }
  }
  const total = b.system + b.tools + b.user + b.assistant + b.thinking + b.toolCalls + b.toolResults;
  return { ...b, total };
}

function shortHash(obj) {
  if (!obj || (Array.isArray(obj) && obj.length === 0)) return '';
  return crypto.createHash('sha1').update(JSON.stringify(obj)).digest('hex').slice(0, 8);
}

function summarize(rec) {
  const g = extractGrouping(rec);
  const toolCalls = rec.parsedResponse?.toolCalls || [];
  const composition = computeComposition(rec.parsedRequest);
  return {
    id: rec.id,
    createdAt: rec.createdAt,
    upstreamName: rec.upstreamName,
    method: rec.method,
    path: rec.path,
    protocol: rec.protocol,
    harness: rec.harness,
    model: rec.model,
    stream: rec.stream,
    status: rec.status,
    error: rec.error,
    ttftMs: rec.ttftMs,
    totalMs: rec.totalMs,
    inProgress: Boolean(rec.inProgress),
    usage: rec.usage,
    stopReason: rec.parsedResponse?.stopReason || null,
    toolCallNames: toolCalls.map((t) => t.name).filter(Boolean),
    toolCount: rec.parsedRequest?.tools?.length || 0,
    messageCount: rec.parsedRequest?.messages?.length || 0,
    hasSystem: Boolean(rec.parsedRequest?.system?.length),
    cacheBreakpoints: rec.parsedRequest?.cacheBreakpoints || 0,
    composition,
    systemHash: shortHash(rec.parsedRequest?.system),
    toolsHash: shortHash(rec.parsedRequest?.tools),
    sessionId: g.sessionId,
    isExplicitSession: g.isExplicitSession,
    projectId: g.projectId,
    traceId: g.traceId,
    spanId: g.spanId,
    taskId: g.taskId,
    sessionTitle: g.sessionTitle,
    taskTitle: g.taskTitle,
  };
}

function loadIndex() {
  const files = fs.readdirSync(DATA_DIR).filter((f) => f.endsWith('.json'));
  for (const f of files) {
    try {
      const rec = JSON.parse(fs.readFileSync(path.join(DATA_DIR, f), 'utf8'));
      recordIndex.set(rec.id, summarize(rec));
    } catch {
      // ignore corrupted file
    }
  }
}

function saveRecord(rec) {
  const file = path.join(DATA_DIR, `${rec.id}.json`);
  fs.writeFileSync(file, JSON.stringify(rec), 'utf8');
  recordIndex.set(rec.id, summarize(rec));
}

function readRecord(id) {
  if (!/^[a-zA-Z0-9_-]+$/.test(id)) return null;
  const file = path.join(DATA_DIR, `${id}.json`);
  if (!fs.existsSync(file)) return null;
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

loadIndex();

// ─── Protocol parsing ────────────────────────────────────────────────────────
function detectProtocol(reqPath) {
  const p = reqPath.split('?')[0];
  if (p.endsWith('/messages')) return 'anthropic-messages';
  if (p.endsWith('/chat/completions')) return 'openai-chat';
  if (p.endsWith('/responses')) return 'openai-responses';
  if (p.endsWith('/models')) return 'models';
  return 'other';
}

function detectHarness(headers) {
  const ua = String(headers['user-agent'] || '').toLowerCase();
  if (ua.includes('opencode')) return 'opencode';
  if (ua.includes('claude')) return 'claude-code';
  if (ua.includes('codex')) return 'codex';
  if (ua.includes('cursor')) return 'cursor';
  if (ua.includes('ai-sdk') || ua.includes('anthropic-typescript')) return 'ai-sdk';
  if (headers['x-stainless-lang'] || headers['anthropic-beta']) return 'anthropic-sdk';
  if (ua.includes('curl')) return 'curl';
  return ua ? ua.split('/')[0].slice(0, 24) : 'unknown';
}

function countCacheControls(obj) {
  let count = 0;
  function walk(v) {
    if (!v || typeof v !== 'object') return;
    if (Array.isArray(v)) {
      for (const item of v) walk(item);
      return;
    }
    if (v.cache_control) count += 1;
    for (const key of Object.keys(v)) {
      if (key !== 'cache_control') walk(v[key]);
    }
  }
  walk(obj);
  return count;
}

function parseRequest(protocol, reqJson) {
  if (!reqJson || typeof reqJson !== 'object') return null;

  const out = {
    system: [],
    tools: [],
    messages: [],
    params: {},
    cacheBreakpoints: countCacheControls(reqJson),
  };

  for (const k of ['model', 'stream', 'max_tokens', 'max_completion_tokens', 'max_output_tokens', 'temperature', 'top_p', 'thinking', 'effort', 'reasoning', 'reasoning_effort', 'tool_choice', 'metadata']) {
    if (reqJson[k] !== undefined) out.params[k] = reqJson[k];
  }

  if (protocol === 'anthropic-messages') {
    if (typeof reqJson.system === 'string') {
      out.system.push({ type: 'text', text: reqJson.system });
    } else if (Array.isArray(reqJson.system)) {
      out.system = reqJson.system;
    }
    if (Array.isArray(reqJson.tools)) out.tools = reqJson.tools;
    if (Array.isArray(reqJson.messages)) out.messages = reqJson.messages;
  } else if (protocol === 'openai-chat') {
    if (Array.isArray(reqJson.tools)) out.tools = reqJson.tools;
    if (Array.isArray(reqJson.messages)) {
      for (const m of reqJson.messages) {
        if (m.role === 'system' || m.role === 'developer') {
          if (typeof m.content === 'string') {
            out.system.push({ type: 'text', role: m.role, text: m.content });
          } else if (Array.isArray(m.content)) {
            for (const part of m.content) out.system.push({ ...part, role: m.role });
          }
        } else {
          out.messages.push(m);
        }
      }
    }
  } else if (protocol === 'openai-responses') {
    if (typeof reqJson.instructions === 'string') {
      out.system.push({ type: 'text', text: reqJson.instructions });
    }
    if (Array.isArray(reqJson.tools)) out.tools = reqJson.tools;
    if (typeof reqJson.input === 'string') {
      out.messages.push({ role: 'user', content: reqJson.input });
    } else if (Array.isArray(reqJson.input)) {
      out.messages = reqJson.input;
    }
  }

  return out;
}

function parseSseEvents(rawText) {
  const events = [];
  const blocks = rawText.split(/\r?\n\r?\n/);
  for (const block of blocks) {
    if (!block.trim()) continue;
    let eventName = '';
    const dataLines = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('event:')) eventName = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
    }
    if (dataLines.length === 0 && !eventName) continue;
    const dataStr = dataLines.join('\n');
    let json = null;
    if (dataStr && dataStr !== '[DONE]') {
      try {
        json = JSON.parse(dataStr);
      } catch {
        // leave null
      }
    }
    events.push({ event: eventName || (json?.type || 'message'), data: dataStr, json });
  }
  return events;
}

function assembleResponse(protocol, rawBody, isSse, chunks) {
  const result = {
    thinking: '',
    text: '',
    toolCalls: [],
    stopReason: null,
    usage: null,
  };

  if (!isSse) {
    let json = null;
    try {
      json = JSON.parse(rawBody);
    } catch {
      return result;
    }
    if (protocol === 'anthropic-messages') {
      result.stopReason = json.stop_reason || null;
      if (json.usage) {
        result.usage = {
          input: json.usage.input_tokens ?? 0,
          output: json.usage.output_tokens ?? 0,
          cacheRead: json.usage.cache_read_input_tokens ?? 0,
          cacheWrite: json.usage.cache_creation_input_tokens ?? 0,
        };
      }
      if (Array.isArray(json.content)) {
        for (const blk of json.content) {
          if (blk.type === 'thinking') result.thinking += blk.thinking || '';
          else if (blk.type === 'text') result.text += blk.text || '';
          else if (blk.type === 'tool_use') result.toolCalls.push({ id: blk.id, name: blk.name, input: blk.input });
        }
      }
    } else if (protocol === 'openai-chat') {
      const choice = json.choices?.[0];
      if (choice) {
        result.stopReason = choice.finish_reason || null;
        const msg = choice.message || {};
        result.text = typeof msg.content === 'string' ? msg.content : '';
        result.thinking = msg.reasoning_content || msg.reasoning || '';
        if (Array.isArray(msg.tool_calls)) {
          result.toolCalls = msg.tool_calls.map((tc) => ({
            id: tc.id,
            name: tc.function?.name,
            input: tc.function?.arguments,
          }));
        }
      }
      if (json.usage) {
        result.usage = {
          input: json.usage.prompt_tokens ?? 0,
          output: json.usage.completion_tokens ?? 0,
          cacheRead: json.usage.prompt_tokens_details?.cached_tokens ?? 0,
          cacheWrite: 0,
        };
      }
    } else if (protocol === 'openai-responses') {
      result.stopReason = json.status || null;
      if (json.usage) {
        result.usage = {
          input: json.usage.input_tokens ?? 0,
          output: json.usage.output_tokens ?? 0,
          cacheRead: json.usage.input_tokens_details?.cached_tokens ?? 0,
          cacheWrite: 0,
        };
      }
      if (Array.isArray(json.output)) {
        for (const item of json.output) {
          if (item.type === 'message' && Array.isArray(item.content)) {
            for (const c of item.content) {
              if (c.type === 'output_text') result.text += c.text || '';
            }
          } else if (item.type === 'function_call') {
            result.toolCalls.push({ id: item.call_id, name: item.name, input: item.arguments });
          } else if (item.type === 'reasoning' && Array.isArray(item.summary)) {
            for (const s of item.summary) result.thinking += s.text || '';
          }
        }
      }
    }
    return result;
  }

  // SSE streaming assembly
  const events = parseSseEvents(rawBody);
  const toolBuffers = new Map();

  for (const ev of events) {
    const j = ev.json;
    if (!j) continue;

    if (protocol === 'anthropic-messages') {
      if (j.type === 'message_start' && j.message?.usage) {
        const u = j.message.usage;
        result.usage = {
          input: u.input_tokens ?? 0,
          output: u.output_tokens ?? 0,
          cacheRead: u.cache_read_input_tokens ?? 0,
          cacheWrite: u.cache_creation_input_tokens ?? 0,
        };
      } else if (j.type === 'content_block_start' && j.content_block?.type === 'tool_use') {
        toolBuffers.set(j.index, {
          id: j.content_block.id,
          name: j.content_block.name,
          raw: '',
        });
      } else if (j.type === 'content_block_delta' && j.delta) {
        if (j.delta.type === 'text_delta') result.text += j.delta.text || '';
        else if (j.delta.type === 'thinking_delta') result.thinking += j.delta.thinking || '';
        else if (j.delta.type === 'input_json_delta') {
          const tb = toolBuffers.get(j.index);
          if (tb) tb.raw += j.delta.partial_json || '';
        }
      } else if (j.type === 'message_delta') {
        if (j.delta?.stop_reason) result.stopReason = j.delta.stop_reason;
        if (j.usage) {
          result.usage = result.usage || { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
          if (j.usage.output_tokens != null) result.usage.output = j.usage.output_tokens;
          if (j.usage.input_tokens != null) result.usage.input = j.usage.input_tokens;
        }
      }
    } else if (protocol === 'openai-chat') {
      const choice = j.choices?.[0];
      if (choice?.delta) {
        const d = choice.delta;
        if (typeof d.content === 'string') result.text += d.content;
        if (typeof d.reasoning_content === 'string') result.thinking += d.reasoning_content;
        if (typeof d.reasoning === 'string') result.thinking += d.reasoning;
        if (Array.isArray(d.tool_calls)) {
          for (const tc of d.tool_calls) {
            const idx = tc.index ?? 0;
            if (!toolBuffers.has(idx)) {
              toolBuffers.set(idx, { id: tc.id || '', name: tc.function?.name || '', raw: '' });
            }
            const tb = toolBuffers.get(idx);
            if (tc.id) tb.id = tc.id;
            if (tc.function?.name) tb.name += tc.function.name;
            if (tc.function?.arguments) tb.raw += tc.function.arguments;
          }
        }
      }
      if (choice?.finish_reason) result.stopReason = choice.finish_reason;
      if (j.usage) {
        result.usage = {
          input: j.usage.prompt_tokens ?? 0,
          output: j.usage.completion_tokens ?? 0,
          cacheRead: j.usage.prompt_tokens_details?.cached_tokens ?? 0,
          cacheWrite: 0,
        };
      }
    } else if (protocol === 'openai-responses') {
      if (j.type === 'response.output_text.delta') result.text += j.delta || '';
      else if (j.type === 'response.reasoning_summary_text.delta') result.thinking += j.delta || '';
      else if (j.type === 'response.completed' && j.response?.usage) {
        const u = j.response.usage;
        result.stopReason = j.response.status || 'completed';
        result.usage = {
          input: u.input_tokens ?? 0,
          output: u.output_tokens ?? 0,
          cacheRead: u.input_tokens_details?.cached_tokens ?? 0,
          cacheWrite: 0,
        };
      }
    }
  }

  for (const [, tb] of [...toolBuffers.entries()].sort((a, b) => a[0] - b[0])) {
    let parsedInput = tb.raw;
    try {
      parsedInput = JSON.parse(tb.raw);
    } catch {
      // keep raw string
    }
    result.toolCalls.push({ id: tb.id, name: tb.name, input: parsedInput });
  }

  return result;
}

function redactHeaders(headers) {
  const out = {};
  for (const [k, v] of Object.entries(headers || {})) {
    if (k.toLowerCase() === 'authorization' && typeof v === 'string') {
      out[k] = v.length > 18 ? `${v.slice(0, 14)}...${v.slice(-4)}` : '***';
    } else if (k.toLowerCase() === 'x-api-key' && typeof v === 'string') {
      out[k] = v.length > 12 ? `${v.slice(0, 8)}...${v.slice(-4)}` : '***';
    } else {
      out[k] = v;
    }
  }
  return out;
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

// ─── Resolve target upstream ─────────────────────────────────────────────────
function resolveUpstream(reqUrl) {
  if (reqUrl.startsWith('/u/')) {
    const rest = reqUrl.slice(3);
    const slash = rest.indexOf('/');
    const alias = slash === -1 ? rest : rest.slice(0, slash);
    const targetPath = slash === -1 ? '/' : rest.slice(slash);
    const base = config.upstreams?.[alias];
    if (base) {
      return { upstreamName: alias, baseUrl: base.replace(/\/+$/, ''), targetPath };
    }
  }
  return {
    upstreamName: Object.entries(config.upstreams || {}).find(([, v]) => v.replace(/\/+$/, '') === config.defaultUpstream.replace(/\/+$/, ''))?.[0] || 'default',
    baseUrl: config.defaultUpstream.replace(/\/+$/, ''),
    targetPath: reqUrl,
  };
}

// ─── HTTP Server ─────────────────────────────────────────────────────────────
const server = http.createServer(async (req, res) => {
  const urlObj = new URL(req.url, `http://${config.host}:${config.port}`);
  const pathname = urlObj.pathname;

  // Ignore browser favicon noise
  if (pathname === '/favicon.ico') {
    res.writeHead(204);
    res.end();
    return;
  }

  // Inspector UI
  if (req.method === 'GET' && (pathname === '/' || pathname === '/_inspector' || pathname === '/_inspector/')) {
    const html = fs.readFileSync(path.join(PUBLIC_DIR, 'index.html'), 'utf8');
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html);
    return;
  }

  // Inspector API: live events
  if (req.method === 'GET' && pathname === '/_inspector/api/events') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    res.write('event: connected\ndata: {"ok":true}\n\n');
    sseClients.add(res);
    req.on('close', () => sseClients.delete(res));
    return;
  }

  // Inspector API: config
  if (req.method === 'GET' && pathname === '/_inspector/api/config') {
    sendJson(res, 200, {
      listen: `http://${config.host}:${config.port}`,
      defaultUpstream: config.defaultUpstream,
      upstreams: config.upstreams,
      recordCount: recordIndex.size,
      proxy: getProxyUrl('https:') || null,
    });
    return;
  }

  // Inspector API: list records
  if (req.method === 'GET' && pathname === '/_inspector/api/records') {
    const q = (urlObj.searchParams.get('q') || '').toLowerCase().trim();
    const protocol = urlObj.searchParams.get('protocol') || '';
    let items = [...recordIndex.values()].sort((a, b) => b.createdAt - a.createdAt);
    if (protocol) items = items.filter((r) => r.protocol === protocol);
    if (q) {
      items = items.filter((r) =>
        `${r.model || ''} ${r.path || ''} ${r.harness || ''} ${r.upstreamName || ''} ${r.status || ''}`
          .toLowerCase()
          .includes(q),
      );
    }
    sendJson(res, 200, { records: items });
    return;
  }

  // Inspector API: single record
  if (req.method === 'GET' && pathname.startsWith('/_inspector/api/records/')) {
    const id = pathname.slice('/_inspector/api/records/'.length);
    const rec = readRecord(id);
    if (!rec) return sendJson(res, 404, { error: 'Not found' });
    sendJson(res, 200, rec);
    return;
  }

  // Inspector API: delete all
  if (req.method === 'DELETE' && pathname === '/_inspector/api/records') {
    for (const f of fs.readdirSync(DATA_DIR)) {
      if (f.endsWith('.json')) fs.unlinkSync(path.join(DATA_DIR, f));
    }
    recordIndex.clear();
    broadcast('cleared', {});
    sendJson(res, 200, { ok: true });
    return;
  }

  // Inspector API: ingest captured request/response from external adapters (e.g. mitmproxy)
  if (req.method === 'POST' && pathname === '/_inspector/api/ingest') {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    let payload;
    try {
      payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      return sendJson(res, 400, { error: 'Invalid JSON body' });
    }
    const targetUrl = String(payload.targetUrl || '');
    const method = String(payload.method || 'POST').toUpperCase();
    const reqPath = String(payload.path || (() => {
      try { return new URL(targetUrl).pathname; } catch { return '/unknown'; }
    })());
    const protocol = payload.protocol || detectProtocol(reqPath);
    const reqHeaders = redactHeaders(payload.requestHeaders || {});
    const harness = payload.harness || detectHarness(reqHeaders);
    const reqBodyText = typeof payload.requestRaw === 'string'
      ? payload.requestRaw
      : payload.requestRaw != null ? JSON.stringify(payload.requestRaw) : '';
    let reqJson = null;
    if (reqBodyText) {
      try { reqJson = JSON.parse(reqBodyText); } catch {}
    }
    const resHeaders = payload.responseHeaders || {};
    const resBodyText = typeof payload.responseRaw === 'string'
      ? payload.responseRaw
      : payload.responseRaw != null ? JSON.stringify(payload.responseRaw) : '';
    const isSse = Boolean(payload.isSse) || String(resHeaders['content-type'] || resHeaders['Content-Type'] || '').includes('text/event-stream');
    const createdAt = Number(payload.createdAt || Date.now());
    const id = `${createdAt}-${crypto.randomBytes(4).toString('hex')}`;
    const parsedRequest = parseRequest(protocol, reqJson);
    const parsedResponse = assembleResponse(protocol, resBodyText, isSse, []);

    const record = {
      id,
      createdAt,
      upstreamName: payload.upstreamName || harness || 'mitmproxy',
      targetUrl,
      method,
      path: reqPath,
      protocol,
      harness,
      model: reqJson?.model || payload.model || '',
      stream: Boolean(reqJson?.stream || isSse),
      inProgress: false,
      status: Number(payload.status || 200),
      error: payload.error || null,
      ttftMs: payload.ttftMs ?? null,
      totalMs: payload.totalMs ?? null,
      usage: parsedResponse?.usage || null,
      requestHeaders: reqHeaders,
      requestRaw: reqBodyText,
      parsedRequest,
      responseHeaders: resHeaders,
      responseRaw: resBodyText,
      sseChunks: Array.isArray(payload.sseChunks) ? payload.sseChunks : [],
      parsedResponse,
    };
    saveRecord(record);
    broadcast('upsert', summarize(record));
    sendJson(res, 200, { ok: true, id, protocol, harness });
    return;
  }

  // Inspector API: manual restart (reloads server.mjs & config.json)
  if (req.method === 'POST' && pathname === '/_inspector/api/restart') {
    sendJson(res, 200, { ok: true, restarting: true });
    let spawned = false;
    const doSpawnAndExit = () => {
      if (spawned) return;
      spawned = true;
      const pidFile = path.join(__dirname, 'data', 'server.pid');
      const hadPidFile = fs.existsSync(pidFile);
      const logFile = path.join(__dirname, 'data', 'server.log');
      const logFd = fs.openSync(logFile, 'a');
      const child = spawn(process.execPath, [__filename], {
        cwd: __dirname,
        env: process.env,
        detached: true,
        stdio: ['ignore', logFd, logFd],
      });
      fs.closeSync(logFd);
      if (hadPidFile && child.pid) {
        try {
          fs.writeFileSync(pidFile, `${child.pid}\n`, 'utf8');
        } catch {
          // ignore
        }
      }
      child.unref();
      process.exit(0);
    };

    setTimeout(() => {
      for (const s of sseClients) {
        try { s.end(); } catch {}
      }
      sseClients.clear();
      server.close(doSpawnAndExit);
      if (typeof server.closeAllConnections === 'function') {
        server.closeAllConnections();
      }
      // Guarantee restart even if an upstream/keep-alive socket lingers
      setTimeout(doSpawnAndExit, 400);
    }, 80);
    return;
  }

  // Inspector API: delete one
  if (req.method === 'DELETE' && pathname.startsWith('/_inspector/api/records/')) {
    const id = pathname.slice('/_inspector/api/records/'.length);
    const file = path.join(DATA_DIR, `${id}.json`);
    if (fs.existsSync(file)) fs.unlinkSync(file);
    recordIndex.delete(id);
    broadcast('deleted', { id });
    sendJson(res, 200, { ok: true });
    return;
  }

  // ─── Reverse Proxy Forwarder ───────────────────────────────────────────────
  const startedAt = Date.now();
  const id = `${startedAt}-${crypto.randomBytes(4).toString('hex')}`;
  const { upstreamName, baseUrl, targetPath } = resolveUpstream(req.url);
  const targetUrl = `${baseUrl}${targetPath}`;
  const protocol = detectProtocol(targetPath);
  const harness = detectHarness(req.headers);

  const reqChunks = [];
  for await (const chunk of req) reqChunks.push(chunk);
  const reqBodyBuf = Buffer.concat(reqChunks);
  const reqBodyText = reqBodyBuf.toString('utf8');

  let reqJson = null;
  if (reqBodyText) {
    try {
      reqJson = JSON.parse(reqBodyText);
    } catch {
      // non-JSON body
    }
  }

  const parsedRequest = parseRequest(protocol, reqJson);
  const record = {
    id,
    createdAt: startedAt,
    upstreamName,
    targetUrl,
    method: req.method,
    path: targetPath,
    protocol,
    harness,
    model: reqJson?.model || '',
    stream: Boolean(reqJson?.stream),
    inProgress: true,
    status: 0,
    error: null,
    ttftMs: null,
    totalMs: null,
    usage: null,
    requestHeaders: redactHeaders(req.headers),
    requestRaw: reqBodyText,
    parsedRequest,
    responseHeaders: {},
    responseRaw: '',
    sseChunks: [],
    parsedResponse: null,
  };

  saveRecord(record);
  broadcast('upsert', summarize(record));

  const forwardHeaders = { ...req.headers };
  delete forwardHeaders.host;
  delete forwardHeaders.connection;
  delete forwardHeaders['keep-alive'];
  delete forwardHeaders['transfer-encoding'];
  delete forwardHeaders['accept-encoding']; // keep plain text so we can inspect SSE/JSON cleanly
  if (reqBodyBuf.length > 0) {
    forwardHeaders['content-length'] = String(reqBodyBuf.length);
  } else {
    delete forwardHeaders['content-length'];
  }

  let upstreamRes;
  try {
    upstreamRes = await sendUpstreamRequest(targetUrl, req.method, forwardHeaders, reqBodyBuf);
  } catch (err) {
    record.inProgress = false;
    record.status = 502;
    record.error = err.message || String(err);
    record.totalMs = Date.now() - startedAt;
    saveRecord(record);
    broadcast('upsert', summarize(record));
    sendJson(res, 502, { error: { type: 'proxy_error', message: record.error } });
    return;
  }

  record.status = upstreamRes.statusCode || 500;
  record.responseHeaders = { ...upstreamRes.headers };
  const isSse = String(upstreamRes.headers['content-type'] || '').includes('text/event-stream');

  // Forward response headers transparently
  const outHeaders = { ...upstreamRes.headers };
  delete outHeaders['transfer-encoding'];
  delete outHeaders['connection'];
  res.writeHead(record.status, outHeaders);

  const resChunks = [];
  upstreamRes.on('data', (chunk) => {
    const now = Date.now();
    if (record.ttftMs === null) record.ttftMs = now - startedAt;
    resChunks.push(chunk);
    const text = chunk.toString('utf8');
    if (isSse || record.stream) {
      record.sseChunks.push({ t: now - startedAt, data: text });
    }
    res.write(chunk);
  });

  const finalize = (errMsg = null) => {
    if (!record.inProgress) return;
    record.inProgress = false;
    record.totalMs = Date.now() - startedAt;
    if (errMsg) record.error = errMsg;
    record.responseRaw = Buffer.concat(resChunks).toString('utf8');
    record.parsedResponse = assembleResponse(protocol, record.responseRaw, isSse, record.sseChunks);
    record.usage = record.parsedResponse?.usage || null;
    saveRecord(record);
    broadcast('upsert', summarize(record));
  };

  upstreamRes.on('end', () => {
    res.end();
    finalize();
  });

  upstreamRes.on('error', (err) => {
    finalize(err.message || String(err));
    try {
      res.end();
    } catch {
      // ignore
    }
  });

  req.on('close', () => {
    if (record.inProgress && !upstreamRes.complete) {
      upstreamRes.destroy();
      finalize('client disconnected');
    }
  });
});

server.listen(config.port, config.host, () => {
  console.log(`[llm-inspector] UI:       http://${config.host}:${config.port}/_inspector`);
  console.log(`[llm-inspector] Proxy:    http://${config.host}:${config.port}/v1`);
  console.log(`[llm-inspector] Upstream: ${config.defaultUpstream}`);
  console.log(`[llm-inspector] Records:  ${DATA_DIR} (${recordIndex.size} loaded)`);
});
