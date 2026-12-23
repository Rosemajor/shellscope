'use strict';

const http = require('node:http');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { AppError, array, bool, identifier, int, object, oneOf, text } = require('./common.cjs');

const MCP_PROTOCOL_VERSION = '2025-03-26';
const MAX_MCP_MESSAGE_BYTES = 4 * 1024 * 1024;
const MAX_TOOL_TEXT = 32000;
const CLIENT_INFO = { name: 'ShellScope', version: require('../package.json').version };

function normalizePairs(value, name, maxEntries = 64) {
  return array(value || [], name, { max: maxEntries }).map((pair, index) => {
    const entry = object(pair, `${name}[${index}]`, 16 * 1024);
    const key = text(entry.key, `${name}[${index}].key`, { min: 1, max: 128, allowEmpty: false });
    if (!/^[A-Za-z0-9_.-]+$/.test(key)) throw new AppError(`${name}[${index}].key 含有无效字符`, 'INVALID_ARGUMENT');
    const valueText = text(entry.value ?? '', `${name}[${index}].value`, { max: 8192 });
    if (/[\r\n]/.test(valueText)) throw new AppError(`${name}[${index}].value 不能包含换行`, 'INVALID_ARGUMENT');
    return { key, value: valueText };
  });
}

function validateServerConfig(value) {
  const raw = object(value, 'MCP server', 256 * 1024);
  const id = identifier(raw.id, 'MCP server id');
  const name = text(raw.name || id, 'MCP server name', { min: 1, max: 200, allowEmpty: false });
  const transport = oneOf(raw.transport || 'stdio', 'MCP server transport', ['stdio', 'http']);
  const enabled = bool(raw.enabled ?? true, 'MCP server enabled');
  let command = text(raw.command || '', 'MCP server command', { max: 1024 });
  const args = array(raw.args || [], 'MCP server args', { max: 100 }).map((item, index) => text(item, `MCP server args[${index}]`, { max: 4096 }));
  const env = normalizePairs(raw.env || [], 'MCP server env', 64);
  const headers = normalizePairs(raw.headers || [], 'MCP server headers', 64);
  let urlText = text(raw.url || '', 'MCP server url', { max: 2048 });
  if (transport === 'stdio') {
    command = command.trim();
    if (!command) throw new AppError('MCP stdio 服务器缺少启动命令', 'INVALID_ARGUMENT');
    return { id, name, transport, enabled, command, args, env, url: '', headers: [] };
  }
  let parsed;
  try { parsed = new URL(urlText.trim()); } catch { throw new AppError('MCP HTTP 服务器 URL 无效', 'INVALID_MCP_URL'); }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new AppError('MCP HTTP 服务器 URL 必须使用 http 或 https', 'INVALID_MCP_URL');
  if (parsed.username || parsed.password) throw new AppError('MCP HTTP 服务器 URL 不能包含账号密码，请改用 Headers', 'INVALID_MCP_URL');
  return { id, name, transport, enabled, command: '', args: [], env: [], url: parsed.href, headers };
}

function normalizeCallResult(result) {
  const content = Array.isArray(result?.content) ? result.content : [];
  const parts = [];
  for (const item of content) {
    if (!item || typeof item !== 'object') continue;
    if (item.type === 'text' && typeof item.text === 'string') parts.push(item.text);
    else if (item.type === 'resource' && typeof item.resource?.text === 'string') parts.push(item.resource.text);
    else if (item.type === 'image') parts.push(`[image ${item.mimeType || 'image'}${item.data ? ` ${item.data.length} base64 chars` : ''}]`);
    else parts.push(JSON.stringify(item).slice(0, 4000));
  }
  let output = parts.join('\n').trim();
  if (!output && result?.structuredContent !== undefined) output = JSON.stringify(result.structuredContent);
  if (!output) output = JSON.stringify(result ?? null);
  if (output.length > MAX_TOOL_TEXT) output = `${output.slice(0, MAX_TOOL_TEXT)}\n...[truncated]`;
  return result?.isError ? `Error: ${output}` : output;
}

function parseSseMessages(raw) {
  const messages = [];
  let data = [];
  const flush = () => {
    if (!data.length) return;
    const joined = data.join('\n').trim();
    data = [];
    if (!joined || joined === '[DONE]') return;
    try {
      const parsed = JSON.parse(joined);
      if (Array.isArray(parsed)) messages.push(...parsed);
      else messages.push(parsed);
    } catch { /* Ignore non-JSON SSE events. */ }
  };
  for (const line of raw.split(/\r?\n/)) {
    if (line === '') { flush(); continue; }
    if (line.startsWith('data:')) data.push(line.slice(5).trimStart());
  }
  flush();
  return messages;
}

