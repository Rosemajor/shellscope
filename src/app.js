import { icon } from './icons.js';

const routeLoaders = {
  hosts: () => import('./views/hosts.js'),
  terminal: () => import('./views/terminalView.js'),
  commands: () => import('./views/commands.js'),
  sql: () => import('./views/sql.js'),
  notes: () => import('./views/notes.js'),
  ai: () => import('./views/ai.js'),
  settings: () => import('./views/settings.js'),
};

const routeTitles = {
  hosts: ['主机管理', '集中管理本地主机与连接凭证'],
  terminal: ['终端', 'SSH / Telnet / 串口会话'],
  commands: ['指令集', '复用常用命令与运维脚本'],
  sql: ['SQL 管理', '本地数据库连接与查询'],
  notes: ['笔记随记', '记录配置、排查过程与操作结论'],
  ai: ['AI 助手', '由你配置的 OpenAI 兼容接口'],
  settings: ['设置', '本地工作区偏好'],
};

const emptyState = {
  version: 1,
  hosts: [], groups: [], tags: [], credentials: [], commands: [], commandGroups: [],
  notes: [], noteGroups: [], sqlConnections: [], knownHosts: {}, history: [],
  settings: {
    theme: 'dark', fontSize: 13, defaultProtocol: 'SSH', recording: false,
    confirmOnClose: true, monitorInterval: 5000,
    ai: { model: '', baseUrl: '', apiKey: '', temperature: 0.3, enableBuiltinTools: true },
    mcp: { servers: [], server: { enabled: false, port: 47123, allowExec: false, token: '' } },
  },
};

class EventBus {
  constructor() { this.listeners = new Map(); }
  on(name, callback) {
    if (!this.listeners.has(name)) this.listeners.set(name, new Set());
    this.listeners.get(name).add(callback);
    return () => this.listeners.get(name)?.delete(callback);
  }
  emit(name, payload) {
    for (const callback of [...(this.listeners.get(name) || [])]) {
      try { callback(payload); } catch (error) { console.error(`事件处理失败：${name}`, error); }
    }
  }
}

export const bus = new EventBus();
export const app = {
  state: structuredClone(emptyState),
  route: 'hosts',
  currentView: null,
  initialized: false,
  rendering: false,
  ui: {
    railCollapsed: false,
    contextOpen: false,
    hostSearch: '', hostProtocol: 'all', hostGroup: 'all', hostTag: 'all',
    hostView: 'card', selectedHosts: new Set(), privacy: false, refreshingHosts: false, latencyMap: new Map(),
    commandSearch: '', commandGroup: 'all', commandView: 'card',
    noteSearch: '', noteGroup: 'all', selectedNoteId: '', noteMode: 'markdown', noteDirty: false,
    sqlQuery: 'SELECT * FROM sqlite_master LIMIT 20;', sqlResult: null, selectedSqlId: '', sqlStatuses: new Map(), sqlSchema: [], sqlRunning: false,
    chatContext: true, conversations: [], activeConversationId: '', aiBusy: false,
    aiTools: false, aiPendingMessage: null, aiRequestId: '',
    aiController: null, settingsSection: 'general', appVersion: '',
  },
};

export function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (char) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[char]));
}

export function safeColor(value, fallback = '#6b7280') {
  return /^#[0-9a-f]{3,8}$/i.test(String(value || '')) ? String(value) : fallback;
}

export function protocolLabel(protocol) {
  return ({ SSH: 'SSH', SFTP: 'SFTP', RDP: 'RDP', VNC: 'VNC', TELNET: 'Telnet', SERIAL: '串口', SQLITE: 'SQLite' })[String(protocol || '').toUpperCase()] || String(protocol || 'SSH');
}

