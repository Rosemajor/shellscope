'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {
  AppError,
  atomicWriteJson,
  array,
  bool,
  cloneData,
  identifier,
  int,
  invalid,
  object,
  oneOf,
  text
} = require('./common.cjs');

const STATE_VERSION = 1;
const ARRAY_KEYS = ['hosts', 'groups', 'tags', 'credentials', 'commands', 'commandGroups', 'notes', 'noteGroups', 'sqlConnections'];
const SECRET_KEYS = new Set(['password', 'privateKey', 'passphrase', 'apiKey']);
const MAX_STATE_BYTES = 12 * 1024 * 1024;
const ENCRYPTED_MARKER = '__ShellScopeEncryptedSecretV1';

function seedState() {
  const groups = [
    { id: 'group-production', name: '生产', color: '#ef4444', remark: '示例生产环境' },
    { id: 'group-development', name: '开发', color: '#3b82f6', remark: '示例开发环境' },
    { id: 'group-testing', name: '测试', color: '#22c55e', remark: '示例测试环境' },
    { id: 'group-staging', name: '预发布', color: '#f59e0b', remark: '示例预发布环境' },
    { id: 'group-troubleshooting', name: '故障排查', color: '#a855f7', remark: '示例排查项目' }
  ];
  const tags = [
    { id: 'tag-red', name: 'red', color: '#ef4444' },
    { id: 'tag-blue', name: 'blue', color: '#3b82f6' },
    { id: 'tag-green', name: 'green', color: '#22c55e' },
    { id: 'tag-amber', name: 'amber', color: '#f59e0b' },
    { id: 'tag-purple', name: 'purple', color: '#a855f7' }
  ];
  const hosts = [
    ['host-doc-web-01', '文档 Web 01', '192.0.2.10', 'SSH', 'group-production', 'tag-red', '仅用于演示的文档地址，无预置凭据。'],
    ['host-doc-web-02', '文档 Web 02', '192.0.2.11', 'SSH', 'group-production', 'tag-red', '仅用于演示的文档地址，无预置凭据。'],
    ['host-doc-api-01', '文档 API 01', '192.0.2.20', 'SSH', 'group-development', 'tag-blue', '仅用于演示的文档地址，无预置凭据。'],
    ['host-doc-db-01', '文档数据库 01', '192.0.2.21', 'SSH', 'group-development', 'tag-blue', '仅用于演示的文档地址，无预置凭据。'],
    ['host-doc-test-01', '文档测试 01', '192.0.2.30', 'SSH', 'group-testing', 'tag-green', '仅用于演示的文档地址，无预置凭据。'],
    ['host-doc-stage-01', '文档预发布 01', '192.0.2.40', 'SSH', 'group-staging', 'tag-amber', '仅用于演示的文档地址，无预置凭据。'],
    ['host-doc-rdp-01', '文档桌面 01', '192.0.2.50', 'RDP', 'group-troubleshooting', 'tag-purple', 'RDP 示例，连接时由 Windows 提示输入凭据。'],
    ['host-doc-telnet-01', '文档 Telnet 01', '192.0.2.60', 'Telnet', 'group-troubleshooting', 'tag-purple', '基础 Telnet 示例，不保存密码。']
  ].map(([id, name, host, protocol, groupId, tag, remark], index) => ({
    id,
    name,
    host,
    port: protocol === 'RDP' ? 3389 : protocol === 'Telnet' ? 23 : 22,
    protocol,
    username: protocol === 'Telnet' ? '' : 'replica',
    groupId,
    tags: [tag],
    remark,
    authType: 'password',
    encoding: 'utf-8',
    trustHostKey: false,
    lastConnected: null,
    latency: null,
    _seedOrder: index
  }));

  return {
    version: STATE_VERSION,
    hosts: hosts.map(({ _seedOrder, ...host }) => host),
    groups,
    tags,
    credentials: [{ id: 'credential-example', name: '示例空凭据', username: 'replica', authType: 'password', remark: '不会保存真实密码。' }],
    commands: [
      { id: 'command-uptime', name: '系统运行时间', command: 'uptime', groupId: 'command-group-daily', remark: '只读示例' },
      { id: 'command-disk', name: '磁盘使用', command: 'df -h', groupId: 'command-group-daily', remark: '只读示例' },
      { id: 'command-memory', name: '内存使用', command: 'free -h', groupId: 'command-group-daily', remark: '只读示例' },
      { id: 'command-processes', name: '进程列表', command: 'ps aux --sort=-%cpu', groupId: 'command-group-diagnostic', remark: '只读示例' },
      { id: 'command-network', name: '网络连接', command: 'ss -tunp', groupId: 'command-group-diagnostic', remark: '只读示例' }
    ],
    commandGroups: [
      { id: 'command-group-daily', name: '日常运维' },
      { id: 'command-group-diagnostic', name: '诊断命令' }
    ],
    notes: [
      { id: 'note-welcome', title: '开始使用', content: '所有示例主机均使用 192.0.2.0/24 文档网段，不会连接真实系统。', groupId: 'note-group-personal', tags: [] },
      { id: 'note-security', title: '主机密钥', content: '首次连接时请核对 SHA-256 指纹，再决定是否信任。', groupId: 'note-group-work', tags: ['tag-purple'] },
      { id: 'note-sync', title: '加密同步', content: '同步包使用 scrypt 与 AES-256-GCM；默认导出不包含任何秘密。', groupId: 'note-group-work', tags: [] }
    ],
    noteGroups: [
      { id: 'note-group-personal', name: '个人' },
      { id: 'note-group-work', name: '工作' }
    ],
    sqlConnections: [
      { id: 'sql-example-mysql', name: '示例 MySQL', type: 'mysql', host: '192.0.2.80', port: 3306, user: 'replica', database: 'example', filePath: '' },
      { id: 'sql-example-postgres', name: '示例 PostgreSQL', type: 'postgres', host: '192.0.2.81', port: 5432, user: 'replica', database: 'example', filePath: '' },
      { id: 'sql-example-sqlite', name: '示例 SQLite', type: 'sqlite', host: '', port: 0, user: '', database: '', filePath: '' }
    ],
    settings: {
      privacy: false,
      view: 'card',
      terminalFontSize: 14,
      terminalTheme: 'dark',
      ai: { baseUrl: '', apiKey: '', model: '', temperature: 0.3, enableBuiltinTools: true },
      mcp: { servers: [], server: { enabled: false, port: 47123, allowExec: false, token: '' } },
      syncFolder: '',
      recording: false
    },
    knownHosts: {},
    history: []
  };
}

