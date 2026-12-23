'use strict';

const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { finished } = require('node:stream/promises');
const { Client, utils: sshUtils } = require('ssh2');
const Zmodem = require('zmodem.js');
const { SerialPort } = require('serialport');
const {
  AppError,
  absolutePath,
  array,
  assertNoSymlinkComponents,
  bool,
  canonicalize,
  cloneData,
  identifier,
  int,
  invalid,
  isWithin,
  object,
  oneOf,
  randomId,
  safeError,
  text
} = require('./common.cjs');
const { collectMonitor, listProcesses, killProcess } = require('./monitor.cjs');

const MAX_DATA_BYTES = 1024 * 1024;

function hostKeyId(host, port) {
  return `[${host}]:${port}`;
}

function hostKeyHash(key) {
  return `SHA256:${crypto.createHash('sha256').update(key).digest('base64').replace(/=+$/, '')}`;
}

function remotePath(value, name = 'path') {
  const result = text(value, name, { min: 1, max: 4096, allowEmpty: false });
  const normalized = path.posix.resolve('/', path.posix.normalize(result));
  return normalized === '/' ? '/' : normalized.replace(/\/$/, '');
}

function endpoint(value, name) {
  const result = text(value, name, { min: 1, max: 253, allowEmpty: false });
  if (/[\s\r\n\0]/.test(result)) invalid(`${name} contains whitespace`);
  return result;
}

async function zmodemTimeout(promise, label, timeout = 60000) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new AppError(`${label} timed out`, 'ZMODEM_TIMEOUT')), timeout); }),
    ]);
  } finally { clearTimeout(timer); }
}

function redactBuffer(session, chunk) {
  if (!session.logWrite || !session.logSecrets?.length || !chunk.length) return chunk;
  const secrets = session.logSecrets.map((secret) => Buffer.from(secret, 'utf8')).filter((secret) => secret.length >= 4);
  if (!secrets.length) return chunk;
  const overlap = session.logTail?.length ? session.logTail : Buffer.alloc(0);
  const combined = Buffer.concat([overlap, chunk]);
  let output = combined;
  for (const secret of secrets) {
    let offset = 0;
    while (offset < output.length) {
      const found = output.indexOf(secret, offset);
      if (found < 0) break;
      output = Buffer.concat([output.subarray(0, found), Buffer.from('***'), output.subarray(found + secret.length)]);
      offset = found + 3;
    }
  }
  const longest = Math.max(...secrets.map((secret) => secret.length));
  session.logTail = output.subarray(Math.max(0, output.length - longest + 1));
  if (overlap.length) output = output.subarray(overlap.length);
  return output;
}

class SessionManager {
  constructor({ store, userData, paths, emit }) {
    this.store = store;
    this.paths = paths;
    this.userData = path.resolve(userData);
    this.logDirectory = path.join(this.userData, 'session-logs');
    this.emit = emit;
    this.sessions = new Map();
    this.forwards = new Map();
    this.transfers = new Map();
    this.hostKeyRequests = new Map();
    this.rdpFiles = new Set();
    fs.mkdirSync(this.logDirectory, { recursive: true, mode: 0o700 });
  }

  report(record, status, message, code) {
    this.emit('ssh:status', {
      sessionId: record.id,
      status,
      ...(message ? { message: safeError(new Error(message), record.secrets || []).error } : {})
    });
    if (code) console.error(`[ShellScope] SSH ${record.id} ${status}: ${safeError(Object.assign(new Error(message), { code }), record.secrets || []).error}`);
  }

  getSsh(sessionId) {
    identifier(sessionId, 'sessionId');
    const session = this.sessions.get(sessionId);
    if (!session || session.kind !== 'ssh' || session.closed || !session.ready) throw new AppError('SSH session is not connected', 'SESSION_NOT_CONNECTED');
    return session;
  }

  sshConfig(host, options = {}) {
    object(options, 'options', 128 * 1024);
    const config = {
      host: endpoint(host.host, 'host.host'),
      port: int(host.port, 'host.port', { min: 1, max: 65535 }),
      username: text(host.username || '', 'host.username', { max: 256 }),
      readyTimeout: int(options.timeoutMs || 35000, 'options.timeoutMs', { min: 3000, max: 60000 }),
      keepaliveInterval: 15000,
      keepaliveCountMax: 3,
      tryKeyboard: true
    };
    if (host.authType === 'password') {
      if (!host.password) throw new AppError('This host has no password; select a credential or use key/agent authentication', 'AUTH_REQUIRED');
      config.password = host.password;
    } else if (host.authType === 'key') {
      if (!host.privateKey) throw new AppError('This host has no private key; select a credential or provide a key', 'AUTH_REQUIRED');
      let parsed;
      try { parsed = sshUtils.parseKey(host.privateKey, host.passphrase || undefined); } catch { throw new AppError('Private key or passphrase is invalid', 'INVALID_PRIVATE_KEY'); }
      if (parsed instanceof Error) throw new AppError('Private key or passphrase is invalid', 'INVALID_PRIVATE_KEY');
      config.privateKey = host.privateKey;
      if (host.passphrase) config.passphrase = host.passphrase;
    } else if (host.authType === 'agent') {
      if (options.agent !== undefined) {
        const agent = text(options.agent, 'options.agent', { min: 1, max: 4096, allowEmpty: false });
        if (process.platform !== 'win32' || (agent !== 'pageant' && !/^\\\\\.\\pipe\\[^\r\n]+$/i.test(agent))) {
          throw new AppError('Custom agents are only supported as pageant or a Windows named pipe', 'INVALID_AGENT');
        }
        config.agent = agent;
      } else {
        config.agent = process.platform === 'win32' ? 'pageant' : process.env.SSH_AUTH_SOCK;
      }
      if (!config.agent) throw new AppError('No SSH agent is available (SSH_AUTH_SOCK or Pageant)', 'AGENT_UNAVAILABLE');
    } else {
      throw new AppError('Unsupported SSH authentication type', 'INVALID_AUTH_TYPE');
    }
    return config;
  }

  async verifyHostKey(record, host, key) {
    const port = host.port;
    const id = hostKeyId(host.host, port);
    const hash = hostKeyHash(key);
    const known = this.store.get().knownHosts[id];
    if (known) {
      let matches = false;
      try { matches = Buffer.from(known.key, 'base64').equals(key); } catch { matches = false; }
      if (matches) return true;
    }
    if (host.trustHostKey) {
      try {
        await this.store.saveState({ knownHosts: { ...this.store.get().knownHosts, [id]: { host: host.host, port, key: key.toString('base64'), hash, addedAt: new Date().toISOString() } } });
        return true;
      } catch (error) {
        this.report(record, 'error', `Unable to save trusted host key: ${error.message}`);
        return false;
      }
    }
    if (record.closed) return false;
    const requestId = randomId('hostkey');
    return new Promise((resolve) => {
      const request = {
        requestId,
        record,
        host: host.host,
        port,
        hash,
        key,
        resolve,
        settled: false,
        timer: setTimeout(() => {
          if (request.settled) return;
          this.emit('ssh:status', { sessionId: record.id, status: 'error', message: 'Host key confirmation timed out' });
          this.settleHostKey(request, false);
        }, 30000)
      };
      request.timer.unref();
      this.hostKeyRequests.set(requestId, request);
      this.emit('ssh:hostkey', { requestId, host: host.host, port, hash, ...(known ? { changed: true } : {}) });
    });
  }

  settleHostKey(request, accepted) {
    if (request.settled) return;
    request.settled = true;
    clearTimeout(request.timer);
    this.hostKeyRequests.delete(request.requestId);
    request.resolve(accepted);
  }

  async sshResolveHostKey(requestId, accept) {
    identifier(requestId, 'requestId');
    bool(accept, 'accept');
    const request = this.hostKeyRequests.get(requestId);
    if (!request || request.settled || request.record.closed) throw new AppError('Host key request is no longer pending', 'NOT_FOUND');
    clearTimeout(request.timer);
    if (!accept) {
      this.settleHostKey(request, false);
      return { requestId, accepted: false };
    }
    try {
      const knownHosts = this.store.get().knownHosts;
      knownHosts[hostKeyId(request.host, request.port)] = {
        host: request.host,
        port: request.port,
        key: request.key.toString('base64'),
        hash: request.hash,
        addedAt: new Date().toISOString()
      };
      await this.store.saveState({ knownHosts });
    } catch (error) {
      this.settleHostKey(request, false);
      this.report(request.record, 'error', `Unable to save host key: ${error.message}`);
      throw error;
    }
    this.settleHostKey(request, true);
    return { requestId, accepted: true };
  }

