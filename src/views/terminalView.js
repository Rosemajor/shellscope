import { icon } from '../icons.js';
import { app, ui, navigate, renderCurrent, escapeHtml, errorMessage, formatBytes, protocolLabel, actionHtml } from '../app.js';
import { TerminalManager } from '../terminal.js';
import { commandCatalog, collectCommandSuggestions } from '../commandCatalog.js';

export function header() {
  const session = TerminalManager.current;
  return {
    title: '终端', subtitle: session ? `${protocolLabel(session.host.protocol)} · ${session.host.name}` : '没有活动会话',
    actions: `${actionHtml('new-terminal', '+ 新建终端', { variant: 'primary', icon: 'plus' })}`,
  };
}

export function secondary() {
  return `<div class="secondary-head"><span class="secondary-title">会话</span><button class="btn btn-ghost btn-icon btn-sm" data-action="new-terminal" aria-label="新建终端">${icon('plus', 15)}</button></div>
    <div class="side-section"><div class="side-label"><span>活动会话</span><span class="count">${TerminalManager.order.length}</span></div>
      ${TerminalManager.order.map((id) => {
        const session = TerminalManager.sessions.get(id);
        if (!session) return '';
        return `<button class="side-item ${TerminalManager.currentId === id ? 'active' : ''}" data-action="activate-terminal" data-id="${escapeHtml(id)}"><span class="dot ${session.status === 'connected' ? 'online' : ['error', 'disconnected', 'closed'].includes(session.status) ? 'offline' : 'busy'}"></span><span class="side-name">${escapeHtml(session.host.name)}</span><span class="count">${escapeHtml(protocolLabel(session.host.protocol))}</span></button>`;
      }).join('') || '<div class="muted" style="font-size:11px;padding:10px">暂无活动会话</div>'}
    </div>
    <div class="side-section"><div class="side-label"><span>最近连接</span>${icon('history', 12)}</div>
      ${app.state.hosts.slice().sort((a, b) => String(b.lastConnected || '').localeCompare(String(a.lastConnected || ''))).slice(0, 8).map((host) => `<button class="side-item" data-action="connect-host" data-id="${escapeHtml(host.id)}">${icon(host.protocol === 'RDP' || host.protocol === 'VNC' ? 'monitor' : 'terminal', 16)}<span class="side-name">${escapeHtml(host.name)}</span></button>`).join('') || '<div class="muted" style="font-size:11px;padding:10px">从主机管理添加主机</div>'}
    </div>
    <div class="sidebar-footer"><span class="kbd">Ctrl</span> + <span class="kbd">T</span> 新建终端<br><span class="kbd">Ctrl</span> + <span class="kbd">F</span> 搜索终端内容</div>`;
}

function terminalTabs(session) {
  return `<div class="terminal-tabs"><div class="terminal-tab-strip">${TerminalManager.order.map((id) => {
    const sessionItem = TerminalManager.sessions.get(id);
    if (!sessionItem) return '';
    return `<div class="terminal-tab ${TerminalManager.currentId === id ? 'active' : ''}" data-action="activate-terminal" data-id="${escapeHtml(id)}" role="tab" aria-selected="${TerminalManager.currentId === id}"><span class="dot ${sessionItem.status === 'connected' ? 'online' : ['error', 'disconnected', 'closed'].includes(sessionItem.status) ? 'offline' : 'busy'}"></span><span class="terminal-tab-label">${escapeHtml(protocolLabel(sessionItem.host.protocol))} · ${escapeHtml(sessionItem.host.name)}</span><button class="terminal-tab-close" data-action="close-terminal" data-id="${escapeHtml(id)}" aria-label="关闭会话">${icon('close', 12)}</button></div>`;
  }).join('')}<button class="terminal-new-tab" data-action="new-terminal" aria-label="新建终端">${icon('plus', 16)}</button></div>${session ? terminalToolbar(session) : ''}</div>`;
}