function normalizeSecret(value, name) {
  if (value === undefined || value === null) return;
  if (typeof value !== 'string') invalid(`${name} must be a string`);
  text(value, name, { max: name === 'privateKey' ? 128 * 1024 : 16384 });
}

function normalizeHost(value, index) {
  const host = object(value, `hosts[${index}]`, 256 * 1024);
  identifier(host.id, `hosts[${index}].id`);
  text(host.name, `hosts[${index}].name`, { min: 1, max: 200, allowEmpty: false });
  const address = text(host.host, `hosts[${index}].host`, { min: 1, max: 253, allowEmpty: false });
  if (/[\r\n\s]/.test(address)) invalid(`hosts[${index}].host contains whitespace`);
  oneOf(host.protocol, `hosts[${index}].protocol`, ['SSH', 'RDP', 'VNC', 'Telnet', 'Serial']);
  host.port = int(host.port, `hosts[${index}].port`, { min: 1, max: 65535 });
  text(host.username, `hosts[${index}].username`, { max: 256 });
  text(host.groupId || '', `hosts[${index}].groupId`, { max: 128 });
  array(host.tags || [], `hosts[${index}].tags`, { max: 100 }).forEach((tag, tagIndex) => identifier(tag, `hosts[${index}].tags[${tagIndex}]`));
  text(host.remark || '', `hosts[${index}].remark`, { max: 20000 });
  oneOf(host.authType || 'password', `hosts[${index}].authType`, ['password', 'key', 'agent']);
  for (const key of SECRET_KEYS) if (key in host) normalizeSecret(host[key], `hosts[${index}].${key}`);
  text(host.credentialId || '', `hosts[${index}].credentialId`, { max: 128 });
  text(host.jumpHostId || '', `hosts[${index}].jumpHostId`, { max: 128 });
  text(host.encoding || 'utf-8', `hosts[${index}].encoding`, { min: 1, max: 64, allowEmpty: false });
  host.trustHostKey = bool(host.trustHostKey ?? false, `hosts[${index}].trustHostKey`);
  host.x11 = bool(host.x11 ?? false, `hosts[${index}].x11`);
  host.x11Screen = int(host.x11Screen ?? 0, `hosts[${index}].x11Screen`, { min: 0, max: 1000 });
  if (host.lastConnected !== undefined && host.lastConnected !== null && typeof host.lastConnected !== 'string') invalid(`hosts[${index}].lastConnected must be a string or null`);
  if (host.latency !== undefined && host.latency !== null) int(host.latency, `hosts[${index}].latency`, { min: 0, max: 3600000 });
  for (const key of ['hasPassword', 'hasPrivateKey', 'hasPassphrase']) delete host[key];
  return host;
}