  makeClient(record, host) {
    const client = new Client();
    const config = this.sshConfig(host, record.options);
    config.hostVerifier = (key, verify) => {
      this.verifyHostKey(record, host, key).then((accepted) => verify(accepted)).catch((error) => {
        this.report(record, 'error', error.message);
        verify(false);
      });
    };
    client.on('keyboard-interactive', (name, instructions, lang, prompts, finish) => {
      const answers = prompts.map((prompt, index) => {
        const question = String(prompt.prompt || '').toLowerCase();
        if (question.includes('passphrase')) return host.passphrase || '';
        if (index === 0 && host.password) return host.password;
        return '';
      });
      finish(answers);
    });
    client.on('x11', (_info, accept, reject) => this.bridgeX11(record, accept, reject));
    client.on('error', (error) => {
      record.connectReject?.(error);
      if (!record.closed) {
        this.report(record, 'error', error.message);
        this.finishSsh(record, 'error', error.message).catch((cleanupError) => console.error('[ShellScope]', safeError(cleanupError, record.secrets).error));
      }
    });
    client.on('close', () => {
      if (!record.closed) this.finishSsh(record, 'disconnected', 'SSH connection closed').catch((error) => console.error('[ShellScope]', safeError(error, record.secrets).error));
    });
    record.conn = client;
    return { client, config };
  }

  bridgeX11(session, accept, reject) {
    if (!session.x11?.enabled || session.closed) { reject?.(); return; }
    const socket = net.createConnection({ host: '127.0.0.1', port: 6000 + session.x11.screen });
    const timer = setTimeout(() => {
      socket.destroy();
      reject?.();
    }, 5000);
    socket.once('connect', () => {
      clearTimeout(timer);
      if (session.closed) { socket.destroy(); reject?.(); return; }
      const channel = accept();
      session.x11.sockets.add(socket);
      const cleanup = () => {
        clearTimeout(timer);
        session.x11.sockets.delete(socket);
        socket.destroy();
        channel.destroy();
      };
      socket.on('error', cleanup);
      channel.on('error', cleanup);
      socket.on('close', cleanup);
      channel.on('close', cleanup);
      socket.pipe(channel).pipe(socket);
    });
    socket.on('error', () => { clearTimeout(timer); reject?.(); });
  }

  async connectDirect(record, host, depth, socket) {
    if (depth > 4) throw new AppError('Too many nested jump hosts', 'JUMP_HOST_LIMIT');
    const { client, config } = this.makeClient(record, host);
    if (socket) config.sock = socket;
    const ready = new Promise((resolve, reject) => {
      record.connectResolve = resolve;
      record.connectReject = reject;
      client.once('ready', resolve);
    });
    try {
      client.connect(config);
      await ready;
    } finally {
      record.connectResolve = undefined;
      record.connectReject = undefined;
    }
    record.jumps.push(client);
    return client;
  }