export function formatBytes(bytes) {
  const number = Number(bytes);
  if (!Number.isFinite(number) || number <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const index = Math.min(Math.floor(Math.log(number) / Math.log(1024)), units.length - 1);
  return `${(number / 1024 ** index).toFixed(index ? 1 : 0)} ${units[index]}`;
}

export function formatDate(value, withTime = false) {
  if (!value) return '尚未更新';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '尚未更新';
  const options = withTime
    ? { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }
    : { month: '2-digit', day: '2-digit' };
  return new Intl.DateTimeFormat('zh-CN', options).format(date);
}

export function getBridge() {
  if (!window.shellscope) throw new Error('当前不在 Electron 工作区中，window.shellscope 不可用。');
  return window.shellscope;
}

export async function api(method, ...args) {
  const bridge = getBridge();
  if (typeof bridge[method] !== 'function') throw new Error(`后端接口 ${method} 暂不可用。`);
  const response = await bridge[method](...args);
  let result = response && typeof response === 'object' && response.ok === true && Object.hasOwn(response, 'data') ? response.data : response;
  if (method === 'selectFile' && result && typeof result === 'object') {
    const files = result.filePaths || result.files || [];
    result = { ...result, files, path: result.path || files[0] || '', filePath: result.filePath || files[0] || '' };
  }
  if (method === 'saveFile' && typeof result === 'string') result = { path: result };
  return result;
}

export function assertOk(result, fallback = '操作失败') {
  if (result === false || result?.ok === false || result?.success === false) {
    throw new Error(result?.error || result?.message || fallback);
  }
  return result ?? {};
}

export function errorMessage(error) {
  return error?.message || String(error || '未知错误');
}

function normalizeState(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const merged = { ...structuredClone(emptyState), ...source };
  for (const key of ['hosts', 'groups', 'tags', 'credentials', 'commands', 'commandGroups', 'notes', 'noteGroups', 'sqlConnections', 'history']) {
    merged[key] = Array.isArray(source[key]) ? source[key] : [];
  }
  merged.knownHosts = source.knownHosts && typeof source.knownHosts === 'object' && !Array.isArray(source.knownHosts) ? source.knownHosts : {};
  merged.settings = { ...structuredClone(emptyState.settings), ...(source.settings || {}) };
  merged.settings.fontSize = Number(source.settings?.fontSize ?? source.settings?.terminalFontSize ?? 13);
  merged.settings.theme = source.settings?.theme || (source.settings?.terminalTheme === 'light' ? 'light' : 'dark');
  merged.settings.defaultProtocol = source.settings?.defaultProtocol || 'SSH';
  merged.settings.monitorInterval = Number(source.settings?.monitorInterval ?? 5000);
  merged.settings.ai = { ...structuredClone(emptyState.settings.ai), ...(source.settings?.ai || {}) };
  const rawMcp = source.settings?.mcp || {};
  merged.settings.mcp = {
    ...structuredClone(emptyState.settings.mcp),
    ...rawMcp,
    servers: Array.isArray(rawMcp.servers) ? rawMcp.servers : [],
    server: { ...structuredClone(emptyState.settings.mcp.server), ...(rawMcp.server || {}) },
  };
  return merged;
}

export async function syncState() {
  if (!window.shellscope) return app.state;
  const result = await api('getState');
  app.state = normalizeState(result?.state || result);
  if (!app.initialized) {
    app.ui.hostView = app.state.settings.view === 'list' ? 'list' : 'card';
    app.ui.privacy = Boolean(app.state.settings.privacy);
  }
  applyTheme(app.state.settings.theme);
  return app.state;
}

export async function commit(patch, successMessage = '') {
  const previous = app.state;
  app.state = normalizeState({ ...previous, ...patch });
  try {
    const result = await api('saveState', patch);
    if (result && typeof result === 'object' && (result.state || result.version || Array.isArray(result.hosts))) {
      app.state = normalizeState(result.state || result);
    }
    if (successMessage) ui.toast(successMessage, 'success');
    return app.state;
  } catch (error) {
    app.state = previous;
    ui.toast(errorMessage(error), 'error');
    throw error;
  }
}

function applyTheme(theme) {
  const resolved = theme === 'system'
    ? (window.matchMedia?.('(prefers-color-scheme: light)').matches ? 'light' : 'dark')
    : (theme === 'light' ? 'light' : 'dark');
  document.documentElement.dataset.theme = resolved;
}

export const ui = {
  toast(message, type = 'info', duration = 3600) {
    const root = document.getElementById('toast-root');
    if (!root) return;
    const item = document.createElement('div');
    item.className = `toast ${type}`;
    item.setAttribute('role', type === 'error' ? 'alert' : 'status');
    const iconName = { success: 'check', error: 'error', warning: 'warning', info: 'info' }[type] || 'info';
    item.innerHTML = `${icon(iconName, 17)}<div class="toast-message">${escapeHtml(message)}</div><button class="toast-close" aria-label="关闭提示">${icon('close', 13)}</button>`;
    const remove = () => { item.style.opacity = '0'; setTimeout(() => item.remove(), 150); };
    item.querySelector('.toast-close').addEventListener('click', remove);
    root.append(item);
    if (duration > 0) setTimeout(remove, duration);
    return item;
  },

  modal(options) {
    const root = document.getElementById('modal-root');
    const previousFocus = document.activeElement;
    const backdrop = document.createElement('div');
    backdrop.className = 'modal-backdrop';
    const size = options.size === 'wide' ? 'modal-wide' : options.size === 'xl' ? 'modal-xl' : options.size === 'narrow' ? 'modal-narrow' : '';
    const buttons = options.buttons || [
      { label: '取消', action: 'cancel', variant: 'ghost' },
      { label: options.confirmLabel || '确定', action: 'confirm', variant: 'primary' },
    ];
    backdrop.innerHTML = `<section class="modal ${size}" role="dialog" aria-modal="true" aria-labelledby="modal-title" ${options.testId ? `data-testid="${escapeHtml(options.testId)}"` : ''}>
      <header class="modal-header"><div class="modal-heading"><h2 id="modal-title" class="modal-title">${escapeHtml(options.title || '')}</h2>${options.subtitle ? `<p class="modal-subtitle">${escapeHtml(options.subtitle)}</p>` : ''}</div><button class="btn btn-ghost btn-icon" data-modal-action="cancel" aria-label="关闭">${icon('close', 17)}</button></header>
      <div class="modal-body">${options.content || ''}</div>
      <footer class="modal-footer">${options.footerNote ? `<span class="footer-note">${escapeHtml(options.footerNote)}</span>` : ''}${buttons.map((button) => `<button class="btn btn-${button.variant || ''}" data-modal-action="${escapeHtml(button.action)}" ${button.disabled ? 'disabled' : ''} ${button.testId ? `data-testid="${escapeHtml(button.testId)}"` : ''}>${button.icon ? icon(button.icon, 15) : ''}${escapeHtml(button.label)}</button>`).join('')}</footer>
    </section>`;
    root.append(backdrop);
    const modal = backdrop.querySelector('.modal');
    let closed = false;
    const close = (value) => {
      if (closed) return;
      closed = true;
      backdrop.remove();
      document.removeEventListener('keydown', onKeyDown, true);
      options.onClose?.(value);
      if (previousFocus?.isConnected) previousFocus.focus?.();
    };
    const onAction = async (action, element, event) => {
      if (action === 'cancel' || action === 'close') { close(null); return; }
      if (options.onAction) {
        try { await options.onAction(action, element, event, close, modal); }
        catch (error) { ui.toast(errorMessage(error), 'error'); }
      } else if (action === 'confirm') close(true);
    };
    backdrop.addEventListener('click', async (event) => {
      if (event.target === backdrop) { close(null); return; }
      const button = event.target.closest('[data-modal-action]');
      if (button && !button.disabled) await onAction(button.dataset.modalAction, button, event);
    });
    const onKeyDown = (event) => {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(null); return; }
      if (event.key === 'Enter' && event.target.tagName === 'INPUT' && options.enterAction) {
        event.preventDefault();
        onAction(options.enterAction, event.target, event);
      }
    };
    document.addEventListener('keydown', onKeyDown, true);
    try { options.onMount?.(modal, close); } catch (error) { ui.toast(errorMessage(error), 'error'); }
    modal.querySelector('input:not([type="hidden"]), textarea, select, button[data-modal-action="confirm"]')?.focus();
    return { modal, close };
  },

  confirm(title, message, options = {}) {
    return new Promise((resolve) => {
      ui.modal({
        title, subtitle: message, size: 'narrow', confirmLabel: options.confirmLabel || '确认',
        buttons: [
          { label: '取消', action: 'cancel', variant: 'ghost' },
          { label: options.confirmLabel || '确认', action: 'confirm', variant: options.danger ? 'danger' : 'primary', icon: options.danger ? 'trash' : '' },
        ],
        onAction(action, _el, _event, close) { if (action === 'confirm') { close(true); resolve(true); } },
        onClose(value) { if (!value) resolve(false); },
      });
    });
  },

  prompt(title, label, defaultValue = '', options = {}) {
    return new Promise((resolve) => {
      ui.modal({
        title, size: 'narrow', enterAction: 'save', confirmLabel: options.confirmLabel || '保存',
        content: `<div class="field"><label for="prompt-input">${escapeHtml(label)}</label><input id="prompt-input" class="input" type="${options.secret ? 'password' : 'text'}" value="${escapeHtml(defaultValue)}" maxlength="100" /></div>`,
        buttons: [{ label: '取消', action: 'cancel', variant: 'ghost' }, { label: options.confirmLabel || '保存', action: 'save', variant: 'primary' }],
        onAction(action, _el, _event, close, modal) {
          if (action !== 'save') return;
          const value = modal.querySelector('#prompt-input').value.trim();
          if (!value && options.required !== false) { ui.toast('请输入内容。', 'warning'); return; }
          close(value); resolve(value);
        },
        onClose(value) { if (value === null) resolve(null); },
      });
    });
  },

  contextMenu(event, items) {
    document.getElementById('command-menu-root').replaceChildren();
    const menu = document.createElement('div');
    menu.className = 'context-menu';
    menu.innerHTML = items.map((item) => item.divider
      ? '<div class="menu-divider"></div>'
      : `<button class="menu-item ${item.danger ? 'danger' : ''}" data-menu-action="${escapeHtml(item.action || '')}" ${item.disabled ? 'disabled' : ''}>${item.icon ? icon(item.icon, 15) : ''}<span>${escapeHtml(item.label)}</span>${item.shortcut ? `<span class="kbd">${escapeHtml(item.shortcut)}</span>` : ''}</button>`).join('');
    document.getElementById('command-menu-root').append(menu);
    const rect = event.currentTarget?.getBoundingClientRect?.();
    const x = event.clientX || rect?.left || 20;
    const y = event.clientY || rect?.bottom || 20;
    menu.style.left = `${Math.min(x, window.innerWidth - menu.offsetWidth - 10)}px`;
    menu.style.top = `${Math.min(y, window.innerHeight - menu.offsetHeight - 10)}px`;
    const close = () => {
      menu.remove();
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('keydown', escape, true);
    };
    const outside = (e) => { if (!menu.contains(e.target)) close(); };
    const escape = (e) => { if (e.key === 'Escape') close(); };
    menu.addEventListener('click', (e) => {
      const button = e.target.closest('[data-menu-action]');
      if (!button || button.disabled) return;
      const item = items.find((entry) => entry.action === button.dataset.menuAction && !entry.divider);
      close();
      item?.run?.();
    });
    setTimeout(() => {
      document.addEventListener('pointerdown', outside, true);
      document.addEventListener('keydown', escape, true);
    }, 0);
  },
};