function normalizeCredential(value, index) {
  const credential = object(value, `credentials[${index}]`, 256 * 1024);
  identifier(credential.id, `credentials[${index}].id`);
  text(credential.name, `credentials[${index}].name`, { min: 1, max: 200, allowEmpty: false });
  text(credential.username || '', `credentials[${index}].username`, { max: 256 });
  oneOf(credential.authType || 'password', `credentials[${index}].authType`, ['password', 'key', 'agent']);
  for (const key of SECRET_KEYS) if (key in credential) normalizeSecret(credential[key], `credentials[${index}].${key}`);
  text(credential.remark || '', `credentials[${index}].remark`, { max: 20000 });
  for (const key of ['hasPassword', 'hasPrivateKey', 'hasPassphrase']) delete credential[key];
  return credential;
}

function normalizeSqlConnection(value, index) {
  const connection = object(value, `sqlConnections[${index}]`, 128 * 1024);
  identifier(connection.id, `sqlConnections[${index}].id`);
  text(connection.name, `sqlConnections[${index}].name`, { min: 1, max: 200, allowEmpty: false });
  oneOf(connection.type, `sqlConnections[${index}].type`, ['mysql', 'postgres', 'sqlite']);
  text(connection.host || '', `sqlConnections[${index}].host`, { max: 253 });
  text(connection.user || '', `sqlConnections[${index}].user`, { max: 256 });
  text(connection.database || '', `sqlConnections[${index}].database`, { max: 512 });
  text(connection.filePath || '', `sqlConnections[${index}].filePath`, { max: 4096 });
  if (connection.port === undefined || connection.port === null) connection.port = connection.type === 'mysql' ? 3306 : connection.type === 'postgres' ? 5432 : 0;
  if (connection.type !== 'sqlite') connection.port = int(connection.port, `sqlConnections[${index}].port`, { min: 1, max: 65535 });
  else connection.port = int(connection.port, `sqlConnections[${index}].port`, { min: 0, max: 0 });
  if (connection.password !== undefined && connection.password !== null) normalizeSecret(connection.password, `sqlConnections[${index}].password`);
  delete connection.hasPassword;
  return connection;
}