async function readLimitedText(response, maxBytes) {
  if (!response.body?.getReader) {
    const raw = await response.text();
    if (raw.length > maxBytes) throw new AppError('MCP response exceeded the size limit', 'MCP_RESPONSE_TOO_LARGE');
    return raw;
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8');
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > maxBytes) {
        try { await reader.cancel(); } catch { /* Best-effort cleanup. */ }
        throw new AppError('MCP response exceeded the size limit', 'MCP_RESPONSE_TOO_LARGE');
      }
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks).toString('utf8');
  } finally {
    try { reader.releaseLock(); } catch { /* Stream may already be closed. */ }
  }
}

class StdioMCPClient {
  constructor(config) {
    this.config = config;
    this.child = null;
    this.nextId = 1;
    this.pending = new Map();
    this.buffer = '';
    this.stderr = '';
  }

  async start() {
    if (this.child) return;
    const env = { ...process.env };
    for (const pair of this.config.env) env[pair.key] = pair.value;
    const useShell = process.platform === 'win32' && /\.(cmd|bat)$/i.test(this.config.command);
    let child;
    try {
      child = spawn(this.config.command, this.config.args, {
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        shell: useShell
      });
    } catch (error) {
      throw new AppError(`MCP 服务启动失败：${error.message}`, 'MCP_SPAWN_FAILED');
    }
    this.child = child;
    child.stdin.on('error', () => { /* EPIPE after a failed spawn or early exit is expected. */ });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => this.onData(chunk));
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => { this.stderr = `${this.stderr}${chunk}`.slice(-8192); });
    child.on('error', (error) => {
      if (this.child === child) this.child = null;
      this.failAll(new AppError(`MCP 子进程错误：${error.message}`, 'MCP_SPAWN_FAILED'));
    });
    child.on('exit', (code, signal) => {
      if (this.child === child) this.child = null;
      this.failAll(new AppError(`MCP 子进程已退出（${signal || code}）${this.stderr ? `：${this.stderr.trim().slice(-300)}` : ''}`, 'MCP_PROCESS_EXITED'));
    });
    try {
      await this.request('initialize', {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: CLIENT_INFO
      }, 20000);
    } catch (error) {
      await this.close().catch(() => {});
      throw error;
    }
    this.notify('notifications/initialized', {});
  }

  onData(chunk) {
    this.buffer += chunk;
    if (Buffer.byteLength(this.buffer, 'utf8') > MAX_MCP_MESSAGE_BYTES) {
      this.failAll(new AppError('MCP 响应超过大小限制', 'MCP_RESPONSE_TOO_LARGE'));
      this.buffer = '';
      this.close();
      return;
    }
    let newlineIndex;
    while ((newlineIndex = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, newlineIndex).trim();
      this.buffer = this.buffer.slice(newlineIndex + 1);
      if (!line) continue;
      let message;
      try { message = JSON.parse(line); } catch { continue; }
      this.handleMessage(message);
    }
  }

  handleMessage(message) {
    if (!message || message.id === undefined || message.id === null) return;
    const pending = this.pending.get(String(message.id));
    if (!pending) return;
    this.pending.delete(String(message.id));
    if (message.error) {
      pending.reject(new AppError(`MCP 错误 ${message.error.code}: ${message.error.message || 'unknown error'}`, 'MCP_ERROR'));
    } else {
      pending.resolve(message.result);
    }
  }

  write(payload) {
    if (!this.child || !this.child.stdin.writable) throw new AppError('MCP 服务器未连接', 'MCP_NOT_CONNECTED');
    this.child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  notify(method, params) {
    try { this.write({ jsonrpc: '2.0', method, params }); } catch { /* Notifications are best-effort. */ }
  }

  request(method, params, timeoutMs = 30000) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(String(id));
        reject(new AppError(`MCP 请求超时：${method}`, 'MCP_TIMEOUT'));
      }, timeoutMs);
      this.pending.set(String(id), {
        resolve: (value) => { clearTimeout(timer); resolve(value); },
        reject: (error) => { clearTimeout(timer); reject(error); }
      });
      try {
        this.write({ jsonrpc: '2.0', id, method, params });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(String(id));
        reject(error);
      }
    });
  }

  failAll(error) {
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
  }

  async close() {
    const child = this.child;
    this.child = null;
    this.failAll(new AppError('MCP 服务器连接已关闭', 'MCP_CLOSED'));
    if (!child) return;
    try { child.stdin.end(); } catch { /* ignore */ }
    try { child.kill(); } catch { /* ignore */ }
  }
}