function actionHtml(action, label, options = {}) {
  return `<button class="btn ${options.variant ? `btn-${options.variant}` : 'btn-ghost'} ${options.active ? 'active' : ''}" data-action="${escapeHtml(action)}" ${options.disabled ? 'disabled' : ''} ${options.testId ? `data-testid="${escapeHtml(options.testId)}"` : ''} title="${escapeHtml(options.title || label)}">${options.icon ? icon(options.icon, options.iconSize || 15) : ''}${options.hideLabelMobile ? `<span class="optional-label">${escapeHtml(label)}</span>` : escapeHtml(label)}</button>`;
}

function renderRail() {
  const nav = [
    ['hosts', 'server', '主机管理'], ['terminal', 'terminal', '终端'], ['commands', 'command', '指令集'],
    ['sql', 'database', 'SQL 管理'], ['notes', 'note', '笔记随记'], ['ai', 'sparkles', 'AI 助手'],
  ];
  const railButton = (action, iconName, label, options = {}) => `<button class="rail-button ${options.active ? 'active' : ''} ${options.className || ''}" data-action="${action}" ${options.route ? `data-route="${options.route}"` : ''} ${options.testId ? `data-testid="${options.testId}"` : ''} aria-label="${escapeHtml(options.ariaLabel || label)}" title="${escapeHtml(options.title || label)}">${icon(iconName, 20)}<span class="rail-label">${escapeHtml(label)}</span>${options.shortcut ? `<span class="rail-kbd">${escapeHtml(options.shortcut)}</span>` : ''}</button>`;
  document.getElementById('icon-rail').innerHTML = `
    <div class="rail-brand"><button class="rail-logo" data-action="navigate" data-route="hosts" aria-label="ShellScope 主机管理"><span class="logo-mark">${icon('logo')}</span><span class="rail-logo-text"><strong>ShellScope</strong><small>本地工作区</small></span></button><button class="rail-collapse" data-action="toggle-rail" aria-label="折叠导航" title="折叠 / 展开导航">${icon('chevronLeft', 15)}</button></div>
    <nav class="rail-nav">
      ${railButton('global-search', 'search', '搜索', { shortcut: 'Ctrl K', title: '搜索 · Ctrl+K' })}
      ${nav.map(([route, iconName, label]) => railButton('navigate', iconName, label, { route, active: app.route === route, testId: `nav-${route}` })).join('')}
    </nav>
    <div class="rail-bottom">
      ${railButton('toggle-context', 'panel', '上下文', { active: app.ui.contextOpen, testId: 'context-toggle', title: '展开 / 收起当前页面上下文' })}
      ${railButton('navigate', 'settings', '设置', { route: 'settings', active: app.route === 'settings', testId: 'nav-settings', title: '设置 · Ctrl+,' })}
      ${railButton('local-user', 'user', '本地用户')}
      ${railButton('about', 'info', '关于', { className: 'about-rail-button' })}
    </div>`;
  const shell = document.querySelector('.app-shell');
  shell.classList.toggle('rail-collapsed', app.ui.railCollapsed);
  shell.classList.toggle('context-open', app.ui.contextOpen);
}