function terminalToolbar(session) {
  if (session.kind === 'vnc') {
    return `<div class="terminal-toolbar" data-testid="terminal-toolbar">
      <button class="btn" data-action="reconnect-terminal">${icon('refresh', 14)}<span class="toolbar-label">重连</span></button>
      <button class="btn" data-action="vnc-ctrl-alt-del">${icon('command', 14)}<span class="toolbar-label">Ctrl + Alt + Del</span></button>
      <button class="btn" data-action="vnc-paste">${icon('note', 14)}<span class="toolbar-label">粘贴剪贴板</span></button>
      <button class="btn" data-action="vnc-scale">${icon('monitor', 14)}<span class="toolbar-label">适应窗口</span></button>
      <span class="toolbar-divider"></span><span class="spacer"></span>
      <span class="muted toolbar-label">${escapeHtml(session.desktopName || session.host.name)}</span>
      <button class="btn btn-icon" data-action="toggle-fullscreen" title="全屏">${icon('maximize', 14)}</button>
    </div>`;
  }
  return `<div class="terminal-toolbar" data-testid="terminal-toolbar">
    <button class="btn" data-action="command-palette">${icon('command', 14)}<span class="toolbar-label">快捷指令</span>${icon('chevronDown', 11)}</button>
    <button class="btn" data-action="terminal-layout-menu">${icon('split', 14)}<span class="toolbar-label">分屏 / 布局</span>${icon('chevronDown', 11)}</button>
    <button class="btn" data-action="terminal-tools-menu">${icon('tool', 14)}<span class="toolbar-label">工具</span>${icon('chevronDown', 11)}</button>
    <button class="btn" data-action="navigate" data-route="ai">${icon('sparkles', 14)}<span class="toolbar-label">AI</span></button>
    <span class="spacer"></span>
    <button class="btn ${TerminalManager.monitorVisible ? 'active' : ''}" data-action="toggle-monitor" title="监控面板">${icon('activity', 14)}</button>
    <button class="btn btn-icon" data-action="toggle-fullscreen" title="全屏">${icon('maximize', 14)}</button>
  </div>`;
}

const MONITOR_TABS = [
  ['overview', '综合', 'layers'],
  ['cpu', 'CPU', 'cpu'],
  ['gpu', 'GPU', 'gpuScreen'],
  ['memory', 'MEM', 'memory'],
  ['disk', 'DISK', 'hardDrive'],
  ['network', 'NET', 'wifi'],
];

function monitorUpdatedLabel(session) {
  if (session.monitorPaused) return '已暂停';
  if (!session.metricsUpdatedAt) return '采集中';
  return `更新 ${new Date(session.metricsUpdatedAt).toLocaleTimeString('zh-CN', { hour12: false })}`;
}

function monitorPanel(session) {
  if (session.kind === 'vnc') return '';
  return `<aside class="monitor-panel ${TerminalManager.monitorVisible ? '' : 'hidden'}" data-testid="monitor-panel" aria-label="主机监控">
    <div class="monitor-panel-head">
      <button class="monitor-view-tab active" data-action="monitor-tab" data-id="overview">${icon('barChart', 15)}<span>工具</span></button>
      <div class="monitor-head-actions"><span class="monitor-updated ${session.monitorPaused ? 'paused' : ''}" data-monitor-updated>${monitorUpdatedLabel(session)}</span><button class="monitor-head-button ${session.monitorPaused ? 'active' : ''}" data-action="toggle-monitor-pause" data-monitor-pause title="${session.monitorPaused ? '继续自动刷新' : '暂停自动刷新'}" aria-label="${session.monitorPaused ? '继续自动刷新' : '暂停自动刷新'}">${icon(session.monitorPaused ? 'play' : 'pause', 13)}</button><button class="monitor-head-button" data-action="refresh-monitor" title="立即刷新" aria-label="立即刷新">${icon('refresh', 13)}</button></div>
      <button class="monitor-ai-tab" data-action="navigate" data-route="ai"><span class="monitor-ai-inner">${icon('bot', 15)}<span>AI</span></span></button>
    </div>
    <div class="monitor-tabs"><div class="monitor-tab-list">${MONITOR_TABS.map(([id, label, iconName]) => `<button class="monitor-tab ${session.monitorTab === id ? 'active' : ''}" data-action="monitor-tab" data-id="${id}">${icon(iconName, 14)}<span>${label}</span></button>`).join('')}</div><button class="monitor-tab-collapse" data-action="toggle-monitor" title="收起监控面板" aria-label="收起监控面板">${icon('panelRight', 15)}</button></div>
    <div class="monitor-body" data-monitor-body></div>
  </aside>`;
}

