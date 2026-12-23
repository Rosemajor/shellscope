import { icon } from './icons.js';
import {
  app, ui, bus, api, assertOk, commit, navigate, renderCurrent, errorMessage,
  escapeHtml, formatBytes, protocolLabel,
} from './app.js';
import { collectCommandSuggestions } from './commandCatalog.js';

const decoderFor = (encoding) => {
  try { return new TextDecoder(encoding || 'utf-8'); } catch { return new TextDecoder('utf-8'); }
};
const bytesFromBase64 = (value) => Uint8Array.from(atob(String(value || '')), (char) => char.charCodeAt(0));
const addonConstructor = (globalName, named) => {
  const direct = window[globalName];
  if (typeof direct === 'function') return direct;
  const candidate = direct?.[named] || direct?.default;
  return typeof candidate === 'function' ? candidate : null;
};

function terminalTheme() {
  return {
    background: '#070a14', foreground: '#dfe5ff', cursor: '#22d3ee', cursorAccent: '#070a14',
    selectionBackground: '#6d5bff55', selectionForeground: '#ffffff', black: '#0b0f1f',
    red: '#fb5e6e', green: '#2de3a0', yellow: '#f6c453', blue: '#60a5fa', magenta: '#c084fc',
    cyan: '#22d3ee', white: '#dfe5ff', brightBlack: '#6d76a0', brightRed: '#ff8a97',
    brightGreen: '#5cf0bd', brightYellow: '#ffe08a', brightBlue: '#93c5fd', brightMagenta: '#e879f9',
    brightCyan: '#7de8f7', brightWhite: '#ffffff',
  };
}

function joinRemote(base, name) {
  if (!base) return `/${String(name).replace(/^\/+/, '')}`;
  return `${base.replace(/\/+$/, '')}/${String(name).replace(/^\/+/, '')}`;
}

function metricNumber(...values) {
  const value = values.find((entry) => entry !== null && entry !== undefined && entry !== '');
  const number = Number(value);
  return Number.isFinite(number) ? number : 0;
}

function formatUptime(seconds) {
  const value = Math.max(0, Math.floor(Number(seconds) || 0));
  const days = Math.floor(value / 86400);
  const hours = Math.floor(value % 86400 / 3600);
  const minutes = Math.floor(value % 3600 / 60);
  if (days) return `${days}d ${hours}h`;
  if (hours) return `${hours}h ${minutes}m`;
  return `${minutes}m ${value % 60}s`;
}

function normalizeMetrics(raw) {
  const metrics = raw?.metrics || raw || {};
  const cpu = metrics.cpu || {};
  const memory = metrics.memory || {};
  const disk = metrics.disk || {};
  const network = metrics.network || {};
  const disks = metrics.disks || disk.partitions || disk.filesystems || [];
  const interfaces = metrics.networkInterfaces || network.interfaces || [];
  const cpuUsage = metricNumber(cpu.usage, cpu.percent, cpu.currentLoad, cpu.load, cpu.user);
  const memoryTotal = metricNumber(memory.total, memory.totalBytes);
  const memoryUsed = metricNumber(memory.used, memory.active, memory.total - memory.free);
  const memoryPercent = metricNumber(memory.percent, memory.usage, memoryTotal ? memoryUsed / memoryTotal * 100 : 0);
  const diskTotal = metricNumber(disk.total, disk.size, disk.totalBytes);
  const diskUsed = metricNumber(disk.used, disk.total - disk.free);
  const diskPercent = metricNumber(disk.percent, disk.usage, diskTotal ? diskUsed / diskTotal * 100 : 0);
  return {
    raw: metrics, host: metrics.host || metrics.system || metrics, cpu, memory, disk, network, disks: Array.isArray(disks) ? disks : [],
    interfaces: Array.isArray(interfaces) ? interfaces : [], gpu: metrics.gpu || metrics.graphics || null,
    cpuUsage, memoryTotal, memoryUsed, memoryPercent, diskTotal, diskUsed, diskPercent,
    uptime: metricNumber(metrics.uptime), load: metrics.load || metrics.loadavg || cpu.load || [], collectedAt: metrics.collectedAt || new Date().toISOString(),
    rx: metricNumber(network.rx, network.rxBytes, network.totalRx, metrics.networkRx),
    tx: metricNumber(network.tx, network.txBytes, network.totalTx, metrics.networkTx),
  };
}

class TerminalSessionManager {
  constructor() {
    this.sessions = new Map();
    this.order = [];
    this.currentId = '';
    this.pendingHost = null;
    this.preconnected = new Set();
    this.earlyData = new Map();
    this.hostKeyModals = new Map();
    this.unsubscribers = [];
    this.monitorTimer = null;
    this.monitorVisible = true;
    this.collecting = false;
  }

  ensureSubscribed() {
    if (this.unsubscribers.length) return;
    const events = ['ssh:data', 'ssh:status', 'ssh:hostkey', 'serial:data', 'serial:status', 'telnet:data', 'telnet:status', 'sftp:progress', 'zmodem:offer', 'zmodem:status'];
    this.unsubscribers = events.map((event) => bus.on(event, (payload) => this.handleEvent(event, payload)));
  }

  get current() { return this.sessions.get(this.currentId) || null; }

  async openHost(hostId, options = {}) {
    const host = app.state.hosts.find((item) => item.id === hostId);
    if (!host) throw new Error('主机不存在或已被删除。');
    const existing = [...this.sessions.values()].find((session) => session.hostId === hostId && ['connected', 'connecting'].includes(session.status) && session.kind === String(host.protocol).toLowerCase());
    if (existing && !options.force) { this.activate(existing.id); await navigate('terminal'); return existing; }
    if (host.protocol.toUpperCase() === 'RDP') {
      assertOk(await api('rdpLaunch', host));
      ui.toast(`已请求启动 RDP：${host.name}`, 'success');
      return null;
    }
    this.ensureSubscribed();
    const kind = String(host.protocol || 'SSH').toLowerCase();
    if (!['ssh', 'telnet', 'serial', 'sftp', 'vnc'].includes(kind)) throw new Error(`暂不支持 ${protocolLabel(host.protocol)} 终端连接。`);
    ui.toast(`正在连接 ${host.name}…`, 'info', 2200);
    this.pendingHost = host;
    try {
      const result = kind === 'vnc'
        ? assertOk(await api('vncConnect', host.id))
        : kind === 'ssh' || kind === 'sftp'
          ? assertOk(await api('sshConnect', host.id, { encoding: host.encoding || 'utf-8', x11: Boolean(host.x11), x11Screen: Number(host.x11Screen) || 0 }))
          : kind === 'telnet'
            ? assertOk(await api('telnetConnect', { host: host.host, port: Number(host.port) || 23, username: host.username, encoding: host.encoding || 'utf-8' }))
            : assertOk(await api('serialConnect', { path: host.host, baudRate: Number(host.port) || 9600, username: host.username, encoding: host.encoding || 'utf-8' }));
      const sessionId = result.sessionId || result.id;
      if (!sessionId) throw new Error('后端没有返回会话 ID。');
      const session = this.createSession(sessionId, host, kind);
      if (kind === 'vnc') session.vnc = { url: result.url, credentials: result.credentials || {} };
      if (kind === 'ssh' || kind === 'sftp') session.x11 = result.x11 || null;
      if (this.preconnected.has(sessionId)) session.status = 'connected';
      this.activate(session.id);
      await navigate('terminal');
      if (session.status === 'connected') this.markConnected(session);
      return session;
    } finally { this.pendingHost = null; }
  }