function renderTopbar() {
  const view = app.currentView;
  const heading = view?.header?.(app) || routeTitles[app.route];
  const actions = typeof heading.actions === 'string' ? heading.actions : '';
  document.getElementById('topbar').innerHTML = `<div class="topbar-title"><h1>${escapeHtml(heading.title || routeTitles[app.route][0])}</h1>${heading.subtitle ? `<span class="topbar-subtitle">${escapeHtml(heading.subtitle)}</span>` : ''}</div><div class="topbar-actions">${actions}</div>`;
}

export async function renderCurrent(options = {}) {
  if (!app.initialized || app.rendering) return;
  app.rendering = true;
  const active = document.activeElement;
  const focusKey = active?.dataset?.focusKey;
  const selectionStart = active?.selectionStart;
  try {
    if (options.secondary !== false) {
      document.getElementById('secondary').innerHTML = app.currentView?.secondary?.(app) || '';
    }
    if (options.topbar !== false) { renderRail(); renderTopbar(); }
    if (options.main !== false) {
      const main = document.getElementById('main-content');
      main.innerHTML = app.currentView?.render?.(app) || '<div class="empty-state">页面尚未实现。</div>';
      main.scrollTop = options.scrollTop ?? 0;
      await app.currentView?.afterRender?.(app);
    }
    if (focusKey) {
      const next = document.querySelector(`[data-focus-key="${CSS.escape(focusKey)}"]`);
      if (next) {
        next.focus();
        if (typeof selectionStart === 'number' && next.setSelectionRange) {
          try { next.setSelectionRange(selectionStart, selectionStart); } catch { /* 非文本控件 */ }
        }
      }
    }
  } finally { app.rendering = false; }
}