function normalizeCollection(value, name) {
  const result = array(value || [], name, { max: 5000 }).map((item, index) => {
    const record = object(item, `${name}[${index}]`, name === 'notes' ? 2 * 1024 * 1024 : 256 * 1024);
    identifier(record.id, `${name}[${index}].id`);
    if (record.name !== undefined) text(record.name, `${name}[${index}].name`, { min: 1, max: 200, allowEmpty: false });
    if (record.title !== undefined) text(record.title, `${name}[${index}].title`, { min: 1, max: 200, allowEmpty: false });
    if (record.content !== undefined) text(record.content, `${name}[${index}].content`, { max: 1024 * 1024 });
    if (record.command !== undefined) text(record.command, `${name}[${index}].command`, { max: 128 * 1024 });
    if (record.tags !== undefined) array(record.tags, `${name}[${index}].tags`, { max: 100 }).forEach((tag, tagIndex) => identifier(tag, `${name}[${index}].tags[${tagIndex}]`));
    return record;
  });
  const ids = new Set();
  for (const item of result) {
    if (ids.has(item.id)) invalid(`${name} contains duplicate id ${item.id}`);
    ids.add(item.id);
  }
  return result;
}

function normalizeSettings(value) {
  const settings = object(value || {}, 'settings', 256 * 1024);
  settings.privacy = bool(settings.privacy ?? false, 'settings.privacy');
  oneOf(settings.view || 'card', 'settings.view', ['card', 'list']);
  const fontSize = settings.fontSize ?? settings.terminalFontSize ?? 14;
  settings.fontSize = int(fontSize, 'settings.fontSize', { min: 9, max: 24 });
  settings.terminalFontSize = int(settings.terminalFontSize ?? fontSize, 'settings.terminalFontSize', { min: 8, max: 72 });
  const theme = settings.theme || (settings.terminalTheme === 'light' ? 'light' : settings.terminalTheme === 'system' ? 'system' : 'dark');
  settings.theme = oneOf(theme, 'settings.theme', ['dark', 'light', 'system']);
  text(settings.terminalTheme || settings.theme, 'settings.terminalTheme', { min: 1, max: 64, allowEmpty: false });
  settings.defaultProtocol = oneOf(settings.defaultProtocol || 'SSH', 'settings.defaultProtocol', ['SSH', 'TELNET', 'RDP', 'VNC', 'SERIAL']);
  settings.monitorInterval = int(settings.monitorInterval ?? 5000, 'settings.monitorInterval', { min: 3000, max: 3600000 });
  text(settings.syncFolder || '', 'settings.syncFolder', { max: 4096 });
  settings.recording = bool(settings.recording ?? false, 'settings.recording');
  const ai = object(settings.ai || {}, 'settings.ai', 64 * 1024);
  text(ai.baseUrl || '', 'settings.ai.baseUrl', { max: 2048 });
  text(ai.model || '', 'settings.ai.model', { max: 256 });
  if (ai.apiKey !== undefined && ai.apiKey !== null) normalizeSecret(ai.apiKey, 'settings.ai.apiKey');
  if (ai.temperature !== undefined) {
    if (typeof ai.temperature !== 'number' || !Number.isFinite(ai.temperature) || ai.temperature < 0 || ai.temperature > 2) {
      invalid('settings.ai.temperature must be a number in 0..2');
    }
  } else {
    ai.temperature = 0.3;
  }
  ai.enableBuiltinTools = bool(ai.enableBuiltinTools ?? true, 'settings.ai.enableBuiltinTools');
  delete ai.hasApiKey;
  settings.ai = ai;
  const mcp = object(settings.mcp || {}, 'settings.mcp', 512 * 1024);
  mcp.servers = array(mcp.servers || [], 'settings.mcp.servers', { max: 20 }).map(normalizeMcpServer);
  const mcpServer = object(mcp.server || {}, 'settings.mcp.server', 16 * 1024);
  const mcpToken = text(mcpServer.token || '', 'settings.mcp.server.token', { max: 256 });
  mcp.server = {
    enabled: bool(mcpServer.enabled ?? false, 'settings.mcp.server.enabled'),
    port: int(mcpServer.port ?? 47123, 'settings.mcp.server.port', { min: 1024, max: 65535 }),
    allowExec: bool(mcpServer.allowExec ?? false, 'settings.mcp.server.allowExec'),
    token: mcpToken
  };
  settings.mcp = mcp;
  return settings;
}