  forwardOut(client, host, port, timeoutMs = 20000) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new AppError('Jump host forwarding timed out', 'FORWARD_TIMEOUT'));
      }, timeoutMs);
      client.forwardOut('127.0.0.1', 0, host, port, (error, stream) => {
        if (settled) {
          stream?.destroy();
          return;
        }
        settled = true;
        clearTimeout(timer);
        if (error) reject(error);
        else resolve(stream);
      });
    });
  }

  async connectRecord(record, host, depth = 0) {
    if (record.closed) throw new AppError('SSH connection was cancelled', 'SESSION_CLOSED');
    if (!host.jumpHostId) return this.connectDirect(record, host, depth);
    const jumpHost = this.store.getResolvedHost(host.jumpHostId, {});
    if (jumpHost.protocol !== 'SSH') throw new AppError('Jump host must use SSH', 'INVALID_JUMP_HOST');
    const jump = await this.connectRecord(record, jumpHost, depth + 1);
    const socket = await this.forwardOut(jump, host.host, host.port, record.options.timeoutMs || 35000);
    socket.on('error', (error) => {
      if (!record.closed) this.report(record, 'error', `Jump socket: ${error.message}`);
    });
    return this.connectDirect(record, host, depth, socket);
  }

  async sshConnect(hostId, options = {}) {
    identifier(hostId, 'hostId');
    object(options, 'options', 128 * 1024);
    const cols = int(options.cols ?? 100, 'options.cols', { min: 20, max: 500 });
    const rows = int(options.rows ?? 30, 'options.rows', { min: 5, max: 300 });
    const x11Enabled = bool(options.x11 ?? false, 'options.x11');
    const x11Screen = int(options.x11Screen ?? 0, 'options.x11Screen', { min: 0, max: 1000 });
    if (options.terminal && options.terminal !== 'xterm-256color') invalid('Only xterm-256color terminals are supported');
    const host = this.store.getResolvedHost(hostId, options);
    if (host.protocol !== 'SSH') throw new AppError('Selected host is not an SSH host', 'INVALID_PROTOCOL');
    const session = {
      id: randomId('ssh'),
      kind: 'ssh',
      hostId,
      host,
      options: { ...options, cols, rows },
      conn: null,
      jumps: [],
      stream: null,
      sftp: null,
      sftpPromise: null,
      forwards: new Set(),
      transfers: new Set(),
      x11: { enabled: x11Enabled, screen: x11Screen, cookie: crypto.randomBytes(16).toString('hex'), sockets: new Set() },
      zmodemSentry: null,
      zmodemOffers: new Map(),
      zmodemSendPath: '',
      zmodemSendDetection: null,
      zmodemWriteTail: Promise.resolve(),
      pwdPending: null,
      ready: false,
      closed: false,
      logWrite: null,
      logSecrets: this.store.secretValues(),
      secrets: [host.password, host.privateKey, host.passphrase].filter(Boolean)
    };
    if (options.password) session.secrets.push(options.password);
    if (options.privateKey) session.secrets.push(options.privateKey);
    if (options.passphrase) session.secrets.push(options.passphrase);
    this.sessions.set(session.id, session);
    this.report(session, 'connecting', `Connecting to ${host.name}`);
    const started = Date.now();
    try {
      const client = await this.connectRecord(session, host);
      if (session.closed) throw new AppError('SSH connection was cancelled', 'SESSION_CLOSED');
      const stream = await new Promise((resolve, reject) => {
        const shellOptions = { term: 'xterm-256color', cols, rows, width: cols * 8, height: rows * 16 };
        if (x11Enabled) shellOptions.x11 = { cookie: session.x11.cookie, screen: x11Screen };
        client.shell(shellOptions, (error, channel) => error ? reject(error) : resolve(channel));
      });
      session.stream = stream;
      stream.on('data', (data) => {
        if (session.closed) return;
        const output = this.captureCurrentPath(session, data);
        if (!output.length) return;
        try {
          if (session.zmodemSentry) session.zmodemSentry.consume(output);
          else this.emit('ssh:data', { sessionId: session.id, dataBase64: output.toString('base64') });
        } catch (error) { this.zmodemFail(session, error); }
        this.writeLog(session, output);
      });
      stream.stderr.on('data', (data) => {
        if (session.closed) return;
        this.emit('ssh:data', { sessionId: session.id, dataBase64: data.toString('base64') });
        this.writeLog(session, data);
      });
      stream.on('error', (error) => this.report(session, 'error', error.message));
      stream.on('close', () => {
        if (!session.closed) this.finishSsh(session, 'disconnected', 'SSH shell closed').catch((error) => console.error('[ShellScope]', safeError(error, session.secrets).error));
      });
      session.zmodemSentry = this.createZmodemSentry(session);
      session.ready = true;
      this.report(session, 'connected');
      this.store.updateHostConnection(hostId, { lastConnected: new Date().toISOString(), latency: Date.now() - started }).catch((error) => this.report(session, 'error', `Unable to update connection history: ${error.message}`));
      if (this.store.get().settings.recording) {
        try { await this.sessionStartLog(session.id); } catch (error) { this.report(session, 'error', `Unable to start session recording: ${error.message}`); }
      }
      return { sessionId: session.id, hostId, host: host.name, cols, rows, x11: x11Enabled ? { screen: x11Screen, port: 6000 + x11Screen } : null };
    } catch (error) {
      await this.finishSsh(session, 'error', error.message);
      throw error;
    }
  }

  sshWrite(sessionId, data) {
    const session = this.getSsh(sessionId);
    text(data, 'data', { min: 1, max: MAX_DATA_BYTES, allowEmpty: false });
    const bytes = Buffer.from(data, 'utf8');
    if (bytes.length > MAX_DATA_BYTES) invalid('data is too large');
    session.stream.write(bytes);
    this.writeLog(session, bytes);
    return { sessionId, bytes: bytes.length };
  }

  sshCurrentPath(sessionId) {
    const session = this.getSsh(sessionId);
    if (session.pwdPending) return session.pwdPending.promise;
    const token = `__SHELLSCOPE_PWD_${crypto.randomBytes(6).toString('hex')}__`;
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
    const pending = { token, promise, resolve, reject, carry: Buffer.alloc(0), timer: null };
    pending.timer = setTimeout(() => this.cancelPwd(session, new AppError('Current directory probe timed out', 'PWD_TIMEOUT')), 5000);
    session.pwdPending = pending;
    session.stream.write(String.raw`printf '\n${token}%s\n' "$PWD"` + '\r', (error) => {
      if (error) this.cancelPwd(session, error);
    });
    return promise;
  }

  captureCurrentPath(session, chunk) {
    const pending = session.pwdPending;
    if (!pending) return chunk;
    const combined = Buffer.concat([pending.carry, chunk]);
    const marker = Buffer.from(pending.token);
    let offset = 0;
    while ((offset = combined.indexOf(marker, offset)) >= 0) {
      const valueStart = offset + marker.length;
      const lineEnd = combined.indexOf(0x0a, valueStart);
      if (lineEnd >= 0) {
        const value = combined.subarray(valueStart, lineEnd).toString('utf8').replace(/\r$/, '');
        if (value.startsWith('/')) {
          clearTimeout(pending.timer);
          session.pwdPending = null;
          pending.resolve(value);
          return Buffer.concat([combined.subarray(0, offset), combined.subarray(lineEnd + 1)]);
        }
      }
      offset = valueStart;
    }
    if (combined.length > 2 * 1024 * 1024) {
      clearTimeout(pending.timer);
      session.pwdPending = null;
      pending.reject(new AppError('Current directory probe output exceeded the limit', 'PWD_OUTPUT_LIMIT'));
      return combined;
    }
    pending.carry = combined;
    return Buffer.alloc(0);
  }

  cancelPwd(session, error) {
    const pending = session.pwdPending;
    if (!pending) return;
    clearTimeout(pending.timer);
    session.pwdPending = null;
    if (pending.carry.length) {
      this.emit('ssh:data', { sessionId: session.id, dataBase64: pending.carry.toString('base64') });
      this.writeLog(session, pending.carry);
    }
    pending.reject(error);
  }

  sshResize(sessionId, cols, rows) {
    const session = this.getSsh(sessionId);
    const width = int(cols, 'cols', { min: 20, max: 500 });
    const height = int(rows, 'rows', { min: 5, max: 300 });
    session.stream.setWindow(height, width, 0, 0);
    return { sessionId, cols: width, rows: height };
  }

  createZmodemSentry(session) {
    return new Zmodem.Sentry({
      to_terminal: (octets) => {
        if (!session.closed) this.emit('ssh:data', { sessionId: session.id, dataBase64: Buffer.from(octets).toString('base64') });
      },
      sender: (octets) => {
        const bytes = Buffer.from(octets);
        session.zmodemWriteTail = session.zmodemWriteTail.then(() => new Promise((resolve, reject) => {
          if (session.closed || !session.stream || session.stream.destroyed) { reject(new AppError('SSH session is not connected', 'SESSION_NOT_CONNECTED')); return; }
          session.stream.write(bytes, (error) => error ? reject(error) : resolve());
        })).catch(() => {});
      },
      on_detect: (detection) => this.handleZmodemDetection(session, detection),
      on_retract: () => {},
    });
  }

  handleZmodemDetection(session, detection) {
    if (detection.get_session_role() === 'receive') {
      const zsession = detection.confirm();
      zsession.on('offer', (offer) => this.handleZmodemOffer(session, offer));
      zsession.on('session_end', () => {
        for (const record of session.zmodemOffers.values()) clearTimeout(record.timer);
        session.zmodemOffers.clear();
        this.emit('zmodem:status', { sessionId: session.id, status: 'idle' });
      });
      try { zsession.start(); }
      catch (error) { this.zmodemFail(session, error); }
      return;
    }
    session.zmodemSendDetection = detection;
    this.emit('zmodem:status', { sessionId: session.id, status: 'waiting', message: '等待选择要发送的文件' });
    if (session.zmodemSendPath) this.beginZmodemSend(session).catch((error) => this.zmodemFail(session, error));
  }

  handleZmodemOffer(session, offer) {
    const details = offer.get_details();
    const name = path.posix.basename(String(details.name || '').replace(/\\/g, '/'));
    if (!name || name === '.' || name === '..') { offer.skip(); return; }
    const offerId = randomId('zmodem');
    const record = { offer, name, size: details.size, timer: null };
    record.timer = setTimeout(() => {
      if (session.zmodemOffers.get(offerId) !== record) return;
      session.zmodemOffers.delete(offerId);
      try { offer.skip(); } catch { /* Offer may already be complete. */ }
      this.emit('zmodem:status', { sessionId: session.id, status: 'error', message: '文件接收确认已超时' });
    }, 60000);
    record.timer.unref?.();
    session.zmodemOffers.set(offerId, record);
    this.emit('zmodem:offer', { sessionId: session.id, offerId, name, size: details.size ?? null });
  }

  async zmodemAccept(sessionId, offerId, localPath) {
    const session = this.getSsh(sessionId);
    identifier(offerId, 'offerId');
    const record = session.zmodemOffers.get(offerId);
    if (!record) throw new AppError('ZMODEM offer is no longer pending', 'NOT_FOUND');
    const canonical = await canonicalize(absolutePath(localPath, 'localPath'));
    if (this.paths.grants.get(canonical) !== 'file') throw new AppError('Local file access was not granted by a save dialog', 'PATH_DENIED');
    await assertNoSymlinkComponents(path.dirname(canonical), canonical);
    clearTimeout(record.timer);
    session.zmodemOffers.delete(offerId);
    const temporary = path.join(path.dirname(canonical), `.${path.basename(canonical)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
    let fd;
    let received = 0;
    try {
      fd = fs.openSync(temporary, 'wx', 0o600);
      await zmodemTimeout(record.offer.accept({
        on_input: (payload) => {
          const bytes = Buffer.from(payload);
          fs.writeSync(fd, bytes);
          received += bytes.length;
          this.emit('zmodem:status', { sessionId, offerId, status: 'receiving', name: record.name, received, total: record.size });
        },
      }), 'ZMODEM receive', 300000);
      if (record.size !== null && record.size !== undefined && received !== record.size) throw new AppError('ZMODEM file size mismatch', 'ZMODEM_INCOMPLETE');
      fs.closeSync(fd);
      fd = undefined;
      await fs.promises.rm(canonical, { force: true });
      fs.renameSync(temporary, canonical);
      this.emit('zmodem:status', { sessionId, offerId, status: 'complete', name: record.name, path: canonical, bytes: received });
      return { sessionId, offerId, path: canonical, bytes: received };
    } catch (error) {
      try { record.offer.skip(); } catch { /* Transfer may already be complete. */ }
      this.zmodemFail(session, error);
      throw error;
    } finally {
      if (fd !== undefined) try { fs.closeSync(fd); } catch { /* Best-effort cleanup. */ }
      try { fs.unlinkSync(temporary); } catch { /* Temporary file may already be renamed. */ }
    }
  }

  zmodemReject(sessionId, offerId) {
    const session = this.getSsh(sessionId);
    identifier(offerId, 'offerId');
    const record = session.zmodemOffers.get(offerId);
    if (!record) return { sessionId, offerId, rejected: false };
    clearTimeout(record.timer);
    session.zmodemOffers.delete(offerId);
    record.offer.skip();
    this.emit('zmodem:status', { sessionId, offerId, status: 'rejected', name: record.name });
    return { sessionId, offerId, rejected: true };
  }

  async zmodemSend(sessionId, localPath) {
    const session = this.getSsh(sessionId);
    const selected = await this.paths.existingFileOrDirectory(localPath);
    const stat = await fs.promises.stat(selected);
    if (!stat.isFile()) throw new AppError('ZMODEM upload requires a regular file', 'INVALID_FILE');
    session.zmodemSendPath = selected;
    this.emit('zmodem:status', { sessionId, status: 'waiting', message: '已选择文件，等待远端 rz' });
    if (session.zmodemSendDetection) await this.beginZmodemSend(session);
    return { sessionId, waiting: !session.zmodemSendDetection };
  }

  async beginZmodemSend(session) {
    const detection = session.zmodemSendDetection;
    const filePath = session.zmodemSendPath;
    if (!detection || !filePath) return;
    session.zmodemSendDetection = null;
    session.zmodemSendPath = '';
    const zsession = detection.confirm();
    const stat = await fs.promises.stat(filePath);
    const name = path.basename(filePath);
    this.emit('zmodem:status', { sessionId: session.id, status: 'sending', name, total: stat.size });
    const transfer = await zmodemTimeout(zsession.send_offer({
      name,
      size: stat.size,
      mtime: Math.floor(stat.mtimeMs / 1000),
      mode: 0o644,
      files_remaining: 1,
      bytes_remaining: stat.size,
    }), 'ZMODEM upload negotiation');
    if (!transfer) { await zsession.close(); return; }
    let sent = 0;
    for await (const chunk of fs.createReadStream(filePath, { highWaterMark: 8192 })) {
      await transfer.send(chunk);
      sent += chunk.length;
      this.emit('zmodem:status', { sessionId: session.id, status: 'sending', name, sent, total: stat.size });
    }
    await transfer.end();
    await zmodemTimeout(zsession.close(), 'ZMODEM upload close');
    this.emit('zmodem:status', { sessionId: session.id, status: 'complete', name, path: filePath, bytes: sent });
    return { sessionId: session.id, name, bytes: sent };
  }

  zmodemFail(session, error) {
    const message = safeError(error, session.secrets).error;
    this.emit('zmodem:status', { sessionId: session.id, status: 'error', message });
    try { session.zmodemSentry?.get_confirmed_session()?.abort(); } catch { /* Session may already be closed. */ }
  }

  clearZmodem(session) {
    for (const record of session.zmodemOffers?.values() || []) clearTimeout(record.timer);
    session.zmodemOffers?.clear();
    session.zmodemSendDetection = null;
    session.zmodemSendPath = '';
    try { session.zmodemSentry?.get_confirmed_session()?.abort(); } catch { /* Session may already be closed. */ }
  }

  async sshDisconnect(sessionId) {
    identifier(sessionId, 'sessionId');
    const session = this.sessions.get(sessionId);
    if (!session || session.kind !== 'ssh') throw new AppError('Unknown SSH session', 'NOT_FOUND');
    await this.finishSsh(session, 'disconnected', 'Disconnected by user');
    return { sessionId, disconnected: true };
  }

  async runExec(session, command, timeoutMs = 30000) {
    if (!session.conn || session.closed || !session.ready) throw new AppError('SSH session is not connected', 'SESSION_NOT_CONNECTED');
    text(command, 'command', { min: 1, max: 128 * 1024, allowEmpty: false });
    const timeout = int(timeoutMs, 'timeoutMs', { min: 100, max: 300000 });
    return new Promise((resolve, reject) => {
      let stdout = Buffer.alloc(0);
      let stderr = Buffer.alloc(0);
      let settled = false;
      const finish = (error, result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error) reject(error);
        else resolve(result);
      };
      const timer = setTimeout(() => {
        try { stream.close(); } catch { /* Channel may already be closed. */ }
        finish(new AppError(`Command timed out after ${timeout} ms`, 'COMMAND_TIMEOUT'));
      }, timeout);
      let stream;
      try {
        stream = session.conn.exec(command, { maxDataSize: 4 * 1024 * 1024 }, (error, channel) => {
          if (error) {
            finish(error);
            return;
          }
          stream = channel;
          channel.on('data', (data) => {
            stdout = Buffer.concat([stdout, data]);
            if (stdout.length + stderr.length > 4 * 1024 * 1024) {
              channel.close();
              finish(new AppError('Command output exceeded the 4 MiB limit', 'OUTPUT_TOO_LARGE'));
            }
          });
          channel.stderr.on('data', (data) => {
            stderr = Buffer.concat([stderr, data]);
            if (stdout.length + stderr.length > 4 * 1024 * 1024) {
              channel.close();
              finish(new AppError('Command output exceeded the 4 MiB limit', 'OUTPUT_TOO_LARGE'));
            }
          });
          channel.on('error', (streamError) => finish(streamError));
          channel.on('close', (code, signal) => {
            if (code === null || code === undefined) finish(new AppError(`Command terminated by ${signal || 'remote close'}`, 'COMMAND_FAILED'));
            else finish(null, { stdout: stdout.toString('utf8'), stderr: stderr.toString('utf8'), code });
          });
        });
      } catch (error) {
        finish(error);
      }
    });
  }

  async sshExecute(hostId, command, timeoutMs = 30000) {
    identifier(hostId, 'hostId');
    const batch = Array.isArray(command);
    const commands = batch ? array(command, 'command', { min: 1, max: 50 }) : [text(command, 'command', { min: 1, max: 128 * 1024, allowEmpty: false })];
    commands.forEach((item) => text(item, 'command', { min: 1, max: 128 * 1024, allowEmpty: false }));
    const timeout = int(timeoutMs, 'timeoutMs', { min: 100, max: 300000 });
    const host = this.store.getResolvedHost(hostId, {});
    if (host.protocol !== 'SSH') throw new AppError('Selected host is not an SSH host', 'INVALID_PROTOCOL');
    const session = {
      id: randomId('exec'), kind: 'ssh-exec', hostId, host, options: { timeoutMs: Math.min(Math.max(timeout, 35000), 60000) },
      conn: null, jumps: [], stream: null, sftp: null, sftpPromise: null, forwards: new Set(), transfers: new Set(),
      ready: false, closed: false, logWrite: null, secrets: [host.password, host.privateKey, host.passphrase].filter(Boolean)
    };
    this.sessions.set(session.id, session);
    try {
      await this.connectRecord(session, host);
      session.ready = true;
      const results = [];
      for (const item of commands) results.push(await this.runExec(session, item, timeout));
      if (!batch) return results[0];
      return {
        results,
        stdout: results.map((item) => item.stdout).join(''),
        stderr: results.map((item) => item.stderr).join(''),
        code: results.find((item) => item.code !== 0)?.code ?? 0
      };
    } catch (error) {
      await this.finishSsh(session, 'error', error.message);
      throw error;
    } finally {
      await this.finishSsh(session, 'disconnected', 'Execution connection closed');
    }
  }

  async getSftp(sessionId) {
    const session = this.getSsh(sessionId);
    if (session.sftp) return session.sftp;
    if (!session.sftpPromise) {
      session.sftpPromise = new Promise((resolve, reject) => {
        session.conn.sftp((error, sftp) => {
          if (error) reject(error);
          else {
            sftp.on('close', () => { session.sftp = null; session.sftpPromise = null; });
            session.sftp = sftp;
            resolve(sftp);
          }
        });
      });
    }
    try { return await session.sftpPromise; } catch (error) { session.sftpPromise = null; throw error; }
  }

  async sftpList(sessionId, pathValue) {
    const sftp = await this.getSftp(sessionId);
    const target = remotePath(pathValue || '/');
    const entries = await new Promise((resolve, reject) => sftp.readdir(target, (error, list) => error ? reject(error) : resolve(list)));
    return entries.map((entry) => ({
      name: entry.filename,
      longname: entry.longname,
      path: path.posix.join(target, entry.filename),
      size: Number(entry.attrs.size || 0),
      modifyTime: entry.attrs.mtime ? new Date(entry.attrs.mtime * 1000).toISOString() : null,
      accessTime: entry.attrs.atime ? new Date(entry.attrs.atime * 1000).toISOString() : null,
      mode: entry.attrs.mode,
      uid: entry.attrs.uid,
      gid: entry.attrs.gid,
      isDirectory: entry.attrs.isDirectory(),
      isFile: entry.attrs.isFile(),
      isSymbolicLink: entry.attrs.isSymbolicLink()
    }));
  }

  async sftpStat(sessionId, pathValue) {
    const sftp = await this.getSftp(sessionId);
    const target = remotePath(pathValue);
    const attrs = await new Promise((resolve, reject) => sftp.stat(target, (error, value) => error ? reject(error) : resolve(value)));
    return { path: target, size: Number(attrs.size || 0), mode: attrs.mode, uid: attrs.uid, gid: attrs.gid, modifyTime: attrs.mtime ? new Date(attrs.mtime * 1000).toISOString() : null, isDirectory: attrs.isDirectory(), isFile: attrs.isFile(), isSymbolicLink: attrs.isSymbolicLink() };
  }

  sftpMkdir(sessionId, pathValue) {
    return this.sftpCall(sessionId, pathValue, 'mkdir', [remotePath(pathValue)]);
  }

  sftpRemove(sessionId, pathValue, isDir) {
    bool(isDir, 'isDir');
    return this.sftpCall(sessionId, pathValue, isDir ? 'rmdir' : 'unlink', [remotePath(pathValue)]);
  }

  sftpRename(sessionId, oldPath, newPath) {
    return this.sftpCall(sessionId, oldPath, 'rename', [remotePath(oldPath, 'oldPath'), remotePath(newPath, 'newPath')]);
  }

  async sftpChmod(sessionId, pathValue, mode) {
    let numeric;
    if (typeof mode === 'string') {
      if (!/^(?:0o)?[0-7]{3,4}$/.test(mode)) invalid('mode must be an octal permission value');
      numeric = Number.parseInt(mode.replace(/^0o/, ''), 8);
    } else numeric = int(mode, 'mode', { min: 0, max: 0o7777 });
    const sftp = await this.getSftp(sessionId);
    const target = remotePath(pathValue);
    await new Promise((resolve, reject) => sftp.chmod(target, numeric, (error) => error ? reject(error) : resolve()));
    return { path: target, mode: numeric };
  }

  async sftpCall(sessionId, pathValue, method, args) {
    const sftp = await this.getSftp(sessionId);
    await new Promise((resolve, reject) => sftp[method](...args, (error) => error ? reject(error) : resolve()));
    return { path: args[0], method };
  }

  emitProgress(transfer, status, extra = {}) {
    this.emit('sftp:progress', {
      transferId: transfer.id,
      sessionId: transfer.sessionId,
      direction: transfer.direction,
      loaded: transfer.loaded,
      total: transfer.total,
      percent: transfer.total > 0 ? Math.min(100, Math.round(transfer.loaded / transfer.total * 1000) / 10) : 0,
      status,
      ...extra
    });
  }

  beginTransfer(session, direction, total, cancel) {
    const transfer = { id: randomId('transfer'), sessionId: session.id, direction, loaded: 0, total, cancelled: false, cancel };
    this.transfers.set(transfer.id, transfer);
    session.transfers.add(transfer.id);
    this.emitProgress(transfer, 'started');
    return transfer;
  }

  endTransfer(transfer) {
    this.transfers.delete(transfer.id);
    const session = this.sessions.get(transfer.sessionId);
    session?.transfers.delete(transfer.id);
  }

  async transferStreams(transfer, streams) {
    const { pipeline } = require('node:stream/promises');
    let lastEmit = 0;
    const counter = new (require('node:stream').Transform)({
      transform: (chunk, encoding, callback) => {
        transfer.loaded += chunk.length;
        if (Date.now() - lastEmit > 100 || transfer.loaded === transfer.total) {
          lastEmit = Date.now();
          this.emitProgress(transfer, transfer.direction === 'upload' ? 'uploading' : 'downloading');
        }
        callback(null, chunk);
      }
    });
    try {
      await pipeline(streams[0], counter, ...streams.slice(1));
      if (transfer.cancelled) throw new AppError('Transfer cancelled', 'TRANSFER_CANCELLED');
      this.emitProgress(transfer, 'completed');
      return { transferId: transfer.id, bytes: transfer.loaded };
    } catch (error) {
      const cancelled = transfer.cancelled;
      for (const stream of streams) {
        try { stream.destroy(); } catch { /* Best-effort cancellation. */ }
      }
      this.emitProgress(transfer, cancelled ? 'cancelled' : 'error', cancelled ? {} : { message: safeError(error).error });
      if (cancelled) throw new AppError('Transfer cancelled', 'TRANSFER_CANCELLED');
      throw error;
    } finally {
      this.endTransfer(transfer);
    }
  }

  async sftpUpload(sessionId, localPath, remotePathValue) {
    const session = this.getSsh(sessionId);
    const local = await this.paths.file(localPath);
    const target = remotePath(remotePathValue, 'remotePath');
    const sftp = await this.getSftp(sessionId);
    const stat = await fs.promises.stat(local);
    if (!stat.isFile() || stat.size > 8 * 1024 * 1024 * 1024) invalid('Upload source must be a regular file smaller than 8 GiB');
    let remoteStream;
    let localStream;
    const transfer = this.beginTransfer(session, 'upload', stat.size, () => {
      transfer.cancelled = true;
      localStream?.destroy();
      remoteStream?.destroy();
    });
    try {
      remoteStream = sftp.createWriteStream(target, { flags: 'w', mode: stat.mode & 0o777 });
      await once(remoteStream, 'open');
      if (transfer.cancelled) throw new AppError('Transfer cancelled', 'TRANSFER_CANCELLED');
      localStream = fs.createReadStream(local);
      const result = await this.transferStreams(transfer, [localStream, remoteStream]);
      return { ...result, localPath: local, remotePath: target };
    } catch (error) {
      localStream?.destroy();
      remoteStream?.destroy();
      if (!this.transfers.has(transfer.id)) throw error;
      this.emitProgress(transfer, 'error', { message: safeError(error).error });
      this.endTransfer(transfer);
      throw error;
    }
  }

  async sftpDownload(sessionId, remotePathValue, localPath) {
    const session = this.getSsh(sessionId);
    const local = await this.paths.file(localPath, { write: true });
    const target = remotePath(remotePathValue, 'remotePath');
    const sftp = await this.getSftp(sessionId);
    const stat = await new Promise((resolve, reject) => sftp.stat(target, (error, value) => error ? reject(error) : resolve(value)));
    if (!stat.isFile() || Number(stat.size) > 8 * 1024 * 1024 * 1024) invalid('Remote path must be a regular file smaller than 8 GiB');
    const temporary = path.join(path.dirname(local), `.${path.basename(local)}.${process.pid}.${crypto.randomBytes(5).toString('hex')}.part`);
    let output;
    let remoteStream;
    const transfer = this.beginTransfer(session, 'download', Number(stat.size || 0), () => {
      transfer.cancelled = true;
      output?.destroy();
      remoteStream?.destroy();
    });
    try {
      remoteStream = sftp.createReadStream(target);
      await once(remoteStream, 'open');
      if (transfer.cancelled) throw new AppError('Transfer cancelled', 'TRANSFER_CANCELLED');
      output = fs.createWriteStream(temporary, { flags: 'wx', mode: 0o600 });
      const result = await this.transferStreams(transfer, [remoteStream, output]);
      await fs.promises.rename(temporary, local);
      return { ...result, localPath: local, remotePath: target };
    } catch (error) {
      output?.destroy();
      remoteStream?.destroy();
      try { await fs.promises.unlink(temporary); } catch { /* Best-effort partial-file cleanup. */ }
      if (!this.transfers.has(transfer.id)) throw error;
      this.emitProgress(transfer, 'error', { message: safeError(error).error });
      this.endTransfer(transfer);
      throw error;
    }
  }

  sftpCancel(transferId) {
    identifier(transferId, 'transferId');
    const transfer = this.transfers.get(transferId);
    if (!transfer) throw new AppError('Unknown or completed transfer', 'NOT_FOUND');
    if (transfer.cancelled) return { transferId, cancelled: true };
    transfer.cancelled = true;
    transfer.cancel();
    this.emitProgress(transfer, 'cancelled');
    return { transferId, cancelled: true };
  }

  sshForward(sessionId, config) {
    const session = this.getSsh(sessionId);
    object(config, 'config', 64 * 1024);
    const type = oneOf(config.type, 'config.type', ['local', 'remote', 'dynamic']);
    const bindHost = endpoint(config.bindHost || '127.0.0.1', 'config.bindHost');
    const bindPort = int(config.bindPort ?? 0, 'config.bindPort', { min: 0, max: 65535 });
    const id = randomId('forward');
    const forward = { id, sessionId: session.id, type, bindHost, bindPort, sockets: new Set(), streams: new Set(), server: null, remoteAddress: null };
    const register = () => {
      this.forwards.set(id, forward);
      session.forwards.add(id);
      return { forwardId: id, type, bindHost, bindPort: forward.boundPort, ...(forward.remoteAddress ? { address: forward.remoteAddress } : {}) };
    };
    if (type === 'local' || type === 'dynamic') {
      const server = net.createServer();
      forward.server = server;
      server.on('connection', (socket) => {
        forward.sockets.add(socket);
        socket.once('close', () => forward.sockets.delete(socket));
        socket.on('error', () => socket.destroy());
        if (type === 'dynamic') this.handleSocks(session, forward, socket);
        else this.connectLocalForward(session, forward, socket, config);
      });
      server.on('error', (error) => this.emit('ssh:status', { sessionId, status: 'error', message: `Forward ${id}: ${error.message}` }));
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(bindPort, bindHost, () => {
          server.removeListener('error', reject);
          forward.boundPort = server.address().port;
          resolve(register());
        });
      });
    }
    const localHost = endpoint(config.localHost || '127.0.0.1', 'config.localHost');
    const localPort = int(config.localPort, 'config.localPort', { min: 1, max: 65535 });
    forward.incomingListener = (info, accept, rejectIncoming) => {
      if (info.destIP !== bindHost || (forward.boundPort !== undefined && info.destPort !== forward.boundPort)) return;
      let socket;
      try { socket = accept(); } catch { rejectIncoming(); return; }
      if (!socket) { rejectIncoming(); return; }
      forward.sockets.add(socket);
      socket.once('close', () => forward.sockets.delete(socket));
      socket.on('error', () => socket.destroy());
      this.connectRemoteForward(session, forward, socket, localHost, localPort);
    };
    session.conn.on('tcp connection', forward.incomingListener);
    return new Promise((resolve, reject) => {
      session.conn.forwardIn(bindHost, bindPort, (error, realPort) => {
        if (error) {
          session.conn.removeListener('tcp connection', forward.incomingListener);
          reject(error);
          return;
        }
        forward.boundPort = realPort;
        forward.remoteAddress = { host: bindHost, port: realPort };
        resolve(register());
      });
    });
  }

  connectLocalForward(session, forward, socket, config) {
    const remoteHost = endpoint(config.remoteHost, 'config.remoteHost');
    const remotePort = int(config.remotePort, 'config.remotePort', { min: 1, max: 65535 });
    session.conn.forwardOut('127.0.0.1', 0, remoteHost, remotePort, (error, stream) => {
      if (error || session.closed || !this.forwards.has(forward.id)) {
        socket.destroy();
        stream?.destroy();
        return;
      }
      forward.streams.add(stream);
      stream.once('close', () => forward.streams.delete(stream));
      this.link(stream, socket);
    });
  }

  connectRemoteForward(session, forward, socket, localHost, localPort) {
    const target = net.createConnection({ host: localHost, port: localPort });
    forward.streams.add(target);
    target.once('close', () => forward.streams.delete(target));
    target.once('connect', () => this.link(target, socket));
    target.once('error', () => { socket.destroy(); target.destroy(); });
  }

  handleSocks(session, forward, socket) {
    let buffer = Buffer.alloc(0);
    let greeted = false;
    const fail = () => socket.destroy();
    socket.on('data', (data) => {
      buffer = Buffer.concat([buffer, data]);
      if (buffer.length > 64 * 1024) return fail();
      if (!greeted) {
        if (buffer.length < 2) return;
        if (buffer[0] !== 5) return fail();
        const methodsLength = buffer[1];
        if (buffer.length < methodsLength + 2) return;
        if (!buffer.subarray(2, 2 + methodsLength).includes(0)) {
          socket.write(Buffer.from([5, 255]));
          return fail();
        }
        socket.write(Buffer.from([5, 0]));
        buffer = buffer.subarray(methodsLength + 2);
        greeted = true;
      }
      if (buffer.length < 4) return;
      const version = buffer[0];
      const command = buffer[1];
      const atyp = buffer[3];
      let offset = 4;
      let host;
      let port;
      if (atyp === 1) {
        if (buffer.length < offset + 6) return;
        host = `${buffer[offset]}.${buffer[offset + 1]}.${buffer[offset + 2]}.${buffer[offset + 3]}`;
        offset += 4;
      } else if (atyp === 3) {
        if (buffer.length < offset + 1) return;
        const length = buffer[offset++];
        if (!length || buffer.length < offset + length + 2) return;
        host = buffer.subarray(offset, offset + length).toString('utf8');
        offset += length;
      } else if (atyp === 4) {
        if (buffer.length < offset + 18) return;
        const groups = [];
        for (let index = 0; index < 8; index += 1) groups.push(buffer.readUInt16BE(offset + index * 2).toString(16));
        host = groups.join(':');
        offset += 16;
      } else return fail();
      if (buffer.length < offset + 2) return;
      port = buffer.readUInt16BE(offset);
      socket.removeAllListeners('data');
      if (version !== 5 || command !== 1) {
        socket.write(Buffer.from([5, 7, 0, 1, 0, 0, 0, 0, 0, 0]));
        return fail();
      }
      try { endpoint(host, 'SOCKS host'); } catch { socket.write(Buffer.from([5, 4, 0, 1, 0, 0, 0, 0, 0, 0])); return fail(); }
      session.conn.forwardOut('127.0.0.1', 0, host, port, (error, stream) => {
        if (error || session.closed || !this.forwards.has(forward.id)) {
          socket.write(Buffer.from([5, 5, 0, 1, 0, 0, 0, 0, 0, 0]));
          socket.destroy();
          stream?.destroy();
          return;
        }
        forward.streams.add(stream);
        stream.once('close', () => forward.streams.delete(stream));
        socket.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
        this.link(stream, socket);
      });
    });
  }

  link(a, b) {
    a.pipe(b);
    b.pipe(a);
    const close = () => { a.destroy(); b.destroy(); };
    a.once('error', close);
    b.once('error', close);
    a.once('close', () => b.destroy());
    b.once('close', () => a.destroy());
  }

  async closeForward(id) {
    identifier(id, 'forwardId');
    const forward = this.forwards.get(id);
    if (!forward) throw new AppError('Unknown or closed forward', 'NOT_FOUND');
    this.forwards.delete(id);
    const session = this.sessions.get(forward.sessionId);
    session?.forwards.delete(id);
    if (forward.incomingListener) session?.conn?.removeListener('tcp connection', forward.incomingListener);
    for (const socket of forward.sockets) socket.destroy();
    for (const stream of forward.streams) stream.destroy();
    if (forward.server) await new Promise((resolve) => forward.server.close(resolve));
    if (forward.remoteAddress) {
      if (session?.conn) await new Promise((resolve) => session.conn.unforwardIn(forward.remoteAddress.host, forward.remoteAddress.port, () => resolve()));
    }
    return { forwardId: id, closed: true };
  }

  sshUnforward(forwardId) {
    return this.closeForward(forwardId);
  }

  writeLog(session, data) {
    if (!session.logWrite || session.closed || !data?.length) return;
    try {
      session.logWrite.write(redactBuffer(session, data));
    } catch (error) {
      session.logWrite = null;
      this.report(session, 'error', `Session log write failed: ${error.message}`);
    }
  }

  async sessionStartLog(sessionId) {
    const session = this.getSsh(sessionId);
    if (session.logWrite) throw new AppError('Session recording is already active', 'ALREADY_RECORDING');
    const id = randomId('history');
    const fileName = `${session.hostId}-${Date.now()}-${session.id}.log`;
    const logPath = path.join(this.logDirectory, fileName);
    if (!isWithin(this.logDirectory, logPath)) invalid('Invalid session log path');
    const output = fs.createWriteStream(logPath, { flags: 'wx', mode: 0o600 });
    output.on('error', (error) => {
      if (session.logWrite === output) session.logWrite = null;
      this.report(session, 'error', `Session log write failed: ${error.message}`);
    });
    session.logWrite = output;
    session.logHistoryId = id;
    session.logFileName = fileName;
    session.logTail = Buffer.alloc(0);
    session.logSecrets = [...new Set([...this.store.secretValues(), ...session.secrets])].filter(Boolean).sort((a, b) => b.length - a.length);
    const history = {
      id,
      sessionId,
      hostId: session.hostId,
      hostName: session.host.name,
      startTime: new Date().toISOString(),
      endTime: null,
      status: 'recording',
      fileName,
      bytes: 0
    };
    output.write(`${JSON.stringify(history)}\n`);
    try { await this.store.saveState({ history: [...this.store.get().history, history] }); } catch (error) {
      session.logWrite = null;
      output.destroy();
      throw error;
    }
    return { historyId: id, sessionId, fileName };
  }

  async sessionStopLog(sessionId) {
    identifier(sessionId, 'sessionId');
    const session = this.sessions.get(sessionId);
    if (!session || session.kind !== 'ssh' || !session.logWrite) return null;
    return this.stopSessionLog(session);
  }

  async stopSessionLog(session) {
    if (!session.logWrite) return null;
    const output = session.logWrite;
    session.logWrite = null;
    output.end();
    await finished(output);
    let size = 0;
    try { size = (await fs.promises.stat(path.join(this.logDirectory, session.logFileName))).size; } catch { /* Metadata can still be finalized. */ }
    const endTime = new Date().toISOString();
    const history = this.store.get().history.map((entry) => entry.id === session.logHistoryId ? { ...entry, endTime, status: 'completed', bytes: size } : entry);
    await this.store.saveState({ history });
    session.logHistoryId = null;
    session.logFileName = null;
    return { historyId: session.logHistoryId || history.find((entry) => entry.sessionId === session.id && entry.endTime === endTime)?.id || null, sessionId: session.id, bytes: size, endTime };
  }

  getSessionHistory() {
    return cloneData(this.store.getState().history, 'history');
  }

  async finishSsh(session, status = 'disconnected', message = '') {
    if (session.closed) return;
    session.closed = true;
    session.ready = false;
    this.sessions.delete(session.id);
    for (const request of this.hostKeyRequests.values()) if (request.record === session) this.settleHostKey(request, false);
    for (const transferId of [...session.transfers]) {
      const transfer = this.transfers.get(transferId);
      if (transfer) { transfer.cancelled = true; transfer.cancel(); this.emitProgress(transfer, 'cancelled'); }
      this.endTransfer(transfer);
    }
    this.cancelPwd(session, new AppError('SSH session closed before the current directory probe completed', 'SESSION_CLOSED'));
    this.clearZmodem(session);
    for (const id of [...session.forwards]) {
      const forward = this.forwards.get(id);
      this.forwards.delete(id);
      if (forward?.incomingListener) session.conn?.removeListener('tcp connection', forward.incomingListener);
      if (forward?.server) forward.server.close();
      if (forward?.remoteAddress && session.conn) session.conn.unforwardIn(forward.remoteAddress.host, forward.remoteAddress.port, () => {});
      for (const socket of forward?.sockets || []) socket.destroy();
      for (const stream of forward?.streams || []) stream.destroy();
    }
    try { if (session.sftp) session.sftp.end(); } catch { /* SFTP may already be closed. */ }
    for (const socket of session.x11?.sockets || []) socket.destroy();
    try { session.stream?.destroy(); } catch { /* Channel may already be closed. */ }
    for (const client of new Set([...session.jumps, session.conn].filter(Boolean))) {
      try { client.end(); } catch { /* Connection may already be closed. */ }
    }
    try { await this.stopSessionLog(session); } catch (error) { console.error('[ShellScope]', safeError(error, session.secrets).error); }
    this.report(session, status, message);
  }

  async monitorCollect(sessionId) {
    this.getSsh(sessionId);
    return collectMonitor((command, timeout) => this.runExec(this.getSsh(sessionId), command, timeout));
  }

  async monitorProcesses(sessionId, options = {}) {
    this.getSsh(sessionId);
    object(options, 'options', 16 * 1024);
    const limit = int(options.limit ?? 300, 'options.limit', { min: 1, max: 2000 });
    return listProcesses((command, timeout) => this.runExec(this.getSsh(sessionId), command, timeout), limit);
  }

  async monitorKill(sessionId, pid) {
    this.getSsh(sessionId);
    const processId = int(pid, 'pid', { min: 2, max: 2147483647 });
    return killProcess((command, timeout) => this.runExec(this.getSsh(sessionId), command, timeout), processId);
  }

  async serialList() {
    return SerialPort.list();
  }

  async serialConnect(config) {
    object(config, 'config', 64 * 1024);
    const serialPath = endpoint(config.path, 'config.path');
    const baudRate = int(config.baudRate ?? 9600, 'config.baudRate', { min: 50, max: 4000000 });
    const dataBits = oneOf(config.dataBits ?? 8, 'config.dataBits', [5, 6, 7, 8]);
    const stopBits = oneOf(config.stopBits ?? 1, 'config.stopBits', [1, 1.5, 2]);
    const parity = oneOf(config.parity ?? 'none', 'config.parity', ['none', 'even', 'odd', 'mark', 'space']);
    const flowControl = oneOf(config.flowControl ?? 'none', 'config.flowControl', ['none', 'hardware', 'software']);
    const sessionId = randomId('serial');
    const port = new SerialPort({ path: serialPath, baudRate, dataBits, stopBits, parity, rtscts: flowControl === 'hardware', xon: flowControl === 'software', xoff: flowControl === 'software', autoOpen: false });
    const session = { id: sessionId, kind: 'serial', port, closed: false };
    this.sessions.set(sessionId, session);
    this.emit('serial:status', { sessionId, status: 'connecting' });
    const fail = (error) => {
      this.emit('serial:status', { sessionId, status: 'error', message: safeError(error).error });
      this.finishSerial(session).catch((cleanupError) => console.error('[ShellScope]', safeError(cleanupError).error));
    };
    port.on('data', (data) => { if (!session.closed) this.emit('serial:data', { sessionId, dataBase64: data.toString('base64') }); });
    port.on('error', fail);
    port.on('close', () => { if (!session.closed) { this.emit('serial:status', { sessionId, status: 'disconnected' }); this.finishSerial(session).catch(() => {}); } });
    try {
      await new Promise((resolve, reject) => {
        port.once('open', resolve);
        port.once('error', reject);
        port.open();
      });
    } catch (error) {
      await this.finishSerial(session);
      throw error;
    }
    this.emit('serial:status', { sessionId, status: 'connected' });
    return { sessionId, path: serialPath, baudRate };
  }

  serialWrite(sessionId, data) {
    const session = this.serialSession(sessionId);
    text(data, 'data', { min: 1, max: MAX_DATA_BYTES, allowEmpty: false });
    const bytes = Buffer.from(data, 'utf8');
    if (bytes.length > MAX_DATA_BYTES) invalid('data is too large');
    session.port.write(bytes);
    return { sessionId, bytes: bytes.length };
  }

  serialSession(sessionId) {
    identifier(sessionId, 'sessionId');
    const session = this.sessions.get(sessionId);
    if (!session || session.kind !== 'serial' || session.closed || !session.port.isOpen) throw new AppError('Serial session is not connected', 'SESSION_NOT_CONNECTED');
    return session;
  }

  async serialDisconnect(sessionId) {
    identifier(sessionId, 'sessionId');
    const session = this.sessions.get(sessionId);
    if (!session || session.kind !== 'serial') throw new AppError('Unknown serial session', 'NOT_FOUND');
    await this.finishSerial(session);
    this.emit('serial:status', { sessionId, status: 'disconnected' });
    return { sessionId, disconnected: true };
  }

  async finishSerial(session) {
    if (session.closed) return;
    session.closed = true;
    this.sessions.delete(session.id);
    if (session.port.isOpen) await new Promise((resolve, reject) => session.port.close((error) => error ? reject(error) : resolve()));
  }

  async telnetConnect(config) {
    object(config, 'config', 64 * 1024);
    const host = endpoint(config.host, 'config.host');
    const port = int(config.port ?? 23, 'config.port', { min: 1, max: 65535 });
    const timeout = int(config.timeoutMs ?? 15000, 'config.timeoutMs', { min: 1000, max: 60000 });
    const sessionId = randomId('telnet');
    const socket = net.createConnection({ host, port });
    const session = { id: sessionId, kind: 'telnet', socket, closed: false, connected: false, parser: { iac: false, sub: false } };
    this.sessions.set(sessionId, session);
    this.emit('telnet:status', { sessionId, status: 'connecting' });
    const cleanup = (status, message) => {
      if (!session.closed) {
        this.emit('telnet:status', { sessionId, status, ...(message ? { message: safeError(new Error(message)).error } : {}) });
        this.finishTelnet(session).catch(() => {});
      }
    };
    socket.on('connect', () => {
      session.connected = true;
      socket.setTimeout(0);
      socket.setNoDelay(true);
      socket.write(Buffer.from([255, 251, 3]));
      this.emit('telnet:status', { sessionId, status: 'connected' });
    });
    socket.on('data', (data) => {
      if (session.closed) return;
      const output = this.parseTelnet(socket, data, session.parser);
      if (output.length) this.emit('telnet:data', { sessionId, dataBase64: output.toString('base64') });
    });
    socket.on('timeout', () => { socket.destroy(); cleanup('error', 'Telnet connection timed out'); });
    socket.on('error', (error) => cleanup('error', error.message));
    socket.on('close', () => cleanup('disconnected'));
    socket.setTimeout(timeout);
    return { sessionId, host, port };
  }

  parseTelnet(socket, data, parser) {
    const output = [];
    for (const byte of data) {
      if (parser.iac) {
        parser.iac = false;
        if (byte === 255) output.push(255);
        else if (byte === 251 || byte === 252 || byte === 253 || byte === 254) parser.option = byte;
        else if (byte === 250) parser.sub = true;
        else if (byte === 240) parser.sub = false;
        continue;
      }
      if (byte === 255) { parser.iac = true; continue; }
      if (parser.sub) continue;
      if (parser.option !== undefined) {
        const option = parser.option;
        parser.option = undefined;
        const command = byte;
        let response = null;
        if (command === 251 && (option === 1 || option === 3)) response = [255, 253, option];
        else if (command === 253 && (option === 1 || option === 3)) response = [255, 251, option];
        else if (command === 251) response = [255, 254, option];
        else if (command === 253) response = [255, 252, option];
        if (response && socket.writable) socket.write(Buffer.from(response));
        continue;
      }
      output.push(byte);
    }
    return Buffer.from(output);
  }

  telnetWrite(sessionId, data) {
    const session = this.telnetSession(sessionId);
    text(data, 'data', { min: 1, max: MAX_DATA_BYTES, allowEmpty: false });
    const bytes = Buffer.from(data, 'utf8');
    if (bytes.length > MAX_DATA_BYTES) invalid('data is too large');
    const escaped = Buffer.allocUnsafe(bytes.length * 2);
    let length = 0;
    for (const byte of bytes) {
      escaped[length++] = byte;
      if (byte === 255) escaped[length++] = 255;
    }
    socketWrite(session.socket, escaped.subarray(0, length));
    return { sessionId, bytes: length };
  }

  telnetSession(sessionId) {
    identifier(sessionId, 'sessionId');
    const session = this.sessions.get(sessionId);
    if (!session || session.kind !== 'telnet' || session.closed || !session.connected) throw new AppError('Telnet session is not connected', 'SESSION_NOT_CONNECTED');
    return session;
  }

  async telnetDisconnect(sessionId) {
    identifier(sessionId, 'sessionId');
    const session = this.sessions.get(sessionId);
    if (!session || session.kind !== 'telnet') throw new AppError('Unknown Telnet session', 'NOT_FOUND');
    await this.finishTelnet(session);
    this.emit('telnet:status', { sessionId, status: 'disconnected' });
    return { sessionId, disconnected: true };
  }

  async finishTelnet(session) {
    if (session.closed) return;
    session.closed = true;
    session.connected = false;
    this.sessions.delete(session.id);
    session.socket.destroy();
  }

  async rdpLaunch(hostValue) {
    object(hostValue, 'host', 128 * 1024);
    let host = hostValue;
    if (hostValue.id) host = this.store.getResolvedHost(identifier(hostValue.id, 'host.id'), {});
    if (host.protocol && host.protocol !== 'RDP') invalid('host.protocol must be RDP');
    const address = endpoint(host.host, 'host.host');
    const port = int(host.port ?? 3389, 'host.port', { min: 1, max: 65535 });
    const username = text(host.username || '', 'host.username', { max: 256 });
    if (/[\r\n]/.test(username)) invalid('host.username contains a newline');
    const fullAddress = address.includes(':') && !address.startsWith('[') ? `[${address}]:${port}` : `${address}:${port}`;
    const lines = [
      `full address:s:${fullAddress}`,
      'prompt for credentials:i:1',
      'prompt credential once:i:0',
      'authentication level:i:2',
      'negotiate security layer:i:1',
      'disable connections:i:0',
      'allow font smoothing:i:1',
      'redirectclipboard:i:1'
    ];
    if (username) lines.push(`username:s:${username}`);
    const directory = path.join(this.userData, 'rdp');
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const file = path.join(directory, `rdp-${process.pid}-${crypto.randomBytes(8).toString('hex')}.rdp`);
    fs.writeFileSync(file, `${lines.join('\r\n')}\r\n`, { flag: 'wx', mode: 0o600 });
    this.rdpFiles.add(file);
    let child;
    try {
      child = spawn('mstsc.exe', [file], { windowsHide: false, stdio: 'ignore', shell: false });
      await new Promise((resolve, reject) => {
        child.once('spawn', resolve);
        child.once('error', reject);
      });
    } catch (error) {
      this.rdpFiles.delete(file);
      try { fs.unlinkSync(file); } catch { /* Best-effort cleanup. */ }
      throw new AppError(`Unable to start Windows Remote Desktop: ${error.message}`, 'RDP_LAUNCH_FAILED');
    }
    child.once('exit', () => {
      this.rdpFiles.delete(file);
      try { fs.unlinkSync(file); } catch { /* Windows may still hold the file briefly. */ }
    });
    return { pid: child.pid, host: address, port, credentialsPrompted: true };
  }

  async closeAll() {
    await Promise.allSettled([...this.sessions.values()].map((session) => {
      if (session.kind === 'ssh') return this.finishSsh(session, 'disconnected', 'Application is closing');
      if (session.kind === 'serial') return this.finishSerial(session);
      if (session.kind === 'telnet') return this.finishTelnet(session);
      return Promise.resolve();
    }));
    await Promise.allSettled([...this.forwards.keys()].map((id) => this.closeForward(id)));
    for (const request of this.hostKeyRequests.values()) this.settleHostKey(request, false);
    for (const file of this.rdpFiles) {
      try { fs.unlinkSync(file); } catch { /* RDP process may still have the file open. */ }
    }
    this.rdpFiles.clear();
  }
}

function socketWrite(socket, data) {
  if (!socket.writable) throw new AppError('Telnet socket is not writable', 'SESSION_NOT_CONNECTED');
  socket.write(data);
}

module.exports = { SessionManager, hostKeyHash, remotePath };