export async function navigate(route, options = {}) {
  if (!routeLoaders[route]) route = 'hosts';
  app.route = route;
  if (window.location.hash !== `#/${route}`) history.replaceState(null, '', `#/${route}`);
  if (window.shellscope) {
    try { await syncState(); } catch (error) { ui.toast(`读取本地状态失败：${errorMessage(error)}`, 'error'); }
  }
  const module = await routeLoaders[route]();
  await module.cleanup?.();
  app.currentView = module;
  await renderCurrent();
  if (options.focusMain) document.getElementById('main-content').focus();
}

function field(name, label, value, options = {}) {
  return `<div class="field ${options.full ? 'full' : ''}"><label for="${escapeHtml(options.id || name)}">${escapeHtml(label)}</label><input class="input" id="${escapeHtml(options.id || name)}" name="${escapeHtml(name)}" type="${options.type || 'text'}" value="${escapeHtml(value ?? '')}" placeholder="${escapeHtml(options.placeholder || '')}" ${options.required ? 'required' : ''} ${options.testId ? `data-testid="${escapeHtml(options.testId)}"` : ''} ${options.min != null ? `min="${options.min}"` : ''} ${options.max != null ? `max="${options.max}"` : ''} ${options.step || ''} autocomplete="${options.autocomplete || 'off'}" /></div>`;
}

function selectField(name, label, value, entries, options = {}) {
  return `<div class="field ${options.full ? 'full' : ''}"><label for="${escapeHtml(options.id || name)}">${escapeHtml(label)}</label><select class="select" id="${escapeHtml(options.id || name)}" name="${escapeHtml(name)}" ${options.testId ? `data-testid="${escapeHtml(options.testId)}"` : ''}>${entries.map(([entryValue, entryLabel]) => `<option value="${escapeHtml(entryValue)}" ${String(entryValue) === String(value) ? 'selected' : ''}>${escapeHtml(entryLabel)}</option>`).join('')}</select></div>`;
}