function normalizeMcpPairs(value, name, maxEntries = 64) {
  return array(value || [], name, { max: maxEntries }).map((pair, index) => {
    const entry = object(pair, `${name}[${index}]`, 16 * 1024);
    const key = text(entry.key, `${name}[${index}].key`, { min: 1, max: 128, allowEmpty: false });
    if (!/^[A-Za-z0-9_.-]+$/.test(key)) invalid(`${name}[${index}].key contains invalid characters`);
    const valueText = text(entry.value ?? '', `${name}[${index}].value`, { max: 8192 });
    if (/[\r\n]/.test(valueText)) invalid(`${name}[${index}].value contains a line break`);
    return { key, value: valueText };
  });
}

function normalizeMcpServer(value, index) {
  const name = `settings.mcp.servers[${index}]`;
  const server = object(value, name, 128 * 1024);
  identifier(server.id, `${name}.id`);
  text(server.name, `${name}.name`, { min: 1, max: 200, allowEmpty: false });
  const transport = oneOf(server.transport || 'stdio', `${name}.transport`, ['stdio', 'http']);
  const enabled = bool(server.enabled ?? true, `${name}.enabled`);
  const command = text(server.command || '', `${name}.command`, { max: 1024 });
  const args = array(server.args || [], `${name}.args`, { max: 100 }).map((arg, argIndex) => text(arg, `${name}.args[${argIndex}]`, { max: 4096 }));
  const env = normalizeMcpPairs(server.env, `${name}.env`);
  const url = text(server.url || '', `${name}.url`, { max: 2048 });
  const headers = normalizeMcpPairs(server.headers, `${name}.headers`);
  return transport === 'stdio'
    ? { id: server.id, name: server.name, transport, enabled, command, args, env, url: '', headers: [] }
    : { id: server.id, name: server.name, transport, enabled, command: '', args: [], env: [], url, headers };
}

function normalizeKnownHosts(value) {
  const source = object(value || {}, 'knownHosts', 2 * 1024 * 1024);
  const result = {};
  for (const [key, entry] of Object.entries(source)) {
    text(key, 'knownHosts key', { min: 1, max: 512, allowEmpty: false });
    const record = object(entry, `knownHosts.${key}`, 64 * 1024);
    text(record.host, `knownHosts.${key}.host`, { min: 1, max: 253, allowEmpty: false });
    record.port = int(record.port, `knownHosts.${key}.port`, { min: 1, max: 65535 });
    text(record.key, `knownHosts.${key}.key`, { min: 20, max: 64 * 1024, allowEmpty: false });
    text(record.hash, `knownHosts.${key}.hash`, { min: 20, max: 256, allowEmpty: false });
    if (record.addedAt !== undefined && typeof record.addedAt !== 'string') invalid(`knownHosts.${key}.addedAt must be a string`);
    result[key] = record;
  }
  return result;
}

function normalizeHistory(value) {
  return array(value || [], 'history', { max: 5000 }).map((entry, index) => {
    const record = object(entry, `history[${index}]`, 64 * 1024);
    identifier(record.id, `history[${index}].id`);
    for (const key of SECRET_KEYS) delete record[key];
    return record;
  });
}