  createSession(id, host, kind) {
    const previous = this.sessions.get(id);
    if (previous) return previous;
    const session = {
      id, hostId: host.id, host, kind, status: 'connecting', panes: [], decoder: decoderFor(host.encoding),
      layout: 'single', monitorTab: 'overview', monitorPaused: false, metricsUpdatedAt: null, metrics: null, loadHistory: [], loadTimestamps: [], processes: [],
      forwards: [], recording: false, connectedAt: null, createdAt: Date.now(), inputBuffer: '',
      currentPath: '/', recentCommands: [], pathRequestPending: false, directoryStats: { dirs: 0, files: 0, total: 0 }, statsPath: '', statsSequence: 0,
      networkRate: { rx: 0, tx: 0 }, interfaceRates: {}, lastNetworkSample: null,
      suggestions: { items: [], active: 0, element: null },
      vnc: null, vncClient: null, vncLoading: false, vncClosing: false, desktopName: '', x11: null, zmodemStatus: null,
    };
    this.sessions.set(id, session);
    this.order.push(id);
    return session;
  }

  createPane(session) {
    if (!window.Terminal) throw new Error('xterm 未加载，请检查 node_modules 中的 UMD 文件。');
    const element = document.createElement('div');
    element.className = 'terminal-mount';
    const term = new window.Terminal({
      cols: 90, rows: 26, cursorBlink: true, scrollback: 6000, fontSize: Number(app.state.settings.fontSize) || 13,
      fontFamily: '"JetBrains Mono", "Cascadia Code", Consolas, monospace', theme: terminalTheme(),
      allowProposedApi: true, convertEol: false, smoothScrollDuration: 80,
    });
    const FitAddon = addonConstructor('FitAddon', 'FitAddon');
    const WebLinksAddon = addonConstructor('WebLinksAddon', 'WebLinksAddon');
    const SearchAddon = addonConstructor('SearchAddon', 'SearchAddon');
    const fitAddon = FitAddon ? new FitAddon() : null;
    const webLinksAddon = WebLinksAddon ? new WebLinksAddon() : null;
    const searchAddon = SearchAddon ? new SearchAddon() : null;
    if (fitAddon) term.loadAddon(fitAddon);
    if (webLinksAddon) term.loadAddon(webLinksAddon);
    if (searchAddon) term.loadAddon(searchAddon);
    term.open(element);
    term.attachCustomKeyEventHandler((event) => this.handleTerminalKey(session, pane, event));
    const pane = { element, term, fitAddon, searchAddon };
    term.onData((data) => this.handleInput(session, data));
    term.onResize(({ cols, rows }) => {
      if (session.kind === 'ssh' || session.kind === 'sftp') api('sshResize', session.id, cols, rows).catch(() => {});
    });
    session.panes.push(pane);
    const buffered = this.earlyData.get(session.id);
    if (buffered) {
      buffered.forEach((chunk) => this.writeData(session, chunk));
      this.earlyData.delete(session.id);
    }
    this.writeLocal(session, 'ShellScope 终端', 'muted');
    this.writeLocal(session, `${protocolLabel(session.host.protocol)} · ${session.host.name} · ${session.status === 'connected' ? '已连接' : '正在连接'}`, 'muted');
    return pane;
  }

  createVncPane(session) {
    const element = document.createElement('div');
    element.className = 'terminal-mount';
    const pane = { element };
    session.panes.push(pane);
    return pane;
  }

  mountCurrent() {
    const session = this.current;
    if (!session || app.route !== 'terminal') return;
    if (!session.panes.length) {
      if (session.kind === 'vnc') this.createVncPane(session);
      else this.createPane(session);
    }
    while (session.panes.length < (session.layout === 'single' ? 1 : 2)) this.createPane(session);
    session.panes.forEach((pane, index) => {
      const mount = document.querySelector(`.terminal-mount[data-pane="${index}"]`);
      if (mount && pane.element.parentElement !== mount) mount.replaceChildren(pane.element);
      requestAnimationFrame(() => this.fitSession(session));
    });
    if (session.kind === 'vnc' && !session.vncClient && !session.vncLoading) {
      session.vncLoading = true;
      import('./vnc.js').then(({ mountVnc }) => {
        if (session.vncClient || session.vncClosing || this.currentId !== session.id) return;
        session.vncClient = mountVnc(session.panes[0].element, session, {
          connected: () => {
            if (session.vncClosing) return;
            session.status = 'connected';
            this.markConnected(session);
          },
          desktopName: (name) => { session.desktopName = name; this.updateStatusDom(); },
          credentials: (types) => this.promptVncCredentials(session, types),
          disconnected: (message) => {
            if (session.vncClosing) return;
            session.status = 'disconnected';
            ui.toast(`${session.host.name}：${message}`, 'error');
            this.updateStatusDom();
          },
          failed: (message) => {
            if (session.vncClosing) return;
            session.status = 'error';
            ui.toast(`${session.host.name}：${message}`, 'error');
            this.updateStatusDom();
          },
        });
      }).catch((error) => {
        session.status = 'error';
        ui.toast(`VNC 组件加载失败：${errorMessage(error)}`, 'error');
        this.updateStatusDom();
      }).finally(() => { session.vncLoading = false; });
    }
    this.updateStatusDom();
    this.renderMonitor();
    this.startMonitor();
  }

  async promptVncCredentials(session, types) {
    const credentials = { ...session.vnc.credentials };
    for (const type of types) {
      if (credentials[type] !== undefined && credentials[type] !== '') continue;
      const labels = { username: '用户名', password: '密码', target: '目标会话' };
      const value = await ui.prompt('VNC 认证', labels[type] || type, '', { required: true, secret: type === 'password', confirmLabel: '继续' });
      if (value === null) return null;
      credentials[type] = value;
    }
    session.vnc.credentials = credentials;
    return credentials;
  }

  fitSession(session) {
    session.panes.forEach((pane) => {
      try { pane.fitAddon?.fit(); } catch { /* 隐藏面板没有尺寸 */ }
    });
    const pane = session.panes[0];
    if (pane?.term && (session.kind === 'ssh' || session.kind === 'sftp')) {
      api('sshResize', session.id, pane.term.cols, pane.term.rows).catch(() => {});
    }
    session.panes.forEach((pane) => pane.term?.refresh(0, pane.term.rows - 1));
  }

  activate(id) {
    if (!this.sessions.has(id)) return;
    this.currentId = id;
    if (app.route === 'terminal') renderCurrent();
  }

  async closeSession(id) {
    const session = this.sessions.get(id);
    if (!session) return;
    try {
      if (session.kind === 'ssh' || session.kind === 'sftp') await api('sshDisconnect', id);
      else if (session.kind === 'serial') await api('serialDisconnect', id);
      else if (session.kind === 'vnc') await api('vncDisconnect', id);
      else await api('telnetDisconnect', id);
    } catch (error) { ui.toast(errorMessage(error), 'error'); }
    this.disposeSession(id, false);
    const index = this.order.indexOf(id);
    if (index >= 0) this.order.splice(index, 1);
    this.sessions.delete(id);
    this.currentId = this.order[Math.min(index, this.order.length - 1)] || '';
    if (app.route === 'terminal') await renderCurrent();
  }

  disposeSession(id, disconnect = true) {
    const session = this.sessions.get(id);
    if (!session) return;
    if (session.recording) api('sessionStopLog', id).catch(() => {});
    this.earlyData.delete(id);
    this.hideSuggestions(session);
    if (session.kind === 'vnc') {
      session.vncClosing = true;
      session.vncClient?.disconnect();
      session.vncClient = null;
    }
    session.panes.forEach((pane) => { pane.term?.dispose(); pane.element.remove(); });
    session.panes = [];
    if (disconnect && (session.kind === 'ssh' || session.kind === 'sftp')) api('sshDisconnect', id).catch(() => {});
    if (disconnect && session.kind === 'vnc') api('vncDisconnect', id).catch(() => {});
  }