export function jsonExport() {
  const data = JSON.stringify(app.state, null, 2);
  const blob = new Blob([data], { type: 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = `shellscope-${new Date().toISOString().slice(0, 10)}.json`;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  ui.toast('本地 JSON 已导出。文件可能包含敏感配置，请妥善保管。', 'success');
}

async function fileJsonExport() {
  try {
    const result = assertOk(await api('exportJson'));
    if (result?.path) ui.toast(`已导出到 ${result.path}`, 'success');
    else jsonExport();
  } catch (error) { ui.toast(errorMessage(error), 'error'); }
}

async function fileJsonImport() {
  try {
    const selected = assertOk(await api('selectFile', [{ name: 'JSON 文件', extensions: ['json'] }]));
    const file = selected.path || selected.filePath || (Array.isArray(selected.files) ? selected.files[0] : null);
    if (!file) return;
    const result = assertOk(await api('importJson', file));
    if (result?.state) app.state = normalizeState(result.state);
    ui.toast(result?.message || '本地 JSON 导入完成。', 'success');
    await renderCurrent();
  } catch (error) { ui.toast(errorMessage(error), 'error'); }
}

function storageBoundaryModal() {
  ui.modal({
    title: '本地数据与同步边界', subtitle: '所有数据都由你掌控，ShellScope 不会上传到任何云端。', size: 'narrow',
    content: `<div class="col">
      <div class="notice warning">${icon('info')}<div><strong>纯本地运行</strong><br>本页面不会上传主机、凭证或笔记；应用没有云账号、遥测或激活服务。</div></div>
      <div class="notice">${icon('lock')}<div>你仍可使用本地 JSON 导入导出，或使用由 Electron 本地加密的同步文件。密码不会发送到网络。</div></div>
      <div class="row wrap"><button class="btn" data-modal-action="boundary" data-boundary="export">${icon('download')}导出本地 JSON</button><button class="btn" data-modal-action="boundary" data-boundary="import">${icon('upload')}导入本地 JSON</button><button class="btn btn-primary" data-modal-action="boundary" data-boundary="encrypted">${icon('lock')}本地加密同步</button></div>
    </div>`,
    buttons: [{ label: '我知道了', action: 'close', variant: 'primary' }],
    onAction(action, element) {
      if (action !== 'boundary') return;
      const target = element.dataset.boundary;
      if (!target) return;
      if (target === 'export') fileJsonExport();
      if (target === 'import') fileJsonImport();
      if (target === 'encrypted') encryptedSyncModal();
    },
  });
}

function encryptedSyncModal() {
  ui.modal({
    title: '本地加密同步', subtitle: '导出的同步文件使用你设置的密码在本地加密。', size: 'narrow',
    content: `<div class="col"><label class="check-row"><input type="checkbox" id="sync-secrets" checked /><span>包含已保存的凭证与私钥（文件会更敏感）</span></label><div class="notice">${icon('shield')}<div>忘记密码将无法恢复文件。同步文件不会自动上传至任何云端。</div></div><div class="row"><button class="btn" data-modal-action="export">${icon('download')}导出加密文件</button><button class="btn" data-modal-action="import">${icon('upload')}导入加密文件</button></div></div>`,
    buttons: [{ label: '关闭', action: 'close', variant: 'ghost' }],
    async onAction(action, element, _event, close, modal) {
      if (action === 'close') return;
      const password = await ui.prompt(action === 'export' ? '设置同步密码' : '输入同步密码', '密码', '', { required: true, confirmLabel: '继续' });
      if (!password) return;
      try {
        if (action === 'export') {
          const includeSecrets = modal.querySelector('#sync-secrets').checked;
          const result = assertOk(await api('exportSync', password, includeSecrets));
          ui.toast(`加密同步文件已保存${result?.path ? `：${result.path}` : ''}。`, 'success');
        } else {
          const selected = assertOk(await api('selectFile', [{ name: '加密同步文件', extensions: ['shellscope', 'sync', 'json'] }]));
          const file = selected.path || selected.filePath || (Array.isArray(selected.files) ? selected.files[0] : null);
          if (!file) return;
          const result = assertOk(await api('importSync', file, password));
          if (result?.state) app.state = normalizeState(result.state);
          ui.toast(result?.message || '加密同步文件导入完成。', 'success');
          close(true); await renderCurrent();
        }
      } catch (error) { ui.toast(errorMessage(error), 'error'); }
    },
  });
}

function aboutModal() {
  ui.modal({
    title: '关于 ShellScope', subtitle: '本地优先的开源 SSH 主机管理与运维桌面工具。', size: 'narrow',
    content: `<div class="col"><div class="notice info">${icon('sparkles')}<div><strong>ShellScope · MIT License</strong><br>主机管理、终端、SFTP、监控、指令、SQL、笔记与可配置 AI 均由本地 Electron 后端提供。</div></div><div class="notice warning">${icon('shield')}<div><strong>数据与隐私</strong><br>没有云账号、遥测或激活服务；所有数据仅保存在本机用户数据目录。</div></div><button class="btn" data-modal-action="boundary" data-about-action="boundary">${icon('cloud')}查看数据与同步边界</button></div>`,
    buttons: [{ label: '关闭', action: 'close', variant: 'primary' }],
    onAction(action, element) { if (action === 'boundary' && element.dataset.aboutAction === 'boundary') storageBoundaryModal(); },
  });
}

function localUserModal() {
  ui.modal({
    title: '本地用户', subtitle: '当前工作区以本地模式运行。', size: 'narrow',
    content: `<div class="row" style="padding:6px 0 14px"><span class="about-logo">${icon('user')}</span><div><div class="about-title">本地工作区</div><div class="about-version">无需登录 · 数据保存在此设备</div></div></div><div class="notice">${icon('lock')}<div>ShellScope 没有云端账号或用户中心。请使用系统登录账户保护此设备，并定期备份本地数据。</div></div>`,
    buttons: [{ label: '关闭', action: 'close', variant: 'primary' }],
  });
}

async function newTerminalPicker() {
  const { TerminalManager } = await import('./terminal.js');
  TerminalManager.openHostPicker();
}

async function globalPalette() {
  const hosts = app.state.hosts.slice(0, 30);
  const commands = app.state.commands.slice(0, 30);
  const items = [
    ...hosts.map((host) => ({ id: `host:${host.id}`, name: host.name, detail: `${protocolLabel(host.protocol)} · ${host.host}`, icon: 'server', run: () => import('./terminal.js').then(({ TerminalManager }) => TerminalManager.openHost(host.id)) })),
    ...commands.map((command) => ({ id: `command:${command.id}`, name: command.name, detail: command.command, icon: 'command', run: () => import('./views/terminalView.js').then((view) => view.insertCommandIntoCurrent(command.id)) })),
    { id: 'page:settings', name: '打开设置', detail: '常规、终端、AI 与同步', icon: 'settings', run: () => navigate('settings') },
  ];
  ui.modal({
    title: '全局搜索', subtitle: '搜索主机、指令或页面', size: 'wide',
    content: `<input id="palette-input" class="palette-search" placeholder="输入名称、地址或命令…" autocomplete="off" /><div class="palette-list">${items.map((item, index) => `<button class="palette-item ${index === 0 ? 'active' : ''}" data-item-id="${escapeHtml(item.id)}"><div class="palette-name">${icon(item.icon, 15)}${escapeHtml(item.name)}</div><div class="palette-command">${escapeHtml(item.detail)}</div></button>`).join('') || '<div class="palette-empty">没有匹配结果</div>'}</div>`,
    buttons: [{ label: '关闭', action: 'close', variant: 'ghost' }],
    onAction(action, element) {
      if (action !== 'close') return;
      const item = items[Number(element.dataset.paletteIndex)];
      if (item) { element.closest('.modal-backdrop').remove(); item.run(); }
    },
    onMount(_modal, close) {
      const input = _modal.querySelector('#palette-input');
      const list = _modal.querySelector('.palette-list');
      const draw = () => {
        const query = input.value.trim().toLowerCase();
        const filtered = items.filter((item) => `${item.name} ${item.detail}`.toLowerCase().includes(query));
        list.innerHTML = filtered.map((item, index) => `<button class="palette-item ${index === 0 ? 'active' : ''}" data-item-id="${escapeHtml(item.id)}"><div class="palette-name">${icon(item.icon, 15)}${escapeHtml(item.name)}</div><div class="palette-command">${escapeHtml(item.detail)}</div></button>`).join('') || '<div class="palette-empty">没有匹配结果</div>';
      };
      input.addEventListener('input', draw);
      input.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') { event.preventDefault(); list.querySelector('.palette-item')?.click(); }
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          event.preventDefault();
          const buttons = [...list.querySelectorAll('.palette-item')];
          if (!buttons.length) return;
          let index = buttons.indexOf(document.activeElement);
          index = event.key === 'ArrowDown' ? (index + 1) % buttons.length : (index - 1 + buttons.length) % buttons.length;
          buttons[index].focus();
        }
      });
      list.addEventListener('click', (event) => {
        const button = event.target.closest('[data-item-id]');
        if (!button) return;
        const item = items.find((entry) => entry.id === button.dataset.itemId);
        close(); item?.run();
      });
    },
  });
}