function normalizeState(value, { partial = false } = {}) {
  const state = object(value, 'state', MAX_STATE_BYTES);
  if (state.version !== STATE_VERSION) invalid(`state.version must be ${STATE_VERSION}`);
  for (const key of Object.keys(state)) if (!ARRAY_KEYS.includes(key) && !['version', 'settings', 'knownHosts', 'history'].includes(key)) invalid(`Unknown state property: ${key}`);
  if (!partial) {
    for (const key of [...ARRAY_KEYS, 'settings', 'knownHosts', 'history']) {
      if (!(key in state)) invalid(`Imported state is missing ${key}`);
    }
  }
  const result = { version: STATE_VERSION };
  for (const key of ARRAY_KEYS) {
    if (!partial || state[key] !== undefined) result[key] = normalizeCollection(state[key], key);
  }
  result.hosts = (result.hosts || []).map(normalizeHost);
  result.credentials = (result.credentials || []).map(normalizeCredential);
  result.sqlConnections = (result.sqlConnections || []).map(normalizeSqlConnection);
  result.settings = normalizeSettings(state.settings || {});
  result.knownHosts = normalizeKnownHosts(state.knownHosts || {});
  result.history = normalizeHistory(state.history || []);
  const groupIds = new Set(result.groups.map((item) => item.id));
  const tagIds = new Set(result.tags.map((item) => item.id));
  const credentialIds = new Set(result.credentials.map((item) => item.id));
  const hostIds = new Set(result.hosts.map((item) => item.id));
  for (const host of result.hosts) {
    if (host.groupId && !groupIds.has(host.groupId)) invalid(`Host ${host.id} references an unknown group`);
    for (const tag of host.tags) if (!tagIds.has(tag)) invalid(`Host ${host.id} references an unknown tag`);
    if (host.credentialId && !credentialIds.has(host.credentialId)) invalid(`Host ${host.id} references an unknown credential`);
    if (host.jumpHostId && (!hostIds.has(host.jumpHostId) || host.jumpHostId === host.id)) invalid(`Host ${host.id} has an invalid jump host`);
  }
  if (Buffer.byteLength(JSON.stringify(result), 'utf8') > MAX_STATE_BYTES) invalid('State is too large');
  return result;
}

function mergePreservingSecrets(previous, next, key = '') {
  if (SECRET_KEYS.has(key) && next === '' && typeof previous === 'string' && previous !== '') return previous;
  if (Array.isArray(next)) {
    if (Array.isArray(previous) && next.every((item) => item && typeof item === 'object' && typeof item.id === 'string')) {
      const oldById = new Map(previous.filter((item) => item && typeof item === 'object').map((item) => [item.id, item]));
      return next.map((item) => oldById.has(item.id) ? mergePreservingSecrets(oldById.get(item.id), item) : item);
    }
    return next;
  }
  if (next && typeof next === 'object') {
    const old = previous && typeof previous === 'object' && !Array.isArray(previous) ? previous : {};
    const result = { ...old };
    for (const childKey of Object.keys(next)) result[childKey] = mergePreservingSecrets(old[childKey], next[childKey], childKey);
    return result;
  }
  return next;
}

function mergePatch(current, patch) {
  const next = {};
  for (const key of Object.keys(patch)) next[key] = mergePreservingSecrets(current[key], patch[key], key);
  if (patch.settings && current.settings) next.settings = mergePreservingSecrets(current.settings, patch.settings);
  return normalizeState({ ...current, ...next }, { partial: false });
}

function stripSecrets(value, inHistory = false) {
  if (Array.isArray(value)) return value.map((item) => stripSecrets(item, inHistory));
  if (!value || typeof value !== 'object') return value;
  const result = {};
  for (const [key, item] of Object.entries(value)) {
    if (SECRET_KEYS.has(key)) continue;
    result[key] = stripSecrets(item, inHistory);
  }
  return result;
}

function addSecretFlags(state) {
  const credentials = new Map(state.credentials.map((item) => [item.id, item]));
  for (const host of state.hosts) {
    const credential = host.credentialId ? credentials.get(host.credentialId) : null;
    host.hasPassword = Boolean(host.password || credential?.password);
    host.hasPrivateKey = Boolean(host.privateKey || credential?.privateKey);
    host.hasPassphrase = Boolean(host.passphrase || credential?.passphrase);
  }
  for (const credential of state.credentials) {
    credential.hasPassword = Boolean(credential.password);
    credential.hasPrivateKey = Boolean(credential.privateKey);
    credential.hasPassphrase = Boolean(credential.passphrase);
  }
  for (const connection of state.sqlConnections) connection.hasPassword = Boolean(connection.password);
  state.settings.ai.hasApiKey = Boolean(state.settings.ai.apiKey);
}