  async reconnect() {
    const session = this.current;
    if (!session) return;
    const hostId = session.hostId;
    this.disposeSession(session.id, true);
    this.sessions.delete(session.id);
    this.order = this.order.filter((id) => id !== session.id);
    this.currentId = this.order[0] || '';
    await renderCurrent();
    await this.openHost(hostId, { force: true });
  }

  handleInput(session, data) {
    if (!['connected', 'connecting'].includes(session.status)) return;
    if (data.includes('\r') || data.includes('\n')) {
      const command = session.inputBuffer.replace(/\r?\n/g, '').trim();
      session.inputBuffer = '';
      this.hideSuggestions(session);
      if (command) {
        session.lastCommand = command;
        session.recentCommands = [command, ...session.recentCommands.filter((item) => item !== command)].slice(0, 30);
        if (/^(?:cd|pushd|popd|z|j)\b/.test(command)) setTimeout(() => this.refreshCurrentPath(session), 180);
      }
      this.sendInput(session, data);
      return;
    }
    if (data === '\x03' || data === '\x04') {
      session.inputBuffer = '';
      this.hideSuggestions(session);
      this.sendInput(session, data);
      return;
    }
    if (data.startsWith('\x1b')) {
      this.hideSuggestions(session);
      this.sendInput(session, data);
      return;
    }
    if (data === '\x7f' || data === '\b') session.inputBuffer = Array.from(session.inputBuffer).slice(0, -1).join('');
    else session.inputBuffer += data.replace(/[\r\n]/g, '');
    if (session.inputBuffer.length > 8192) session.inputBuffer = session.inputBuffer.slice(-8192);
    this.updateSuggestions(session);
    this.sendInput(session, data);
  }

  sendInput(session, data) {
    try {
      if (session.kind === 'ssh' || session.kind === 'sftp') api('sshWrite', session.id, data).catch((error) => ui.toast(errorMessage(error), 'error'));
      else if (session.kind === 'serial') api('serialWrite', session.id, data).catch((error) => ui.toast(errorMessage(error), 'error'));
      else api('telnetWrite', session.id, data).catch((error) => ui.toast(errorMessage(error), 'error'));
    } catch (error) { ui.toast(errorMessage(error), 'error'); }
  }

  handleTerminalKey(session, pane, event) {
    const state = session.suggestions;
    const visible = Boolean(state.element?.isConnected && state.items.length);
    if (event.key === 'Escape' && visible) {
      event.preventDefault();
      this.hideSuggestions(session);
      return false;
    }
    if (visible && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
      event.preventDefault();
      const direction = event.key === 'ArrowDown' ? 1 : -1;
      state.active = (state.active + direction + state.items.length) % state.items.length;
      this.drawSuggestions(session, pane);
      return false;
    }
    if (event.key === 'Tab') {
      if (!state.items.length) this.updateSuggestions(session, pane);
      if (state.items.length) {
        event.preventDefault();
        this.acceptSuggestion(session, pane, state.items[state.active] || state.items[0]);
        return false;
      }
    }
    return true;
  }

  updateSuggestions(session, pane = session.panes[0]) {
    const line = session.inputBuffer.split('\n').pop() || '';
    if (!pane || !line.trim()) { this.hideSuggestions(session); return []; }
    const prefix = line.startsWith('sudo ') ? 'sudo ' : '';
    const query = line.slice(prefix.length);
    const items = collectCommandSuggestions(query, { recent: session.recentCommands, custom: app.state.commands })
      .map((item) => ({ ...item, command: `${prefix}${item.command}` }));
    session.suggestions.items = items;
    session.suggestions.active = 0;
    if (!items.length) { this.hideSuggestions(session); return []; }
    this.drawSuggestions(session, pane);
    return items;
  }

  drawSuggestions(session, pane) {
    const state = session.suggestions;
    let popup = state.element;
    if (!popup?.isConnected) {
      popup = document.createElement('div');
      popup.className = 'terminal-suggestions';
      popup.addEventListener('mousedown', (event) => event.preventDefault());
      popup.addEventListener('click', (event) => {
        const button = event.target.closest('[data-suggestion-index]');
        if (!button) return;
        this.acceptSuggestion(session, pane, state.items[Number(button.dataset.suggestionIndex)]);
      });
      pane.element.append(popup);
      state.element = popup;
    }
    popup.innerHTML = `<div class="terminal-suggestion-list">${state.items.map((item, index) => `<button class="terminal-suggestion ${index === state.active ? 'active' : ''}" data-suggestion-index="${index}"><span class="terminal-suggestion-category">${escapeHtml(item.category)}</span><span class="terminal-suggestion-copy"><strong>${escapeHtml(item.command)}</strong><small>${escapeHtml(item.label || item.description || '')}</small></span>${index === state.active ? '<span class="kbd">Tab</span>' : ''}</button>`).join('')}</div><div class="terminal-suggestion-footer"><span>↑↓ 导航</span><span>Tab 补全</span><span>Esc 关闭</span><span class="spacer"></span><span>${state.items.length} 条建议</span></div>`;
  }

  acceptSuggestion(session, pane, item) {
    if (!item) return;
    const count = Array.from(session.inputBuffer).length;
    const completed = item.command.endsWith(' ') ? item.command : `${item.command} `;
    this.sendInput(session, `${'\x7f'.repeat(count)}${completed}`);
    session.inputBuffer = completed;
    this.hideSuggestions(session);
    pane.term?.focus();
  }

  hideSuggestions(session) {
    session.suggestions.element?.remove();
    session.suggestions.element = null;
    session.suggestions.items = [];
    session.suggestions.active = 0;
  }

  async refreshCurrentPath(session = this.current) {
    if (!session || session.pathRequestPending || !['connected'].includes(session.status) || !['ssh', 'sftp'].includes(session.kind)) return session?.currentPath || '/';
    session.pathRequestPending = true;
    try {
      const result = assertOk(await api('sshCurrentPath', session.id));
      const currentPath = typeof result === 'string' ? result : result.path || result.cwd;
      if (typeof currentPath === 'string' && currentPath.startsWith('/')) {
        session.currentPath = currentPath;
        bus.emit('terminal:path', { sessionId: session.id, path: currentPath });
        this.refreshDirectoryStats(session, currentPath);
        this.updateStatusDom();
      }
    } catch { /* 远端 Shell 不支持路径探针时保留当前路径。 */ }
    finally { session.pathRequestPending = false; }
    return session.currentPath || '/';
  }

  async refreshDirectoryStats(session, pathValue = session.currentPath) {
    const sequence = ++session.statsSequence;
    try {
      const result = assertOk(await api('sftpList', session.id, pathValue));
      if (sequence !== session.statsSequence || pathValue !== session.currentPath) return;
      const entries = Array.isArray(result) ? result : result.entries || result.files || [];
      const files = entries.filter((entry) => !(entry.isDirectory ?? entry.isDir));
      session.directoryStats = {
        dirs: entries.length - files.length,
        files: files.length,
        total: files.reduce((sum, entry) => sum + Number(entry.size || 0), 0),
      };
      session.statsPath = pathValue;
      this.updateStatusDom();
    } catch { /* 目录不可读时保留上一次统计。 */ }
  }

  write(session, data) {
    session.panes.forEach((pane) => pane.term?.write(data));
  }

  writeLocal(session, text, color = 'secondary') {
    const colors = { muted: '\x1b[90m', secondary: '\x1b[37m', green: '\x1b[32m', red: '\x1b[31m', yellow: '\x1b[33m' };
    this.write(session, `${colors[color] || ''}[${new Date().toLocaleTimeString('zh-CN', { hour12: false })}] ${text}\x1b[0m\r\n`);
  }