const commonActions = {
  navigate(element) { navigate(element.dataset.route); },
  'global-search'() { globalPalette(); },
  'toggle-rail'() { app.ui.railCollapsed = !app.ui.railCollapsed; renderRail(); },
  'toggle-context'() { app.ui.contextOpen = !app.ui.contextOpen; renderRail(); },
  async 'toggle-fullscreen'() {
    if (document.fullscreenElement) await document.exitFullscreen();
    else await document.documentElement.requestFullscreen();
  },
  'local-user': localUserModal,
  about: aboutModal,
  'storage-info': storageBoundaryModal,
  'encrypted-sync': encryptedSyncModal,
  'new-terminal': newTerminalPicker,
  'refresh-state': async () => { await syncState(); await renderCurrent(); ui.toast('本地状态已刷新。', 'success'); },
  'json-export': fileJsonExport,
  'json-import': fileJsonImport,
  'close-menu'() { document.getElementById('command-menu-root').replaceChildren(); },
};

async function dispatchAction(action, element, event) {
  if (commonActions[action]) return commonActions[action](element, event);
  const handler = app.currentView?.actions?.[action];
  if (handler) return handler(element, event);
}

async function handleClick(event) {
  const target = event.target.closest('[data-action]');
  if (!target || target.disabled) return;
  const action = target.dataset.action;
  if (!action) return;
  event.preventDefault();
  try { await dispatchAction(action, target, event); }
  catch (error) { console.error('操作失败', action, error); ui.toast(errorMessage(error), 'error'); }
}