function terminalStatus(session) {
  if (session.kind === 'vnc') {
    return `<div class="terminal-statusbar"><span class="terminal-status-item compact"><span class="dot ${session.status === 'connected' ? 'online' : 'offline'}"></span><strong data-terminal-status>${escapeHtml(session.status)}</strong></span><span class="terminal-status-item compact">VNC <strong>${escapeHtml(session.host.host)}:${session.host.port}</strong></span><span class="terminal-status-item compact">DESKTOP <strong data-vnc-desktop>${escapeHtml(session.desktopName || '--')}</strong></span><span class="spacer"></span><span class="terminal-status-item compact">RFB · noVNC</span></div>`;
  }
  const statsReady = session.statsPath === session.currentPath;
  const stat = (iconName, label, value, testId = '', extraClass = '') => `<span class="terminal-status-item ${extraClass}"><span class="terminal-status-label">${icon(iconName, 11)}${label}</span><strong ${testId ? `data-${testId}` : ''}>${value}</strong></span>`;
  return `<div class="terminal-statusbar" data-testid="terminal-statusbar"><div class="terminal-status-actions"><button class="btn" data-action="batch-execute">${icon('bolt', 13)}批执行</button><button class="btn" data-action="open-tunnel">${icon('tunnel', 13)}隧道</button><button class="btn" data-action="open-sftp">${icon('folder', 13)}文件</button><button class="btn" data-action="reconnect-terminal">${icon('refresh', 13)}重连</button><button class="btn" data-action="terminal-history">${icon('history', 13)}历史命令</button><button class="btn ${session.recording ? 'active' : ''}" data-action="toggle-recording">${icon('record', 13)}录制</button></div><div class="terminal-status-meta"><span>${session.panes[0]?.term?.cols || 90} × ${session.panes[0]?.term?.rows || 26}</span><span>UTF-8</span></div><div class="terminal-status-stats">${stat('folder', 'PATH', escapeHtml(session.currentPath || '~'), 'terminal-path', 'path')}${stat('folder', 'DIR', statsReady ? session.directoryStats.dirs : '—', 'terminal-dirs', 'dir')}${stat('file', 'FILE', statsReady ? session.directoryStats.files : '—', 'terminal-files', 'file')}${stat('archive', 'TOTAL', statsReady ? formatBytes(session.directoryStats.total) : '—', 'terminal-total', 'total')}</div></div>`;
}

export function render() {
  const session = TerminalManager.current;
  if (!session) {
    return `<div class="terminal-page" data-testid="terminal-view">${terminalTabs()}<div class="terminal-empty"><div class="terminal-empty-inner"><div class="empty-icon">${icon('terminal', 29)}</div><h2>打开一个终端会话</h2><p>连接 SSH、Telnet、串口或 VNC 主机。所有输入都会通过 Electron 后端发送到真实设备。</p><button class="btn btn-primary btn-lg" data-action="new-terminal">${icon('plus', 15)}新建终端 <span class="kbd" style="margin-left:5px">Ctrl+T</span></button>${app.state.hosts.length ? `<div class="recent-host-list">${app.state.hosts.slice(0, 6).map((host) => `<button class="recent-host-chip" data-action="connect-host" data-id="${escapeHtml(host.id)}"><span class="dot ${host.lastConnected ? 'online' : 'offline'}"></span><span class="truncate">${escapeHtml(host.name)}</span><span class="badge">${escapeHtml(protocolLabel(host.protocol))}</span></button>`).join('')}</div>` : ''}</div></div></div>`;
  }
  const paneCount = session.layout === 'single' ? 1 : 2;
  return `<div class="terminal-page" data-testid="terminal-view">
    <div class="terminal-layout"><div class="terminal-primary">${terminalTabs(session)}<div class="terminal-workspace"><div class="terminal-panes ${session.layout}">${Array.from({ length: paneCount }, (_, index) => `<div class="terminal-pane"><div class="terminal-mount" data-pane="${index}"></div></div>`).join('')}</div><div class="terminal-search hidden"><input class="input" placeholder="搜索终端内容…" data-terminal-search-input /><button class="btn btn-ghost btn-icon btn-sm" data-action="terminal-search-up" aria-label="上一个">${icon('chevronLeft', 14)}</button><button class="btn btn-ghost btn-icon btn-sm" data-action="terminal-search-down" aria-label="下一个">${icon('chevronRight', 14)}</button><button class="btn btn-ghost btn-icon btn-sm" data-action="terminal-search-close" aria-label="关闭搜索">${icon('close', 14)}</button></div></div></div>${monitorPanel(session)}</div>
    ${terminalStatus(session)}</div>`;
}

export async function afterRender() {
  TerminalManager.mountCurrent();
  const input = document.querySelector('[data-terminal-search-input]');
  if (input) {
    input.addEventListener('input', () => TerminalManager.findNext(input.value));
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') { event.preventDefault(); TerminalManager.findNext(input.value, event.shiftKey ? 'previous' : 'next'); }
    });
  }
}

function layoutMenu(element) {
  ui.contextMenu({ currentTarget: element, clientX: element.getBoundingClientRect().left, clientY: element.getBoundingClientRect().bottom }, [
    { label: '单屏', icon: 'terminal', action: 'single', run: () => TerminalManager.setLayout('single') },
    { label: '垂直分屏', icon: 'columns', action: 'vertical', run: () => TerminalManager.setLayout('vertical') },
    { label: '水平分屏', icon: 'split', action: 'horizontal', run: () => TerminalManager.setLayout('horizontal') },
  ]);
}