class HttpMCPClient {
  constructor(config) {
    this.url = config.url;
    this.headers = Object.fromEntries(config.headers.map((pair) => [pair.key, pair.value]));
    this.sessionId = '';
    this.protocolVersion = MCP_PROTOCOL_VERSION;
    this.nextId = 1;
  }

  async post(payload, { timeoutMs = 30000, expectResponse = true } = {}) {
    const headers = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...this.headers
    };
    if (this.sessionId) headers['mcp-session-id'] = this.sessionId;
    if (payload.method !== 'initialize') headers['mcp-protocol-version'] = this.protocolVersion;
    let response;
    try {
      response = await fetch(this.url, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs)
      });
    } catch (error) {
      if (error?.name === 'TimeoutError' || error?.name === 'AbortError') throw new AppError('MCP HTTP 请求超时', 'MCP_TIMEOUT');
      throw new AppError(`MCP HTTP 请求失败：${error.message}`, 'MCP_REQUEST_FAILED');
    }
    const sessionId = response.headers.get('mcp-session-id');
    if (sessionId) this.sessionId = sessionId.slice(0, 256);
    if (!response.ok) {
      let detail = '';
      try { detail = (await response.text()).slice(0, 300); } catch { /* ignore */ }
      throw new AppError(`MCP HTTP ${response.status}${detail ? `：${detail}` : ''}`, 'MCP_HTTP_ERROR');
    }
    if (!expectResponse) {
      try { await response.text(); } catch { /* ignore */ }
      return null;
    }
    const contentType = String(response.headers.get('content-type') || '').toLowerCase();
    let raw;
    try { raw = await readLimitedText(response, MAX_MCP_MESSAGE_BYTES); }
    catch (error) { if (error instanceof AppError) throw error; throw new AppError(`MCP 响应读取失败：${error.message}`, 'MCP_REQUEST_FAILED'); }
    let messages;
    if (contentType.includes('text/event-stream')) {
      messages = parseSseMessages(raw);
    } else {
      try {
        const parsed = JSON.parse(raw);
        messages = Array.isArray(parsed) ? parsed : [parsed];
      } catch { throw new AppError('MCP 服务端返回了无效 JSON', 'MCP_INVALID_RESPONSE'); }
    }
    const found = messages.find((message) => message && message.id === payload.id)
      || messages.find((message) => message && (message.result !== undefined || message.error !== undefined));
    if (!found) throw new AppError('MCP 服务端未返回 JSON-RPC 响应', 'MCP_INVALID_RESPONSE');
    if (found.error) throw new AppError(`MCP 错误 ${found.error.code}: ${found.error.message || 'unknown error'}`, 'MCP_ERROR');
    return found.result;
  }

  async start() {
    const result = await this.post({
      jsonrpc: '2.0',
      id: this.nextId++,
      method: 'initialize',
      params: { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: {}, clientInfo: CLIENT_INFO }
    }, { timeoutMs: 20000 });
    if (result && typeof result.protocolVersion === 'string') this.protocolVersion = result.protocolVersion;
    await this.post({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }, { expectResponse: false }).catch(() => {});
  }

  request(method, params, timeoutMs = 30000) {
    return this.post({ jsonrpc: '2.0', id: this.nextId++, method, params }, { timeoutMs });
  }

  async close() {
    if (this.sessionId) {
      try {
        await fetch(this.url, { method: 'DELETE', headers: { ...this.headers, 'mcp-session-id': this.sessionId }, redirect: 'error', signal: AbortSignal.timeout(3000) });
      } catch { /* Best-effort session cleanup. */ }
    }
    this.sessionId = '';
  }
}

const RETRYABLE_MCP_CODES = new Set(['MCP_CLOSED', 'MCP_PROCESS_EXITED', 'MCP_NOT_CONNECTED']);

class MCPManager {
  constructor() {
    this.connections = new Map();
  }