  writeData(session, base64) {
    let text = '';
    try { text = session.decoder.decode(bytesFromBase64(base64), { stream: true }); }
    catch { text = new TextDecoder().decode(bytesFromBase64(base64)); }
    if (text) this.write(session, text);
  }

  handleEvent(event, payload) {
    if (event === 'ssh:hostkey') { this.handleHostKey(payload); return; }
    if (event === 'sftp:progress') { bus.emit('sftp:progress:local', payload); return; }
    if (event === 'zmodem:offer') { this.handleZmodemOffer(payload); return; }
    if (event === 'zmodem:status') { this.handleZmodemStatus(payload); return; }
    const kind = event.split(':')[0];
    const session = this.sessions.get(payload.sessionId);
    if (event.endsWith(':data')) {
      if (session && session.kind === kind && session.panes.length) this.writeData(session, payload.dataBase64);
      else {
        if (!this.earlyData.has(payload.sessionId)) this.earlyData.set(payload.sessionId, []);
        this.earlyData.get(payload.sessionId).push(payload.dataBase64 || '');
      }
      return;
    }
    if (!session || session.kind !== kind) {
      if (payload.status === 'connected') this.preconnected.add(payload.sessionId);
      return;
    }
    const previous = session.status;
    session.status = payload.status || previous;
    if (session.status === 'connected') {
      this.preconnected.add(session.id);
      if (previous !== 'connected') this.markConnected(session);
    } else if (['disconnected', 'closed', 'error'].includes(session.status) && previous === 'connected') {
      this.writeLocal(session, payload.message || `连接已断开（${session.status}）`, session.status === 'error' ? 'red' : 'yellow');
      ui.toast(`${session.host.name}：${payload.message || '连接已断开'}`, 'error');
    }
    this.updateStatusDom();
  }

  markConnected(session) {
    if (!session || session.connectedAt) return;
    session.connectedAt = Date.now();
    session.status = 'connected';
    this.hostKeyModals.forEach((close) => close());
    this.hostKeyModals.clear();
    this.writeLocal(session, '连接已建立', 'green');
    if (app.state.settings.recording && !session.recording && (session.kind === 'ssh' || session.kind === 'sftp')) {
      api('sessionStartLog', session.id).then(() => { session.recording = true; this.updateStatusDom(); }).catch(() => {});
    }
    this.updateStatusDom();
    this.refreshCurrentPath(session);
    if (app.route === 'terminal' && session.id === this.currentId) this.collectMonitor(session);
  }

  handleHostKey(payload) {
    const host = this.pendingHost || app.state.hosts.find((item) => item.host === payload.host && Number(item.port) === Number(payload.port));
    if (host?.trustHostKey) { api('sshResolveHostKey', payload.requestId, true).catch((error) => ui.toast(errorMessage(error), 'error')); return; }
    const handle = ui.modal({
      title: '确认 SSH 主机密钥', subtitle: '首次连接需要验证远端主机身份。', size: 'narrow',
      content: `<div class="col"><div class="notice warning">${icon('shield')}<div>请通过可信渠道核对以下信息。仅在你确认主机可信时接受。</div></div><div class="result-item"><div class="row"><span class="muted">主机</span><span class="mono">${escapeHtml(payload.host)}:${escapeHtml(payload.port)}</span></div><div class="row" style="margin-top:7px"><span class="muted">指纹</span><span class="mono truncate" title="${escapeHtml(payload.hash)}">${escapeHtml(payload.hash)}</span></div></div></div>`,
      buttons: [{ label: '拒绝', action: 'reject', variant: 'danger' }, { label: '信任并连接', action: 'accept', variant: 'primary', icon: 'shield' }],
      onAction(action, _element, _event, close) {
        api('sshResolveHostKey', payload.requestId, action === 'accept').catch((error) => ui.toast(errorMessage(error), 'error'));
        close(action === 'accept');
      },
      onClose: () => { this.hostKeyModals.delete(payload.requestId); },
    });
    this.hostKeyModals.set(payload.requestId, handle.close);
  }

  handleZmodemStatus(payload) {
    const session = this.sessions.get(payload.sessionId);
    if (session) session.zmodemStatus = payload;
    if (['waiting', 'complete', 'error', 'rejected'].includes(payload.status)) {
      const message = payload.status === 'complete' ? `ZMODEM 传输完成：${payload.name}`
        : payload.status === 'waiting' ? payload.message || '等待远端 ZMODEM'
          : payload.status === 'rejected' ? `已跳过文件：${payload.name}`
            : `ZMODEM 传输失败：${payload.message}`;
      ui.toast(message, payload.status === 'error' ? 'error' : payload.status === 'complete' ? 'success' : 'info', 5000);
    }
    this.updateStatusDom();
  }

  handleZmodemOffer(payload) {
    const session = this.sessions.get(payload.sessionId);
    if (!session) return;
    const size = payload.size == null ? '未知大小' : formatBytes(payload.size);
    ui.modal({
      title: '收到 ZMODEM 文件', subtitle: `${session.host.name} 请求发送文件，请确认后选择保存位置。`, size: 'narrow',
      content: `<div class="result-item"><div class="row"><span class="muted">文件名</span><strong class="mono truncate">${escapeHtml(payload.name)}</strong></div><div class="row" style="margin-top:8px"><span class="muted">大小</span><span class="mono">${escapeHtml(size)}</span></div></div><div class="notice warning">${icon('shield')}<div>只保存到你选择的位置；远程文件名不会作为本地路径。</div></div>`,
      buttons: [{ label: '跳过', action: 'reject', variant: 'ghost' }, { label: '接收并保存', action: 'accept', variant: 'primary', icon: 'download' }],
      async onAction(action, _element, _event, close) {
        try {
          if (action === 'reject') { assertOk(await api('zmodemReject', payload.sessionId, payload.offerId)); close(); return; }
          const selected = assertOk(await api('saveFile', payload.name));
          const localPath = selected?.path || selected;
          if (!localPath) return;
          close();
          assertOk(await api('zmodemAccept', payload.sessionId, payload.offerId, localPath));
        } catch (error) { ui.toast(errorMessage(error), 'error'); }
      },
    });
  }

  async sendZmodem() {
    const session = this.current;
    if (!session || !['ssh', 'sftp'].includes(session.kind)) throw new Error('请先打开 SSH 终端。');
    const selected = assertOk(await api('selectFile', [{ name: '所有文件', extensions: [] }]));
    const localPath = selected?.path || selected?.filePath || selected?.files?.[0];
    if (!localPath) return;
    assertOk(await api('zmodemSend', session.id, localPath));
    ui.toast('文件已选择；请在远端执行 rz 开始接收。', 'info', 5000);
  }

  updateStatusDom() {
    const session = this.current;
    if (!session || app.route !== 'terminal') return;
    document.querySelectorAll('.terminal-tab').forEach((tab) => {
      const active = tab.dataset.id === session.id;
      tab.classList.toggle('active', active);
      const dot = tab.querySelector('.dot');
      if (dot) dot.className = `dot ${session.status === 'connected' ? 'online' : ['error', 'disconnected', 'closed'].includes(session.status) ? 'offline' : 'busy'}`;
    });
    const status = document.querySelector('[data-terminal-status]');
    if (status) status.textContent = ({ connected: '已连接', connecting: '连接中', disconnected: '已断开', closed: '已关闭', error: '连接错误', reconnecting: '重连中' })[session.status] || session.status;
    const recording = document.querySelector('[data-action="toggle-recording"]');
    recording?.classList.toggle('active', session.recording);
    const desktop = document.querySelector('[data-vnc-desktop]');
    if (desktop) desktop.textContent = session.desktopName || '--';
    const zmodem = document.querySelector('[data-zmodem-status]');
    if (zmodem) zmodem.textContent = session.zmodemStatus?.status || '—';
    const currentPath = document.querySelector('[data-terminal-path]');
    if (currentPath) currentPath.textContent = session.currentPath || '~';
    const statsReady = session.statsPath === session.currentPath;
    const dirs = document.querySelector('[data-terminal-dirs]');
    const files = document.querySelector('[data-terminal-files]');
    const total = document.querySelector('[data-terminal-total]');
    if (dirs) dirs.textContent = statsReady ? session.directoryStats.dirs : '—';
    if (files) files.textContent = statsReady ? session.directoryStats.files : '—';
    if (total) total.textContent = statsReady ? formatBytes(session.directoryStats.total) : '—';
  }