function toolsMenu(element) {
  const session = TerminalManager.current;
  ui.contextMenu({ currentTarget: element, clientX: element.getBoundingClientRect().left, clientY: element.getBoundingClientRect().bottom }, [
    { label: '增大字号', icon: 'plus', shortcut: 'Ctrl++', action: 'font-up', run: () => TerminalManager.setFontSize(Number(app.state.settings.fontSize) + 1) },
    { label: '减小字号', icon: 'minus', shortcut: 'Ctrl+-', action: 'font-down', run: () => TerminalManager.setFontSize(Number(app.state.settings.fontSize) - 1) },
    { label: '搜索内容', icon: 'search', shortcut: 'Ctrl+F', action: 'search', run: () => TerminalManager.toggleSearch(true) },
    { label: '清屏', icon: 'trash', action: 'clear', run: () => TerminalManager.clearTerminal() },
    { divider: true },
    { label: session?.recording ? '停止录制' : '开始录制', icon: 'record', action: 'record', run: () => TerminalManager.toggleRecording() },
    { label: 'SFTP 文件管理', icon: 'folder', action: 'sftp', run: () => TerminalManager.openSftp() },
    { label: 'ZMODEM 发送文件', icon: 'upload', action: 'zmodem', run: () => TerminalManager.sendZmodem() },
    { label: TerminalManager.monitorVisible ? '隐藏监控面板' : '显示监控面板', icon: 'monitor', action: 'monitor', run: () => TerminalManager.toggleMonitor() },
    { label: '复制监控快照', icon: 'copy', action: 'snapshot', run: () => TerminalManager.copyMonitorSnapshot() },
    { divider: true },
    { label: '断开当前会话', icon: 'logout', danger: true, action: 'disconnect', run: () => TerminalManager.closeSession(TerminalManager.currentId) },
  ]);
}

async function resolveVariables(template) {
  const values = { host: TerminalManager.current?.host.host || '', name: TerminalManager.current?.host.name || '', user: TerminalManager.current?.host.username || '', port: TerminalManager.current?.host.port || '', date: new Date().toLocaleDateString('zh-CN') };
  let result = String(template || '');
  const matches = [...result.matchAll(/\{\{\s*([^{}]+?)\s*\}\}/g)];
  const seen = new Set();
  for (const match of matches) {
    const name = match[1].trim();
    if (seen.has(name)) continue;
    seen.add(name);
    if (values[name] != null && values[name] !== '') continue;
    const value = await ui.prompt('命令变量', `请输入变量 ${name} 的值`, '', { required: true, confirmLabel: '插入' });
    if (value === null) return null;
    values[name] = value;
  }
  for (const [name, value] of Object.entries(values)) result = result.replace(new RegExp(`\\{\\{\\s*${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\}\\}`, 'g'), String(value));
  return result;
}

export async function insertCommandIntoCurrent(id) {
  const command = app.state.commands.find((item) => item.id === id);
  if (!command) throw new Error('指令不存在。');
  const session = TerminalManager.current;
  if (!session) throw new Error('请先打开终端，再插入指令。');
  const resolved = await resolveVariables(command.command);
  if (resolved === null) return;
  TerminalManager.current.panes[0]?.term?.paste(resolved);
  ui.toast('指令已插入当前终端，按 Enter 执行。', 'success');
}