  connectionKey(server) {
    return JSON.stringify([server.transport, server.command, server.args, server.env, server.url, server.headers]);
  }

  async connection(server) {
    const key = this.connectionKey(server);
    const existing = this.connections.get(server.id);
    if (existing) {
      if (existing.key === key) return existing.client;
      await existing.client.close().catch(() => {});
      this.connections.delete(server.id);
    }
    const client = server.transport === 'http' ? new HttpMCPClient(server) : new StdioMCPClient(server);
    await client.start();
    this.connections.set(server.id, { key, client });
    return client;
  }

  async request(rawServer, method, params, timeoutMs = 30000) {
    const server = validateServerConfig(rawServer);
    let client = await this.connection(server);
    try {
      return await client.request(method, params, timeoutMs);
    } catch (error) {
      const entry = this.connections.get(server.id);
      if (entry) {
        await entry.client.close().catch(() => {});
        this.connections.delete(server.id);
      }
      if (!RETRYABLE_MCP_CODES.has(error?.code)) throw error;
      client = await this.connection(server);
      return client.request(method, params, timeoutMs);
    }
  }

  async listTools(rawServer) {
    const result = await this.request(rawServer, 'tools/list', {}, 15000);
    const list = Array.isArray(result?.tools) ? result.tools.slice(0, 200) : [];
    return list.map((tool, index) => {
      const name = typeof tool?.name === 'string' && tool.name.trim() ? tool.name.trim().slice(0, 128) : `tool_${index}`;
      const description = typeof tool?.description === 'string' ? tool.description.slice(0, 2000) : '';
      const inputSchema = tool?.inputSchema && typeof tool.inputSchema === 'object' && !Array.isArray(tool.inputSchema)
        ? tool.inputSchema
        : { type: 'object', properties: {} };
      return { name, description, inputSchema };
    });
  }

  async callTool(rawServer, toolName, args) {
    const name = text(toolName, 'toolName', { min: 1, max: 256, allowEmpty: false });
    const result = await this.request(rawServer, 'tools/call', { name, arguments: args && typeof args === 'object' && !Array.isArray(args) ? args : {} }, 60000);
    return normalizeCallResult(result);
  }