  setLayout(layout) {
    const session = this.current;
    if (!session || session.kind === 'vnc') return;
    session.layout = layout;
    if (layout !== 'single' && session.panes.length < 2) this.createPane(session);
    if (layout === 'single' && session.panes.length > 1) {
      session.panes.splice(1).forEach((pane) => { pane.term.dispose(); pane.element.remove(); });
    }
    renderCurrent();
  }

  async setFontSize(size) {
    if (this.current?.kind === 'vnc') return;
    const value = Math.max(9, Math.min(24, Number(size) || 13));
    app.state.settings.fontSize = value;
    this.sessions.forEach((session) => session.panes.forEach((pane) => { pane.term.options.fontSize = value; }));
    if (this.current) this.fitSession(this.current);
    await commit({ settings: { ...app.state.settings, fontSize: value, terminalFontSize: value } });
    this.updateStatusDom();
  }

  toggleSearch(force) {
    const search = document.querySelector('.terminal-search');
    if (!search) return;
    const show = typeof force === 'boolean' ? force : search.classList.contains('hidden');
    search.classList.toggle('hidden', !show);
    if (show) search.querySelector('input')?.focus();
  }

  findNext(query, direction = 'next') {
    const session = this.current;
    if (!session?.panes[0]?.searchAddon || !query) return;
    const options = { decorations: { activeMatchColorBackground: '#4f46e5', activeMatchColorForeground: '#ffffff', matchBackground: '#eab30888', matchForeground: '#11121a' } };
    if (direction === 'next') session.panes[0].searchAddon.findNext(query, options);
    else session.panes[0].searchAddon.findPrevious(query, options);
  }

  clearTerminal() { this.current?.panes.forEach((pane) => pane.term?.clear()); }

  toggleMonitor() { this.monitorVisible = !this.monitorVisible; renderCurrent(); }

  setMonitorTab(tab) {
    if (!this.current) return;
    this.current.monitorTab = tab;
    this.renderMonitor();
    if (tab === 'cpu') this.collectProcesses();
  }

  startMonitor() {
    this.stopMonitor();
    if (app.route !== 'terminal' || !this.current || this.current.status !== 'connected') return;
    this.collectMonitor(this.current);
    this.monitorTimer = setInterval(() => {
      if (app.route === 'terminal' && this.current?.status === 'connected' && !this.current.monitorPaused) this.collectMonitor(this.current);
    }, Math.max(3000, Number(app.state.settings.monitorInterval) || 5000));
  }

  stopMonitor() { if (this.monitorTimer) clearInterval(this.monitorTimer); this.monitorTimer = null; }

  toggleMonitorPause() {
    const session = this.current;
    if (!session) return;
    session.monitorPaused = !session.monitorPaused;
    if (!session.monitorPaused) this.collectMonitor(session, true);
    this.updateMonitorHeadDom(session);
  }

  updateMonitorHeadDom(session) {
    const label = document.querySelector('[data-monitor-updated]');
    if (label) {
      label.textContent = session.monitorPaused ? '已暂停' : session.metricsUpdatedAt ? `更新 ${new Date(session.metricsUpdatedAt).toLocaleTimeString('zh-CN', { hour12: false })}` : '采集中';
      label.classList.toggle('paused', session.monitorPaused);
    }
    const button = document.querySelector('[data-monitor-pause]');
    if (button) {
      const labelText = session.monitorPaused ? '继续自动刷新' : '暂停自动刷新';
      button.classList.toggle('active', session.monitorPaused);
      button.title = labelText;
      button.setAttribute('aria-label', labelText);
      button.innerHTML = icon(session.monitorPaused ? 'play' : 'pause', 13);
    }
  }

  async copyMonitorSnapshot() {
    const session = this.current;
    if (!session?.metrics) { ui.toast('监控数据尚未就绪。', 'warning'); return; }
    const metrics = session.metrics;
    const snapshot = {
      host: { name: session.host.name, address: session.host.host, username: session.host.username, protocol: session.host.protocol },
      capturedAt: new Date(session.metricsUpdatedAt || Date.now()).toISOString(),
      uptimeSeconds: metrics.uptime,
      cpu: { usage: metrics.cpuUsage, user: metrics.cpu.user, system: metrics.cpu.system, cores: metrics.cpu.cores, load: metrics.load },
      memory: { usage: metrics.memoryPercent, used: metrics.memoryUsed, total: metrics.memoryTotal, available: metrics.memory.available },
      disk: { usage: metrics.diskPercent, used: metrics.diskUsed, total: metrics.diskTotal, partitions: metrics.disks },
      network: { rxPerSecond: session.networkRate.rx, txPerSecond: session.networkRate.tx, interfaces: metrics.interfaces },
    };
    await navigator.clipboard.writeText(JSON.stringify(snapshot, null, 2));
    ui.toast('监控快照已复制到剪贴板。', 'success');
  }

  async collectMonitor(session = this.current, force = false) {
    if (!session || session.status !== 'connected' || (session.monitorPaused && !force) || (this.collecting && !force)) return;
    if (session.kind !== 'ssh' && session.kind !== 'sftp') return;
    this.collecting = true;
    try {
      const result = assertOk(await api('monitorCollect', session.id));
      session.metrics = normalizeMetrics(result);
      session.loadHistory.push(metricNumber(session.metrics.cpuUsage));
      session.loadHistory = session.loadHistory.slice(-36);
      const now = Date.now();
      session.metricsUpdatedAt = now;
      session.loadTimestamps.push(now);
      session.loadTimestamps = session.loadTimestamps.slice(-36);
      if (session.metrics.os === 'windows') {
        session.networkRate = { rx: session.metrics.rx, tx: session.metrics.tx };
        session.interfaceRates = Object.fromEntries(session.metrics.interfaces.map((item) => {
          const name = item.name || item.iface || item.interface || '未知';
          return [name, { rx: metricNumber(item.rx, item.rxBytes, item.bytesRecv), tx: metricNumber(item.tx, item.txBytes, item.bytesSent) }];
        }));
      } else if (session.lastNetworkSample) {
        const seconds = Math.max(0.001, (now - session.lastNetworkSample.at) / 1000);
        session.networkRate = {
          rx: Math.max(0, (session.metrics.rx - session.lastNetworkSample.rx) / seconds),
          tx: Math.max(0, (session.metrics.tx - session.lastNetworkSample.tx) / seconds),
        };
        const previousInterfaces = session.lastNetworkSample.interfaces || {};
        session.interfaceRates = Object.fromEntries(session.metrics.interfaces.map((item) => {
          const name = item.name || item.iface || item.interface || '未知';
          const previous = previousInterfaces[name];
          return [name, {
            rx: previous ? Math.max(0, (metricNumber(item.rx, item.rxBytes, item.bytesRecv) - previous.rx) / seconds) : 0,
            tx: previous ? Math.max(0, (metricNumber(item.tx, item.txBytes, item.bytesSent) - previous.tx) / seconds) : 0,
          }];
        }));
      }
      session.lastNetworkSample = {
        rx: session.metrics.rx,
        tx: session.metrics.tx,
        at: now,
        interfaces: Object.fromEntries(session.metrics.interfaces.map((item) => {
          const name = item.name || item.iface || item.interface || '未知';
          return [name, { rx: metricNumber(item.rx, item.rxBytes, item.bytesRecv), tx: metricNumber(item.tx, item.txBytes, item.bytesSent) }];
        })),
      };
      if (session.id === this.currentId && app.route === 'terminal') {
        this.renderMonitor();
        this.updateMonitorHeadDom(session);
      }
    } catch (error) {
      if (session.id === this.currentId) {
        const body = document.querySelector('[data-monitor-body]');
        if (body && !session.metrics) body.innerHTML = `<div class="monitor-empty">${icon('warning', 22)}<br>监控采集失败<br><span class="mono">${escapeHtml(errorMessage(error))}</span></div>`;
      }
    } finally { this.collecting = false; }
  }

