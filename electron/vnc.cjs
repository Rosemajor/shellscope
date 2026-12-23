'use strict';

const crypto = require('node:crypto');
const net = require('node:net');
const { WebSocketServer } = require('ws');
const { AppError, identifier, int, randomId, text } = require('./common.cjs');

function endpoint(value, name) {
  const result = text(value, name, { min: 1, max: 253, allowEmpty: false });
  if (/[\s\r\n\0]/.test(result)) throw new AppError(`${name} contains whitespace`, 'INVALID_ARGUMENT');
  return result;
}

class VNCManager {
  constructor({ store, emit }) {
    this.store = store;
    this.emit = emit;
    this.sessions = new Map();
  }

  async connect(hostId) {
    identifier(hostId, 'hostId');
    const host = this.store.getResolvedHost(hostId, {});
    if (host.protocol !== 'VNC') throw new AppError('Selected host is not a VNC host', 'INVALID_PROTOCOL');
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0, maxPayload: 1024 * 1024 });
    const record = {
      id: randomId('vnc'),
      hostId,
      host,
      hostname: endpoint(host.host, 'host.host'),
      port: int(host.port, 'host.port', { min: 1, max: 65535 }),
      token: crypto.randomBytes(24).toString('hex'),
      server,
      socket: null,
      client: null,
      closed: false,
    };
    await new Promise((resolve, reject) => {
      server.once('listening', resolve);
      server.once('error', reject);
    });
    record.url = `ws://127.0.0.1:${server.address().port}/?token=${record.token}`;
    this.sessions.set(record.id, record);
    server.on('connection', (client, request) => this.attach(record, client, request));
    server.on('close', () => {
      if (this.sessions.get(record.id) === record) this.sessions.delete(record.id);
    });
    return {
      sessionId: record.id,
      url: record.url,
      credentials: {
        username: host.username || '',
        ...(host.password ? { password: host.password } : {}),
        ...(host.target ? { target: host.target } : {}),
      },
    };
  }

  attach(record, client, request) {
    this.emit('vnc:status', { sessionId: record.id, status: 'connecting' });
    const expected = new URL(request.url, 'http://127.0.0.1');
    const supplied = expected.searchParams.get('token') || '';
    const expectedBuffer = Buffer.from(record.token);
    const suppliedBuffer = Buffer.from(supplied);
    if (suppliedBuffer.length !== expectedBuffer.length || !crypto.timingSafeEqual(expectedBuffer, suppliedBuffer)) {
      this.emit('vnc:status', { sessionId: record.id, status: 'error', message: 'Invalid session token' });
      client.close(1008, 'Invalid session token');
      return;
    }
    if (record.client && record.client.readyState !== 3) {
      this.emit('vnc:status', { sessionId: record.id, status: 'error', message: 'Session already has a client' });
      client.close(1008, 'Session already has a client');
      return;
    }
    record.client = client;
    const socket = net.createConnection({ host: record.hostname, port: record.port });
    record.socket = socket;
    socket.setNoDelay(true);
    const timer = setTimeout(() => this.fail(record, 'VNC connection timed out'), 10000);
    const clearTimer = () => clearTimeout(timer);
    socket.once('connect', () => {
      clearTimer();
      this.emit('vnc:status', { sessionId: record.id, status: 'connected' });
    });
    socket.on('data', (chunk) => {
      if (client.readyState !== client.OPEN) return;
      client.send(chunk, { binary: true }, () => {});
    });
    client.on('message', (data) => {
      if (socket.destroyed) return;
      const chunk = Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data);
      socket.write(chunk);
    });
    socket.on('error', (error) => this.fail(record, error.message));
    socket.on('close', () => { if (!record.closed) this.fail(record, 'VNC server closed the connection'); });
    client.on('error', (error) => this.fail(record, error.message));
    client.on('close', (code, reason) => this.disconnect(record.id, { code, reason: reason.toString() }));
  }

  fail(record, message) {
    if (record.closed) return;
    this.emit('vnc:status', { sessionId: record.id, status: 'error', message: String(message).slice(0, 300) });
    this.disconnect(record.id);
  }

  disconnect(sessionId, details = {}) {
    identifier(sessionId, 'sessionId');
    const record = this.sessions.get(sessionId);
    if (!record) return { sessionId, disconnected: false };
    record.closed = true;
    record.client?.terminate();
    record.socket?.destroy();
    record.server.close();
    this.sessions.delete(sessionId);
    this.emit('vnc:status', { sessionId, status: 'disconnected', ...details });
    return { sessionId, disconnected: true };
  }

  closeAll() {
    for (const sessionId of [...this.sessions.keys()]) this.disconnect(sessionId);
  }
}

module.exports = { VNCManager };