class Store {
  constructor({ userData, safeStorage }) {
    this.userData = path.resolve(userData);
    this.file = path.join(this.userData, 'state.json');
    this.safeStorage = safeStorage;
    this.writeTail = Promise.resolve();
    fs.mkdirSync(this.userData, { recursive: true, mode: 0o700 });
    this.state = this.load();
  }

  assertSafeStorage() {
    if (!this.safeStorage || typeof this.safeStorage.encryptString !== 'function' || !this.safeStorage.isEncryptionAvailable()) {
      throw new AppError('OS secret storage (safeStorage) is unavailable; secrets will not be stored in plaintext', 'SECURE_STORAGE_UNAVAILABLE');
    }
  }

  encryptSecrets(value, name = 'state') {
    if (Array.isArray(value)) return value.map((item, index) => this.encryptSecrets(item, `${name}[${index}]`));
    if (!value || typeof value !== 'object') return value;
    const result = {};
    for (const [key, item] of Object.entries(value)) {
      if (SECRET_KEYS.has(key) && typeof item === 'string') {
        if (!item) continue;
        this.assertSafeStorage();
        result[key] = { [ENCRYPTED_MARKER]: this.safeStorage.encryptString(item).toString('base64') };
      } else {
        result[key] = this.encryptSecrets(item, `${name}.${key}`);
      }
    }
    return result;
  }