  async collectProcesses() {
    const session = this.current;
    if (!session || session.status !== 'connected') return;
    try {
      const result = assertOk(await api('monitorProcesses', session.id));
      session.processes = Array.isArray(result) ? result : result.processes || result.rows || result.entries || [];
      if (session.id === this.currentId) this.renderMonitor();
    } catch (error) { ui.toast(`进程读取失败：${errorMessage(error)}`, 'error'); }
  }

  async killProcess(pid) {
    const session = this.current;
    if (!session) return;
    if (!await ui.confirm('结束进程', `确定向 PID ${pid} 发送终止信号？该操作可能影响远端服务。`, { danger: true, confirmLabel: '结束进程' })) return;
    try { assertOk(await api('monitorKill', session.id, Number(pid))); ui.toast('已请求结束进程。', 'success'); this.collectProcesses(); }
    catch (error) { ui.toast(errorMessage(error), 'error'); }
  }

  metricCard(label, iconName, value, detail, percent, color = '', secondary = '') {
    return `<div class="metric-card"><div class="metric-label">${icon(iconName, 12)}${escapeHtml(label)}</div><div class="metric-value">${escapeHtml(value)}</div><div class="metric-detail ${secondary ? 'metric-detail-row' : ''}"><span>${escapeHtml(detail)}</span>${secondary ? `<span>${escapeHtml(secondary)}</span>` : ''}</div>${percent != null ? `<div class="progress-track"><div class="progress-fill ${color}" style="width:${Math.max(0, Math.min(100, Number(percent) || 0))}%"></div></div>` : ''}</div>`;
  }

  networkMetricCard(session) {
    return `<div class="metric-card network-card"><div class="metric-label">${icon('network', 12)}网络</div><div class="network-card-values"><span class="rx">↓ ${formatBytes(session.networkRate.rx)}/s</span><span class="tx">↑ ${formatBytes(session.networkRate.tx)}/s</span></div><div class="metric-detail">实时吞吐</div></div>`;
  }

  partitionTable(metrics) {
    if (!metrics.disks.length) return '<div class="monitor-empty">未返回磁盘分区信息</div>';
    return `<table class="monitor-table"><thead><tr><th>挂载点</th><th>容量</th><th>使用</th></tr></thead><tbody>${metrics.disks.slice(0, 12).map((disk) => {
      const mount = disk.mount || disk.mountpoint || disk.target || disk.fs || disk.name || '未知';
      const size = metricNumber(disk.size, disk.total);
      const used = metricNumber(disk.used, disk.usePercent);
      const percent = metricNumber(disk.usePercent, disk.percent, size ? used / size * 100 : 0);
      return `<tr><td title="${escapeHtml(mount)}">${escapeHtml(mount)}</td><td>${formatBytes(size)}</td><td>${Number.isFinite(Number(percent)) ? percent.toFixed(0) : 0}%</td></tr>`;
    }).join('')}</tbody></table>`;
  }

  trendChart(session) {
    const values = session.loadHistory.length > 1 ? session.loadHistory : [0, 0];
    const timestamps = session.loadTimestamps.length ? session.loadTimestamps : [Date.now()];
    const pointList = values.map((value, index) => [(index / (values.length - 1) * 480).toFixed(1), (100 - Math.max(0, Math.min(100, value)) * .84).toFixed(1)]);
    const points = pointList.map(([x, y]) => `${x},${y}`).join(' ');
    const [lastX, lastY] = pointList.at(-1);
    const labels = Array.from({ length: 7 }, (_, index) => {
      const timestamp = timestamps[Math.round(index * (timestamps.length - 1) / 6)] || timestamps.at(-1);
      return new Date(timestamp).toLocaleTimeString('zh-CN', { hour12: false });
    });
    return `<div class="trend-chart"><svg viewBox="0 0 480 112" preserveAspectRatio="none" aria-label="CPU 负载趋势"><defs><linearGradient id="cpu-trend-fill" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="#22d3ee" stop-opacity=".3"/><stop offset="55%" stop-color="#6d5bff" stop-opacity=".12"/><stop offset="100%" stop-color="#6d5bff" stop-opacity="0"/></linearGradient><linearGradient id="cpu-trend-stroke" x1="0" y1="0" x2="1" y2="0"><stop offset="0%" stop-color="#7c5cff"/><stop offset="55%" stop-color="#4f8ff5"/><stop offset="100%" stop-color="#22d3ee"/></linearGradient></defs><g class="trend-grid"><line x1="0" y1="16" x2="480" y2="16"/><line x1="0" y1="44" x2="480" y2="44"/><line x1="0" y1="72" x2="480" y2="72"/><line x1="0" y1="100" x2="480" y2="100"/></g><path d="M0,100 L${points.replaceAll(' ', ' L')} L480,112 L0,112 Z" fill="url(#cpu-trend-fill)"/><polyline points="${points}" fill="none" stroke="url(#cpu-trend-stroke)" stroke-width="2" stroke-linejoin="round" stroke-linecap="round" vector-effect="non-scaling-stroke"/><circle class="trend-last" cx="${lastX}" cy="${lastY}" r="3.2" vector-effect="non-scaling-stroke"/></svg></div><div class="trend-chart-labels">${labels.map((label) => `<span>${escapeHtml(label)}</span>`).join('')}</div>`;
  }

  partitionList(metrics) {
    if (!metrics.disks.length) return '<div class="monitor-empty">未返回磁盘分区信息</div>';
    return `<div class="monitor-list partition-list">${metrics.disks.slice(0, 8).map((disk) => {
      const mount = disk.mount || disk.mountpoint || disk.target || disk.fs || disk.name || '未知';
      const size = metricNumber(disk.size, disk.total);
      const used = metricNumber(disk.used, disk.usePercent);
      const percent = Math.max(0, Math.min(100, metricNumber(disk.usePercent, disk.percent, size ? used / size * 100 : 0)));
      return `<div class="partition-row"><div class="partition-head"><span class="mono truncate">${escapeHtml(mount)}</span><span>${percent.toFixed(0)}%</span></div><div class="progress-track"><div class="progress-fill ${percent > 85 ? 'yellow' : ''}" style="width:${percent}%"></div></div></div>`;
    }).join('')}</div>`;
  }

  interfaceList(metrics, session = this.current) {
    if (!metrics.interfaces.length) return '<div class="monitor-empty">未返回网络接口信息</div>';
    return `<div class="monitor-list interface-list">${metrics.interfaces.slice(0, 10).map((item) => {
      const name = item.name || item.iface || item.interface || '未知';
      const rate = session?.interfaceRates?.[name] || { rx: 0, tx: 0 };
      return `<div class="monitor-list-row interface-row"><span class="mono">${escapeHtml(name)}</span><div class="monitor-list-side network-values"><span>↓ ${formatBytes(rate.rx)}/s</span><span>↑ ${formatBytes(rate.tx)}/s</span></div></div>`;
    }).join('')}</div>`;
  }