  async resolveTools(rawServers) {
    const openaiTools = [];
    const runners = new Map();
    const warnings = [];
    const list = Array.isArray(rawServers) ? rawServers.filter((server) => server && server.enabled) : [];
    for (const [index, rawServer] of list.entries()) {
      let server;
      try { server = validateServerConfig(rawServer); }
      catch (error) { warnings.push(`${rawServer?.name || rawServer?.id || 'MCP'}: ${error.message}`); continue; }
      try {
        const tools = await this.listTools(server);
        for (const tool of tools) {
          const base = `mcp_${index}_${tool.name.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
          let exposed = base.slice(0, 64);
          let suffix = 1;
          while (runners.has(exposed)) exposed = `${base.slice(0, 58)}_${suffix++}`.slice(0, 64);
          openaiTools.push({
            type: 'function',
            function: {
              name: exposed,
              description: `[MCP ${server.name}] ${tool.description || tool.name}`.slice(0, 1024),
              parameters: tool.inputSchema
            }
          });
          runners.set(exposed, (args) => this.callTool(server, tool.name, args));
        }
      } catch (error) {
        warnings.push(`${server.name}: ${error.message}`);
      }
    }
    return { openaiTools, runners, warnings };
  }

  async closeAll() {
    const entries = [...this.connections.values()];
    this.connections.clear();
    for (const entry of entries) await entry.client.close().catch(() => {});
  }
}

function publicHost(host) {
  return {
    id: host.id,
    name: host.name,
    host: host.host,
    port: host.port,
    protocol: host.protocol,
    username: host.username || '',
    groupId: host.groupId || '',
    tags: Array.isArray(host.tags) ? host.tags : [],
    remark: host.remark || '',
    authType: host.authType || 'password'
  };
}

function publicNotes(notes, rawQuery) {
  const query = typeof rawQuery === 'string' ? rawQuery.trim().toLowerCase().slice(0, 200) : '';
  return notes
    .filter((note) => !query || `${note.title || ''}\n${note.content || ''}`.toLowerCase().includes(query))
    .slice(0, 50)
    .map((note) => ({
      id: note.id,
      title: note.title || '',
      content: String(note.content || '').slice(0, 8000),
      groupId: note.groupId || '',
      tags: Array.isArray(note.tags) ? note.tags : []
    }));
}

function createBuiltinTools({ store, sessions }) {
  const tools = [
    {
      type: 'function',
      function: {
        name: 'shellscope_list_hosts',
        description: '列出 ShellScope 中配置的主机（不含密码、私钥等任何凭证）。',
        parameters: { type: 'object', properties: {}, additionalProperties: false }
      }
    },
    {
      type: 'function',
      function: {
        name: 'shellscope_ssh_exec',
        description: '在指定 SSH 主机上执行一条命令并返回 stdout、stderr 和退出码。适合只读诊断；执行修改类命令前应先向用户说明。',
        parameters: {
          type: 'object',
          properties: {
            hostId: { type: 'string', description: '主机 ID，可先调用 shellscope_list_hosts 获取' },
            command: { type: 'string', description: '要在远程主机执行的命令' },
            timeoutMs: { type: 'integer', minimum: 1000, maximum: 60000, description: '超时毫秒数，默认 30000' }
          },
          required: ['hostId', 'command'],
          additionalProperties: false
        }
      }
    },
    {
      type: 'function',
      function: {
        name: 'shellscope_list_notes',
        description: '列出或按关键字检索 ShellScope 笔记。',
        parameters: {
          type: 'object',
          properties: { query: { type: 'string', description: '可选的关键字过滤条件' } },
          additionalProperties: false
        }
      }
    }
  ];
  const runners = new Map();
  runners.set('shellscope_list_hosts', async () => JSON.stringify({ hosts: store.get().hosts.map(publicHost) }, null, 2));
  runners.set('shellscope_ssh_exec', async (args) => {
    const hostId = identifier(args.hostId, 'hostId');
    const command = text(args.command, 'command', { min: 1, max: 128 * 1024, allowEmpty: false });
    const timeoutMs = args.timeoutMs === undefined ? 30000 : int(args.timeoutMs, 'timeoutMs', { min: 1000, max: 60000 });
    const result = await sessions.sshExecute(hostId, command, timeoutMs);
    return JSON.stringify(result);
  });
  runners.set('shellscope_list_notes', async (args) => JSON.stringify({ notes: publicNotes(store.get().notes, args?.query) }, null, 2));
  return { tools, runners };
}

function serverToolNames(allowExec) {
  const names = ['list_hosts', 'get_host', 'list_notes', 'list_commands'];
  if (allowExec) names.push('ssh_exec');
  return names;
}

function readRequestBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    req.on('data', (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > maxBytes) {
        settled = true;
        reject(new AppError('MCP 请求体过大', 'REQUEST_TOO_LARGE'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    });
  });
}

class ShellScopeMcpServer {
  constructor({ store, sessions }) {
    this.store = store;
    this.sessions = sessions;
    this.server = null;
    this.config = null;
    this.signature = null;
    this.statusInfo = { running: false, host: '127.0.0.1', port: 0, path: '/mcp', error: '', tools: [], allowExec: false };
  }

  normalizeConfig(value) {
    const raw = object(value || {}, 'MCP server settings', 64 * 1024);
    return {
      enabled: bool(raw.enabled ?? false, 'mcpServer.enabled'),
      port: int(raw.port ?? 47123, 'mcpServer.port', { min: 0, max: 65535 }),
      allowExec: bool(raw.allowExec ?? false, 'mcpServer.allowExec'),
      token: text(raw.token || '', 'mcpServer.token', { max: 256 })
    };
  }

  status() {
    return { ...this.statusInfo, tools: [...(this.statusInfo.tools || [])] };
  }

  async apply(value) {
    const config = this.normalizeConfig(value);
    const signature = JSON.stringify(config);
    if (this.signature === signature && (!config.enabled || this.statusInfo.running)) return this.status();
    await this.stop();
    this.config = config;
    this.signature = signature;
    if (!config.enabled) {
      this.statusInfo = { running: false, host: '127.0.0.1', port: 0, path: '/mcp', error: '', tools: [], allowExec: config.allowExec };
      return this.status();
    }
    await this.start(config);
    return this.status();
  }

  async start(config) {
    this.statusInfo = { running: false, host: '127.0.0.1', port: 0, path: '/mcp', error: '', tools: [], allowExec: config.allowExec };
    const server = http.createServer((req, res) => {
      this.handleRequest(req, res).catch((error) => {
        try {
          this.respondJson(res, 500, { jsonrpc: '2.0', id: null, error: { code: -32603, message: error?.message || 'Internal error' } });
        } catch { /* Response may already be closed. */ }
      });
    });
    server.headersTimeout = 30000;
    server.keepAliveTimeout = 5000;
    try {
      await new Promise((resolve, reject) => {
        const onError = (error) => { server.off('listening', onListening); reject(error); };
        const onListening = () => { server.off('error', onError); resolve(); };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen({ host: '127.0.0.1', port: config.port, exclusive: true });
      });
    } catch (error) {
      try { server.close(); } catch { /* ignore */ }
      this.statusInfo.error = error?.code === 'EADDRINUSE' ? `端口 ${config.port} 已被占用` : (error?.message || String(error));
      return;
    }
    this.server = server;
    const address = server.address();
    this.statusInfo = {
      running: true,
      host: '127.0.0.1',
      port: address.port,
      path: '/mcp',
      error: '',
      tools: serverToolNames(config.allowExec),
      allowExec: config.allowExec
    };
    server.on('error', (error) => { this.statusInfo.error = error?.message || String(error); });
  }

  async stop() {
    const server = this.server;
    this.server = null;
    this.signature = null;
    if (server) {
      try { server.closeAllConnections?.(); } catch { /* ignore */ }
      await new Promise((resolve) => { server.close(() => resolve()); });
    }
    this.statusInfo = { running: false, host: '127.0.0.1', port: 0, path: '/mcp', error: '', tools: [], allowExec: Boolean(this.config?.allowExec) };
  }

  authorized(req) {
    const expected = this.config?.token || '';
    if (!expected) return false;
    const header = req.headers.authorization;
    if (typeof header !== 'string' || !header.startsWith('Bearer ')) return false;
    const provided = header.slice(7).trim();
    const a = crypto.createHash('sha256').update(provided, 'utf8').digest();
    const b = crypto.createHash('sha256').update(expected, 'utf8').digest();
    return crypto.timingSafeEqual(a, b);
  }

  respondJson(res, status, payload) {
    if (res.headersSent) return;
    const body = JSON.stringify(payload);
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body, 'utf8') });
    res.end(body);
  }

  async handleRequest(req, res) {
    let url;
    try { url = new URL(req.url || '/', 'http://127.0.0.1'); } catch { this.respondJson(res, 400, { error: 'Bad request' }); return; }
    if (url.pathname !== '/mcp' && url.pathname !== '/mcp/') { this.respondJson(res, 404, { error: 'Not found' }); return; }
    if (!this.authorized(req)) {
      this.respondJson(res, 401, { jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Unauthorized: Bearer token required' } });
      return;
    }
    if (req.method === 'DELETE') { res.writeHead(204); res.end(); return; }
    if (req.method === 'GET') {
      this.respondJson(res, 405, { jsonrpc: '2.0', id: null, error: { code: -32000, message: 'SSE stream is not supported; POST JSON-RPC requests to /mcp' } });
      return;
    }
    if (req.method !== 'POST') { this.respondJson(res, 405, { jsonrpc: '2.0', id: null, error: { code: -32000, message: 'Method not allowed' } }); return; }
    let raw;
    try { raw = await readRequestBody(req, 1024 * 1024); }
    catch (error) {
      this.respondJson(res, error?.code === 'REQUEST_TOO_LARGE' ? 413 : 400, { jsonrpc: '2.0', id: null, error: { code: -32600, message: error?.message || 'Invalid request body' } });
      return;
    }
    let body;
    try { body = JSON.parse(raw); } catch {
      this.respondJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      return;
    }
    if (!body || typeof body !== 'object' || Array.isArray(body) || body.jsonrpc !== '2.0' || typeof body.method !== 'string') {
      this.respondJson(res, 400, { jsonrpc: '2.0', id: body?.id ?? null, error: { code: -32600, message: 'Invalid Request' } });
      return;
    }
    if (body.id === undefined || body.id === null) {
      res.writeHead(202);
      res.end();
      return;
    }
    try {
      const result = await this.dispatch(body.method, body.params && typeof body.params === 'object' ? body.params : {});
      this.respondJson(res, 200, { jsonrpc: '2.0', id: body.id, result });
    } catch (error) {
      const code = Number.isInteger(error?.rpcCode) ? error.rpcCode : (error?.code === 'INVALID_ARGUMENT' || error?.code === 'NOT_FOUND' ? -32602 : -32603);
      this.respondJson(res, 200, { jsonrpc: '2.0', id: body.id, error: { code, message: error?.message || 'Internal error' } });
    }
  }

  async dispatch(method, params) {
    if (method === 'initialize') {
      return {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'ShellScope', version: CLIENT_INFO.version },
        instructions: 'ShellScope 本地主机管理工具。先用 list_hosts 获取主机 ID；不会返回任何密码、私钥或口令。'
      };
    }
    if (method === 'ping') return {};
    if (method === 'tools/list') return { tools: this.tools() };
    if (method === 'tools/call') return this.callTool(params);
    const error = new AppError(`Method not found: ${method}`, 'METHOD_NOT_FOUND');
    error.rpcCode = -32601;
    throw error;
  }

  tools() {
    const tools = [
      {
        name: 'list_hosts',
        description: '列出 ShellScope 中配置的主机（不包含任何凭证）。',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false }
      },
      {
        name: 'get_host',
        description: '按主机 ID 获取单个主机信息（不包含凭证）。',
        inputSchema: { type: 'object', properties: { hostId: { type: 'string' } }, required: ['hostId'], additionalProperties: false }
      },
      {
        name: 'list_notes',
        description: '列出或按关键字检索 ShellScope 笔记。',
        inputSchema: { type: 'object', properties: { query: { type: 'string' } }, additionalProperties: false }
      },
      {
        name: 'list_commands',
        description: '列出 ShellScope 中保存的命令模板。',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false }
      }
    ];
    if (this.config?.allowExec) {
      tools.push({
        name: 'ssh_exec',
        description: '在指定 SSH 主机上执行命令并返回 stdout、stderr 与退出码。',
        inputSchema: {
          type: 'object',
          properties: {
            hostId: { type: 'string' },
            command: { type: 'string' },
            timeoutMs: { type: 'integer', minimum: 100, maximum: 60000 }
          },
          required: ['hostId', 'command'],
          additionalProperties: false
        }
      });
    }
    return tools;
  }

  async callTool(params) {
    object(params, 'params', 1024 * 1024);
    const name = typeof params.name === 'string' ? params.name : '';
    const args = params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments) ? params.arguments : {};
    if (!this.tools().some((tool) => tool.name === name)) {
      const error = new AppError(`Unknown tool: ${name}`, 'MCP_TOOL_NOT_FOUND');
      error.rpcCode = -32602;
      throw error;
    }
    try {
      const data = await this.runTool(name, args);
      return { content: [{ type: 'text', text: typeof data === 'string' ? data : JSON.stringify(data, null, 2) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `执行失败：${error?.message || String(error)}` }], isError: true };
    }
  }

  async runTool(name, args) {
    const state = this.store.get();
    if (name === 'list_hosts') return { hosts: state.hosts.map(publicHost) };
    if (name === 'get_host') {
      const hostId = identifier(args.hostId, 'hostId');
      const host = state.hosts.find((item) => item.id === hostId);
      if (!host) throw new AppError(`Host not found: ${hostId}`, 'NOT_FOUND');
      return { host: publicHost(host) };
    }
    if (name === 'list_notes') return { notes: publicNotes(state.notes, args.query) };
    if (name === 'list_commands') {
      return {
        commands: state.commands.map((command) => ({
          id: command.id,
          name: command.name || '',
          command: command.command || '',
          groupId: command.groupId || '',
          description: command.description || ''
        }))
      };
    }
    if (name === 'ssh_exec') {
      if (!this.config?.allowExec) throw new AppError('ssh_exec 未启用', 'MCP_EXEC_DISABLED');
      const hostId = identifier(args.hostId, 'hostId');
      const command = text(args.command, 'command', { min: 1, max: 128 * 1024, allowEmpty: false });
      const timeoutMs = args.timeoutMs === undefined ? 30000 : int(args.timeoutMs, 'timeoutMs', { min: 100, max: 60000 });
      return await this.sessions.sshExecute(hostId, command, timeoutMs);
    }
    throw new AppError(`Unknown tool: ${name}`, 'MCP_TOOL_NOT_FOUND');
  }
}

module.exports = {
  MCP_PROTOCOL_VERSION,
  validateServerConfig,
  MCPManager,
  ShellScopeMcpServer,
  createBuiltinTools,
  publicHost
};