  decryptSecrets(value, name = 'state') {
    if (Array.isArray(value)) return value.map((item, index) => this.decryptSecrets(item, `${name}[${index}]`));
    if (!value || typeof value !== 'object') return value;
    const result = {};
    for (const [key, item] of Object.entries(value)) {
      if (item && typeof item === 'object' && !Array.isArray(item) && ENCRYPTED_MARKER in item) {
        if (Object.keys(item).length !== 1 || typeof item[ENCRYPTED_MARKER] !== 'string') invalid(`Invalid encrypted secret at ${name}.${key}`);
        this.assertSafeStorage();
        const encoded = text(item[ENCRYPTED_MARKER], `encrypted ${name}.${key}`, { min: 16, max: 256 * 1024, allowEmpty: false });
        if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) invalid(`Invalid encrypted secret at ${name}.${key}`);
        try {
          result[key] = this.safeStorage.decryptString(Buffer.from(encoded, 'base64'));
        } catch {
          throw new AppError(`Unable to decrypt ${name}.${key} with OS secret storage`, 'SECRET_DECRYPT_FAILED');
        }
      } else if (key === 'apiKey' && item !== undefined && item !== null && typeof item !== 'string') {
        invalid(`${name}.${key} must be a string`);
      } else {
        result[key] = this.decryptSecrets(item, `${name}.${key}`);
      }
    }
    return result;
  }

  load() {
    if (!fs.existsSync(this.file)) {
      const seeded = normalizeState(seedState());
      atomicWriteJson(this.file, this.encryptSecrets(seeded));
      return seeded;
    }
    const stat = fs.statSync(this.file);
    if (!stat.isFile() || stat.size > MAX_STATE_BYTES * 2) throw new AppError('Invalid state.json file', 'INVALID_STATE');
    let parsed;
    try { parsed = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch { throw new AppError('state.json is not valid JSON', 'INVALID_STATE'); }
    return normalizeState(this.decryptSecrets(parsed));
  }

  get() {
    return cloneData(this.state, 'state');
  }

  getState() {
    const state = this.get();
    addSecretFlags(state);
    return stripSecrets(state);
  }

  exportState(includeSecrets = false) {
    if (!includeSecrets) return this.getState();
    return cloneData(this.state, 'state');
  }

  persistState(next) {
    const serialized = this.encryptSecrets(next);
    const bytes = Buffer.byteLength(JSON.stringify(serialized, null, 2), 'utf8');
    if (bytes > MAX_STATE_BYTES * 2) throw new AppError('State is too large', 'STATE_TOO_LARGE');
    atomicWriteJson(this.file, serialized);
    this.state = next;
  }

  saveState(patch) {
    object(patch, 'patch', MAX_STATE_BYTES);
    const safePatch = cloneData(patch, 'patch');
    const operation = this.writeTail.then(() => {
      this.persistState(mergePatch(this.state, safePatch));
      return this.getState();
    });
    this.writeTail = operation.catch(() => {});
    return operation;
  }

  replaceState(value) {
    const replacement = normalizeState(this.decryptSecrets(cloneData(value, 'imported state', 0, { count: 0 })));
    const operation = this.writeTail.then(() => {
      this.persistState(replacement);
      return this.getState();
    });
    this.writeTail = operation.catch(() => {});
    return operation;
  }

  updateHostConnection(hostId, data) {
    return this.saveState({ hosts: this.state.hosts.map((host) => host.id === hostId ? { ...host, ...data } : host) });
  }

  getResolvedHost(hostId, overrides = {}) {
    identifier(hostId, 'hostId');
    object(overrides, 'options', 128 * 1024);
    const host = this.state.hosts.find((item) => item.id === hostId);
    if (!host) throw new AppError(`Unknown host: ${hostId}`, 'NOT_FOUND');
    const credential = host.credentialId ? this.state.credentials.find((item) => item.id === host.credentialId) : null;
    const result = cloneData(host, 'host');
    if (credential) {
      if (!result.username) result.username = credential.username || '';
      if (!result.authType || result.authType === 'password') result.authType = credential.authType || result.authType;
      for (const key of SECRET_KEYS) if (!result[key] && credential[key]) result[key] = credential[key];
    }
    for (const key of ['password', 'privateKey', 'passphrase', 'username', 'authType']) {
      if (overrides[key] !== undefined && overrides[key] !== '') result[key] = overrides[key];
    }
    if (overrides.credentialId !== undefined && overrides.credentialId !== '') {
      identifier(overrides.credentialId, 'options.credentialId');
      const alternate = this.state.credentials.find((item) => item.id === overrides.credentialId);
      if (!alternate) throw new AppError('Unknown credential', 'NOT_FOUND');
      for (const key of SECRET_KEYS) if (!result[key]) result[key] = alternate[key];
      result.credentialId = alternate.id;
    }
    for (const key of ['password', 'privateKey', 'passphrase']) normalizeSecret(result[key], `resolved host ${key}`);
    text(result.username || '', 'resolved host username', { max: 256 });
    oneOf(result.authType || 'password', 'resolved host authType', ['password', 'key', 'agent']);
    return result;
  }

  getSqlConnection(connectionId) {
    identifier(connectionId, 'connectionId');
    const connection = this.state.sqlConnections.find((item) => item.id === connectionId);
    if (!connection) throw new AppError(`Unknown SQL connection: ${connectionId}`, 'NOT_FOUND');
    return cloneData(connection, 'SQL connection');
  }

  secretValues() {
    const values = [];
    const visit = (item) => {
      if (Array.isArray(item)) item.forEach(visit);
      else if (item && typeof item === 'object') for (const [key, value] of Object.entries(item)) {
        if (SECRET_KEYS.has(key) && typeof value === 'string' && value.length >= 4) values.push(value);
        else visit(value);
      }
    };
    visit(this.state);
    return [...new Set(values)].sort((a, b) => b.length - a.length);
  }
}

module.exports = { Store, seedState, normalizeState, ENCRYPTED_MARKER };