  gpuCard(device, index) {
    const gpuIndex = device.index ?? index;
    const usage = Math.max(0, Math.min(100, metricNumber(device.usage)));
    const memoryTotal = metricNumber(device.memoryTotal);
    const memoryUsed = metricNumber(device.memoryUsed);
    const memoryPercent = memoryTotal > 0 ? Math.max(0, Math.min(100, memoryUsed / memoryTotal * 100)) : 0;
    const hasValue = (value) => value != null && value !== '' && Number.isFinite(Number(value));
    const show = (value) => value ?? '--';
    const temp = hasValue(device.temperature) ? `${Number(device.temperature).toFixed(1)}°C` : show(null);
    const fan = hasValue(device.fanSpeed) ? `${Math.round(Number(device.fanSpeed))}%` : show(null);
    const power = hasValue(device.power) ? `${Math.round(Number(device.power))}W` : show(null);
    const memUsage = hasValue(device.memoryUsage) ? `${Math.round(Number(device.memoryUsage))}%` : (memoryTotal > 0 ? `${Math.round(memoryPercent)}%` : show(null));
    const tile = (label, value, iconName, tone = '') => `<div class="gpu-tile ${tone}"><span class="gpu-tile-label">${escapeHtml(label)}</span><strong class="gpu-tile-value">${escapeHtml(value)}</strong><span class="gpu-tile-icon">${icon(iconName, 15)}</span></div>`;
    const ticks = Array.from({ length: 10 }, (_, tick) => `<i style="left:${((tick + 1) * 100 / 11).toFixed(2)}%"></i>`).join('');
    return `<section class="gpu-card">
      <header class="gpu-card-head">
        <span class="gpu-card-badge">${icon('gpuScreen', 18)}</span>
        <div class="gpu-card-title"><span class="gpu-card-name truncate">${escapeHtml(device.name || 'GPU')}</span><span class="gpu-card-sub mono">NVIDIA GPU #gpu${escapeHtml(gpuIndex)}</span></div>
        <div class="gpu-card-util"><strong>${usage.toFixed(0)}%</strong><span>GPU Utilization</span></div>
      </header>
      <div class="gpu-tiles">${tile('GPU 温度', temp, 'thermometer')}${tile('风扇转速', fan, 'fan')}${tile('功耗 (POWER)', power, 'bolt', 'power')}${tile('显存使用', memUsage, 'activity')}</div>
      <div class="gpu-vram">
        <div class="gpu-vram-head"><span class="gpu-vram-label">VRAM MEMORY</span><span class="gpu-vram-value"><strong>${escapeHtml(formatBytes(memoryUsed))}</strong><em> / ${escapeHtml(formatBytes(memoryTotal))}</em></span></div>
        <div class="gpu-vram-track"><span class="gpu-vram-ticks">${ticks}</span><span class="gpu-vram-fill" style="width:${memoryPercent.toFixed(1)}%"></span></div>
      </div>
    </section>`;
  }

  gpuProcessTable(processes) {
    return `<table class="monitor-table"><thead><tr><th>GPU</th><th>PID</th><th>进程</th><th>显存</th></tr></thead><tbody>${processes.slice(0, 20).map((process) => `<tr><td>${process.gpuIndex == null ? '--' : escapeHtml(process.gpuIndex)}</td><td>${escapeHtml(process.pid)}</td><td title="${escapeHtml(process.name)}">${escapeHtml(process.name)}</td><td>${formatBytes(process.memoryUsed)}</td></tr>`).join('')}</tbody></table>`;
  }

  processTable(limit = 20) {
    const processes = this.current?.processes || [];
    if (!processes.length) return '<div class="monitor-empty">点击“处理器”页签读取远端进程</div>';
    return `<table class="monitor-table"><thead><tr><th>进程</th><th>PID</th><th>CPU</th><th>内存</th><th></th></tr></thead><tbody>${processes.slice(0, limit).map((process) => `<tr><td title="${escapeHtml(process.command || process.name)}">${escapeHtml(process.command || process.name || '未知')}</td><td>${escapeHtml(process.pid)}</td><td>${escapeHtml(process.cpu ?? process.cpuUsage ?? '--')}${process.cpu != null || process.cpuUsage != null ? '%' : ''}</td><td>${escapeHtml(process.mem ?? process.memoryPercent ?? '--')}${process.mem != null || process.memoryPercent != null ? '%' : ''}</td><td><button class="btn btn-ghost btn-icon btn-sm" data-action="kill-process" data-id="${escapeHtml(process.pid)}" aria-label="结束进程">${icon('close', 11)}</button></td></tr>`).join('')}</tbody></table>`;
  }