export function openCommandPalette() {
  const recent = TerminalManager.current?.recentCommands || [];
  const custom = app.state.commands.map((command) => ({ command: command.command, label: command.name, description: command.description || command.remark || '', category: '指令集', id: command.id }));
  const all = [...recent.map((command) => ({ command, label: '最近使用', description: '当前会话最近执行', category: '最近' })), ...custom, ...commandCatalog];
  const unique = [...new Map(all.map((item) => [item.command.toLowerCase(), item])).values()];
  let visible = unique.slice(0, 90);
  let active = 0;
  ui.modal({
    title: '命令提示', subtitle: '内置命令、自定义指令与最近使用；选择后插入当前终端。', size: 'wide', testId: 'command-palette',
    content: `<div class="command-palette-search">${icon('search', 16)}<input class="palette-search" data-command-search placeholder="搜索命令、分类或关键词…" autocomplete="off" /><span class="kbd">Ctrl K</span></div><div class="palette-list command-palette-list" data-command-palette-list></div>`,
    buttons: [{ label: '关闭', action: 'close', variant: 'ghost' }],
    onAction(action, element, _event, close) {
      if (action !== 'insert-command') return;
      const item = visible[Number(element.dataset.commandIndex)];
      if (!item) return;
      close();
      if (item.id) insertCommandIntoCurrent(item.id);
      else TerminalManager.current?.panes[0]?.term?.paste(item.command);
    },
    onMount(modal) {
      const input = modal.querySelector('[data-command-search]');
      const list = modal.querySelector('[data-command-palette-list]');
      const draw = () => {
        const query = input.value.trim();
        visible = query ? collectCommandSuggestions(query, { recent, custom, limit: 90 }) : unique.slice(0, 90);
        active = 0;
        list.innerHTML = visible.map((item, index) => `<button class="palette-item command-palette-item ${index === active ? 'active' : ''}" data-modal-action="insert-command" data-command-index="${index}"><div class="palette-name">${icon('command', 15)}<span class="grow">${escapeHtml(item.label || item.command)}</span><span class="badge">${escapeHtml(item.category)}</span></div><div class="palette-command">${escapeHtml(item.command)}</div>${item.description && item.description !== item.label ? `<div class="palette-description">${escapeHtml(item.description)}</div>` : ''}</button>`).join('') || '<div class="palette-empty">没有匹配命令</div>';
      };
      const move = (direction) => {
        if (!visible.length) return;
        active = (active + direction + visible.length) % visible.length;
        list.querySelectorAll('[data-command-index]').forEach((button, index) => button.classList.toggle('active', index === active));
        list.querySelector(`[data-command-index="${active}"]`)?.scrollIntoView({ block: 'nearest' });
      };
      input.addEventListener('input', draw);
      input.addEventListener('keydown', (event) => {
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          event.preventDefault();
          move(event.key === 'ArrowDown' ? 1 : -1);
        } else if (event.key === 'Enter') {
          event.preventDefault();
          list.querySelector(`[data-command-index="${active}"]`)?.click();
        }
      });
      draw();
    },
  });
}

export const actions = {
  'new-terminal'() { TerminalManager.openHostPicker(); },
  'connect-host'(element) { return TerminalManager.openHost(element.dataset.id); },
  'activate-terminal'(element) { TerminalManager.activate(element.dataset.id); },
  'close-terminal'(element) { return TerminalManager.closeSession(element.dataset.id); },
  'reconnect-terminal'() { return TerminalManager.reconnect(); },
  'vnc-ctrl-alt-del'() { TerminalManager.current?.vncClient?.sendCtrlAltDel(); },
  async 'vnc-paste'() {
    const client = TerminalManager.current?.vncClient;
    if (!client) return;
    try { client.clipboardPasteFrom(await navigator.clipboard.readText()); }
    catch (error) { ui.toast(`读取剪贴板失败：${errorMessage(error)}`, 'error'); }
  },
  'vnc-scale'() {
    const client = TerminalManager.current?.vncClient;
    if (!client) return;
    client.scaleViewport = !client.scaleViewport;
    ui.toast(client.scaleViewport ? '远程桌面已适应窗口。' : '远程桌面已恢复原始比例。', 'success');
  },
  'terminal-layout-menu': layoutMenu,
  'terminal-tools-menu': toolsMenu,
  'command-palette': openCommandPalette,
  'batch-execute'() { return TerminalManager.openBatch(); },
  'open-tunnel'() { return TerminalManager.openTunnel(); },
  'open-sftp'() { return TerminalManager.openSftp(); },
  'zmodem-send'() { return TerminalManager.sendZmodem(); },
  'terminal-history'() { return TerminalManager.openHistory(); },
  'toggle-recording'() { return TerminalManager.toggleRecording(); },
  'toggle-monitor'() { TerminalManager.toggleMonitor(); },
  'toggle-monitor-pause'() { TerminalManager.toggleMonitorPause(); },
  'copy-monitor-snapshot'() { return TerminalManager.copyMonitorSnapshot(); },
  'monitor-tab'(element) { TerminalManager.setMonitorTab(element.dataset.id); },
  'refresh-monitor'() { TerminalManager.collectMonitor(TerminalManager.current, true); },
  'kill-process'(element) { return TerminalManager.killProcess(element.dataset.id); },
  'terminal-search-close'() { TerminalManager.toggleSearch(false); },
  'terminal-search-down'() { TerminalManager.findNext(document.querySelector('[data-terminal-search-input]')?.value); },
  'terminal-search-up'() { TerminalManager.findNext(document.querySelector('[data-terminal-search-input]')?.value, 'previous'); },
};

export function cleanup() { TerminalManager.stopMonitor(); }