async function handleChange(event) {
  const target = event.target.closest('[data-change]');
  if (!target) return;
  const handler = app.currentView?.changes?.[target.dataset.change];
  if (!handler) return;
  try { await handler(target, event); }
  catch (error) { ui.toast(errorMessage(error), 'error'); }
}

async function handleInput(event) {
  const target = event.target.closest('[data-input]');
  if (!target) return;
  const handler = app.currentView?.inputs?.[target.dataset.input];
  if (!handler) return;
  try { await handler(target, event); }
  catch (error) { ui.toast(errorMessage(error), 'error'); }
}

async function handleKeyDown(event) {
  const modifier = event.ctrlKey || event.metaKey;
  if (modifier && event.key.toLowerCase() === 'k') { event.preventDefault(); globalPalette(); return; }
  if (modifier && event.key.toLowerCase() === 't') { event.preventDefault(); newTerminalPicker(); return; }
  if (modifier && event.key === ',') { event.preventDefault(); navigate('settings'); return; }
  if (modifier && event.key.toLowerCase() === 'f' && app.route === 'terminal') {
    event.preventDefault();
    import('./terminal.js').then(({ TerminalManager }) => TerminalManager.toggleSearch(true));
    return;
  }
  if (modifier && app.route === 'terminal' && (event.key === '+' || event.key === '=' || event.key === '-')) {
    event.preventDefault();
    import('./terminal.js').then(({ TerminalManager }) => TerminalManager.setFontSize(Number(app.state.settings.fontSize) + (event.key === '-' ? -1 : 1)));
    return;
  }
  if (event.key === 'Escape') {
    document.getElementById('command-menu-root').replaceChildren();
    document.querySelector('.terminal-search')?.classList.add('hidden');
  }
  if (modifier && event.key === 'Enter' && app.route === 'sql') {
    event.preventDefault(); await app.currentView?.actions?.['sql-execute']?.();
  }
}

function bindBridgeEvents() {
  if (!window.shellscope?.onEvent) return;
  window.shellscope.onEvent((event, payload) => {
    bus.emit(event, payload);
    bus.emit('*', { event, payload });
  });
}

export async function init() {
  bindBridgeEvents();
  document.addEventListener('click', handleClick);
  document.addEventListener('change', handleChange);
  document.addEventListener('input', handleInput);
  document.addEventListener('keydown', handleKeyDown);
  window.addEventListener('hashchange', () => {
    const route = window.location.hash.replace(/^#\//, '') || 'hosts';
    if (route !== app.route) navigate(route);
  });
  window.matchMedia?.('(prefers-color-scheme: light)').addEventListener?.('change', () => {
    if (app.state.settings.theme === 'system') applyTheme('system');
  });
  if (window.shellscope) {
    try { await syncState(); }
    catch (error) { ui.toast(`初始化失败：${errorMessage(error)}`, 'error'); }
  } else {
    app.state = normalizeState(emptyState);
    ui.toast('浏览器预览模式：Electron 接口不可用，仅展示界面。', 'warning', 6000);
  }
  app.initialized = true;
  const route = window.location.hash.replace(/^#\//, '') || 'hosts';
  await navigate(route);
  document.getElementById('boot')?.remove();
}

export { actionHtml, field, selectField, routeTitles };

init().catch((error) => {
  console.error('应用初始化失败', error);
  const boot = document.getElementById('boot');
  if (boot) boot.innerHTML = `<span class="boot-mark">!</span><span>应用初始化失败：${escapeHtml(errorMessage(error))}</span>`;
});