  renderMonitor() {
    const session = this.current;
    const body = document.querySelector('[data-monitor-body]');
    if (!body || !session || app.route !== 'terminal') return;
    document.querySelectorAll('.monitor-tab').forEach((tab) => tab.classList.toggle('active', tab.dataset.id === session.monitorTab));
    if (!session.metrics) {
      body.innerHTML = `<div class="monitor-empty">${session.status === 'connected' ? '<span class="loading-spinner"></span><br><br>' : icon('activity', 24) + '<br><br>'}${session.status === 'connected' ? '正在采集主机指标…' : '连接主机后显示实时监控'}</div>`;
      return;
    }
    const metrics = session.metrics;
    const tabs = { overview: 'overview', cpu: 'cpu', gpu: 'gpu', memory: 'memory', disk: 'disk', network: 'network' };
    const tab = tabs[session.monitorTab] || 'overview';
    if (tab === 'cpu') {
      body.innerHTML = `<div class="monitor-section-title"><span>处理器</span><button class="btn btn-ghost btn-icon btn-sm" data-action="refresh-monitor" aria-label="刷新进程">${icon('refresh', 13)}</button></div>${this.metricCard('CPU 使用率', 'cpu', `${metrics.cpuUsage.toFixed(1)}%`, metrics.cpu.model || metrics.cpu.brand || `${metrics.cpu.cores || metrics.cpu.cpus || '--'} 核`, metrics.cpuUsage, metrics.cpuUsage > 80 ? 'yellow' : 'green')}<div class="monitor-section-title" style="margin-top:14px"><span>进程</span><span class="muted">${session.processes.length}</span></div>${this.processTable(30)}`;
      return;
    }
    if (tab === 'memory') {
      body.innerHTML = `<div class="monitor-section-title"><span>内存</span></div>${this.metricCard('内存使用率', 'memory', `${metrics.memoryPercent.toFixed(1)}%`, `${formatBytes(metrics.memoryUsed)} / ${formatBytes(metrics.memoryTotal)}`, metrics.memoryPercent, metrics.memoryPercent > 85 ? 'yellow' : 'green')}<div class="monitor-section-title" style="margin-top:14px"><span>详细信息</span></div><div class="metric-grid">${this.metricCard('可用', 'memory', formatBytes(metricNumber(metrics.memory.free, metrics.memory.available)), metrics.memory.swapTotal ? `交换 ${formatBytes(metricNumber(metrics.memory.swapUsed))}` : '物理内存', null)}${this.metricCard('缓存', 'memory', formatBytes(metricNumber(metrics.memory.cached, metrics.memory.buffcache)), '系统缓存', null)}</div>`;
      return;
    }
    if (tab === 'disk') {
      body.innerHTML = `<div class="monitor-section-title"><span>磁盘概况</span></div>${this.metricCard('磁盘使用率', 'hardDrive', `${metrics.diskPercent.toFixed(1)}%`, `${formatBytes(metrics.diskUsed)} / ${formatBytes(metrics.diskTotal)}`, metrics.diskPercent, metrics.diskPercent > 85 ? 'yellow' : '')}<div class="monitor-section-title" style="margin-top:14px"><span>分区</span></div>${this.partitionTable(metrics)}`;
      return;
    }
    if (tab === 'network') {
      body.innerHTML = `<div class="monitor-section-title"><span>网络流量</span></div><div class="metric-grid">${this.metricCard('总接收', 'download', formatBytes(metrics.rx), '启动后累计', null)}${this.metricCard('总发送', 'upload', formatBytes(metrics.tx), '启动后累计', null)}</div><div class="monitor-section-title" style="margin-top:14px"><span>网络接口</span><span class="muted">${metrics.interfaces.length}</span></div><section class="tool-section">${this.interfaceList(metrics, session)}</section>`;
      return;
    }
    if (tab === 'gpu') {
      const gpu = metrics.gpu || {};
      const devices = Array.isArray(gpu.devices) ? gpu.devices : [];
      const processes = Array.isArray(gpu.processes) ? gpu.processes : [];
      const detected = Array.isArray(gpu.detected) ? gpu.detected : [];
      const cards = devices.length
        ? `<div class="gpu-list">${devices.map((device, index) => this.gpuCard(device, index)).join('')}</div>`
        : `<div class="monitor-empty">${icon('gpu', 25)}<br>远端未返回实时显卡指标${detected.length ? `<div class="gpu-detected">${detected.map((line) => escapeHtml(line)).join('<br>')}</div><div>检测到以上显示设备，但远端没有可用的 nvidia-smi（AMD sysfs 也不可读），因此取不到利用率与显存。</div>` : '<div>系统可能没有独立显卡，或未安装监控工具。</div>'}</div>`;
      const processSection = devices.length || processes.length
        ? `<div class="monitor-section-title gpu-procs-title"><span>显存占用进程</span><span class="muted">${processes.length}</span></div>${processes.length ? `<section class="tool-section">${this.gpuProcessTable(processes)}</section>` : '<div class="monitor-empty">当前没有算力进程占用显存</div>'}`
        : '';
      body.innerHTML = `${cards}${processSection}`;
      return;
    }
    const host = metrics.host;
    const load = Array.isArray(metrics.load) ? metrics.load.slice(0, 3).map((value) => Number(value).toFixed(2)).join(' / ') : String(metrics.load || '--');
    const cpuDetail = metrics.cpu.user != null || metrics.cpu.system != null
      ? `User ${metricNumber(metrics.cpu.user).toFixed(1)}% · Sys ${metricNumber(metrics.cpu.system).toFixed(1)}%`
      : `${metrics.cpu.cores || metrics.cpu.cpus || '--'} 核`;
    const osLabel = [host.os === 'linux' ? 'Linux' : host.os === 'windows' ? 'Windows' : host.os, host.distro, host.kernel].filter(Boolean).join(' ');
    body.innerHTML = `<section class="tool-overview">
      <div class="tool-host-card"><span class="protocol-tile">${icon('server', 20)}</span><div class="tool-host-main"><div class="tool-host-title"><span class="monitor-host-name">${escapeHtml(session.host.name)}</span><span class="tool-host-address">${escapeHtml(session.host.host)}</span></div><div class="tool-host-subtitle"><span>${escapeHtml(session.host.username || '')}</span><span class="tool-host-dot">•</span><span class="truncate">${escapeHtml(osLabel || session.kind.toUpperCase())}</span></div></div><div class="tool-uptime"><span>运行时间</span><strong>${escapeHtml(formatUptime(metrics.uptime))}</strong></div></div>
      <div class="tool-summary-grid">${this.metricCard('CPU', 'cpu', `${Math.round(metrics.cpuUsage)}%`, cpuDetail, metrics.cpuUsage, metrics.cpuUsage > 80 ? 'yellow' : 'green')}${this.metricCard('内存', 'memory', `${Math.round(metrics.memoryPercent)}%`, formatBytes(metrics.memoryUsed), metrics.memoryPercent, metrics.memoryPercent > 85 ? 'yellow' : 'green', formatBytes(metrics.memoryTotal))}${this.metricCard('磁盘', 'hardDrive', `${Math.round(metrics.diskPercent)}%`, formatBytes(metrics.diskUsed), metrics.diskPercent, 'yellow', formatBytes(metrics.diskTotal))}${this.networkMetricCard(session)}</div>
      <section class="tool-section"><div class="tool-section-title"><span>${icon('activity', 14)}CPU 负载趋势</span><span class="muted mono">${escapeHtml(load)}</span></div>${this.trendChart(session)}</section>
      <section class="tool-section"><div class="tool-section-title"><span>${icon('hardDrive', 14)}磁盘分区</span><span class="muted">${metrics.disks.length}</span></div>${this.partitionList(metrics)}</section>
      <section class="tool-section"><div class="tool-section-title"><span>${icon('network', 14)}网络接口</span><span class="muted">${metrics.interfaces.length}</span></div>${this.interfaceList(metrics, session)}</section>
    </section>`;
  }

  async toggleRecording() {
    const session = this.current;
    if (!session) return;
    try {
      if (session.recording) { assertOk(await api('sessionStopLog', session.id)); session.recording = false; ui.toast('会话录制已停止。', 'success'); }
      else { assertOk(await api('sessionStartLog', session.id)); session.recording = true; ui.toast('会话录制已开始。', 'success'); }
      this.updateStatusDom();
    } catch (error) { ui.toast(errorMessage(error), 'error'); }
  }

  openHostPicker() {
    const hosts = app.state.hosts.filter((host) => host.protocol !== 'RDP');
    ui.modal({
      title: '新建终端', subtitle: '选择主机建立真实 SSH、Telnet、串口或 VNC 会话。', size: 'wide',
      content: `<div class="toolbar-search" style="width:100%;margin-bottom:12px">${icon('search', 15)}<input id="terminal-host-search" class="input" placeholder="搜索主机…" /></div><div class="palette-list" style="max-height:390px">${hosts.map((host) => `<button class="palette-item" data-modal-action="pick-host" data-pick-host="${escapeHtml(host.id)}"><div class="palette-name">${icon('terminal', 15)}${escapeHtml(host.name)}<span class="badge protocol-${escapeHtml(String(host.protocol).toLowerCase())}">${escapeHtml(protocolLabel(host.protocol))}</span></div><div class="palette-command">${escapeHtml(host.username || '')}@${escapeHtml(host.host)}:${escapeHtml(host.port)}</div></button>`).join('') || '<div class="palette-empty">还没有可连接的主机</div>'}</div>`,
      buttons: [{ label: '取消', action: 'close', variant: 'ghost' }],
      onAction(action, element, _event, close) {
        if (action !== 'pick-host') return;
        const id = element.dataset.pickHost;
        if (id) { close(); this.openHost(id); }
      },
      onMount(modal) {
        const input = modal.querySelector('#terminal-host-search');
        input.addEventListener('input', () => {
          const query = input.value.toLowerCase();
          modal.querySelectorAll('[data-pick-host]').forEach((button) => button.classList.toggle('hidden', !button.textContent.toLowerCase().includes(query)));
        });
      },
    });
  }

  async openSftp() {
    if (!this.current) return;
    await this.refreshCurrentPath(this.current);
    const { openSftp } = await import('./terminalTools.js');
    openSftp(this.current);
  }

  async openTunnel() {
    if (!this.current) return;
    const { openTunnel } = await import('./terminalTools.js');
    openTunnel(this.current);
  }

  async openBatch() {
    const { openBatch } = await import('./terminalTools.js');
    openBatch();
  }

  async openHistory() {
    const { openHistory } = await import('./terminalTools.js');
    openHistory(this.current);
  }

  dispose() {
    this.stopMonitor();
    this.unsubscribers.forEach((unsubscribe) => unsubscribe());
    this.unsubscribers = [];
    this.sessions.forEach((_session, id) => this.disposeSession(id, false));
    this.sessions.clear(); this.order = []; this.currentId = '';
  }
}

export const TerminalManager = new TerminalSessionManager();
