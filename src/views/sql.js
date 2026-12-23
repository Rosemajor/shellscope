import { icon } from '../icons.js';
import {
  app, ui, api, assertOk, commit, renderCurrent, escapeHtml, formatDate, actionHtml,
  errorMessage, formatBytes,
} from '../app.js';

const typeLabels = { mysql: 'MySQL', postgresql: 'PostgreSQL', postgres: 'PostgreSQL', sqlite: 'SQLite' };
const defaultPorts = { mysql: 3306, postgresql: 5432, postgres: 5432, sqlite: 0 };

function selectedConnection() { return app.state.sqlConnections.find((connection) => connection.id === app.ui.selectedSqlId) || null; }
function statusOf(connection) { return app.ui.sqlStatuses.get(connection.id) || 'disconnected'; }
function typeLabel(type) { return typeLabels[String(type || '').toLowerCase()] || String(type || '数据库'); }

export function header() {
  return { title: 'SQL 管理', subtitle: `${app.state.sqlConnections.length} 个数据库连接`, actions: actionHtml('add-sql', '+ 新建连接', { variant: 'primary', icon: 'plus' }) };
}

export function secondary() {
  return `<div class="secondary-head"><span class="secondary-title">数据库连接</span><button class="btn btn-ghost btn-icon btn-sm" data-action="add-sql" aria-label="新建连接">${icon('plus', 15)}</button></div>
    <div class="side-section">${app.state.sqlConnections.map((connection) => `<button class="side-item ${app.ui.selectedSqlId === connection.id ? 'active' : ''}" data-action="sql-select" data-id="${escapeHtml(connection.id)}"><span class="dot ${statusOf(connection) === 'connected' ? 'online' : statusOf(connection) === 'connecting' ? 'busy' : 'offline'}"></span><span class="side-name">${escapeHtml(connection.name)}</span><span class="count">${escapeHtml(typeLabel(connection.type))}</span></button>`).join('') || '<div class="muted" style="padding:10px;font-size:11px">尚无连接</div>'}</div>
    <div class="side-section"><button class="side-item" data-action="add-sql">${icon('plus')}<span class="side-name">新建连接</span></button></div>
    <div class="sidebar-footer">${icon('database', 13)} 查询通过本地 Electron 后端执行。SQLite 文件不会上传。</div>`;
}

function connectionCard(connection) {
  const status = statusOf(connection);
  const detail = connection.type === 'sqlite' ? connection.filePath || '未选择数据库文件' : `${connection.user || connection.username || '—'}@${connection.host || '—'}:${connection.port || defaultPorts[connection.type]}`;
  return `<article class="sql-connection-card" data-action="sql-select" data-id="${escapeHtml(connection.id)}"><div class="row"><span class="protocol-tile ${connection.type === 'sqlite' ? '' : 'rdp'}">${icon('database', 19)}</span><div class="grow"><div class="row"><strong class="truncate">${escapeHtml(connection.name)}</strong><span class="badge">${escapeHtml(typeLabel(connection.type))}</span></div><div class="mono muted truncate" style="font-size:10px;margin-top:4px">${escapeHtml(detail)}</div></div><span class="dot ${status === 'connected' ? 'online' : status === 'connecting' ? 'busy' : 'offline'}"></span></div><div class="row" style="margin-top:12px"><span class="muted" style="font-size:10px;margin-right:auto">${status === 'connected' ? '已连接' : status === 'connecting' ? '连接中…' : '未连接'}</span><button class="btn btn-sm" data-action="sql-select" data-id="${escapeHtml(connection.id)}">${icon('code', 13)}查询</button>${status === 'connected' ? `<button class="btn btn-sm" data-action="sql-disconnect" data-id="${escapeHtml(connection.id)}">断开</button>` : `<button class="btn btn-primary btn-sm" data-action="sql-connect" data-id="${escapeHtml(connection.id)}">连接</button>`}<button class="btn btn-ghost btn-icon btn-sm" data-action="sql-menu" data-id="${escapeHtml(connection.id)}" aria-label="更多操作">${icon('more', 15)}</button></div></article>`;
}

function schemaHtml(connection) {
  return `<div class="sql-schema"><div class="sql-schema-title">${icon('database', 14)}<span>结构 / 表</span><span class="spacer"></span><button class="btn btn-ghost btn-icon btn-sm" data-action="sql-refresh-schema" aria-label="刷新结构">${icon('refresh', 13)}</button></div><button class="schema-item" data-action="sql-insert-text" data-text="${escapeHtml(connection.database || connection.filePath || connection.name)}">${icon('database', 14)}<span class="truncate">${escapeHtml(connection.database || connection.name)}</span></button>${app.ui.sqlSchema.length ? app.ui.sqlSchema.map((table) => `<button class="schema-item" data-action="sql-table" data-id="${escapeHtml(table.id || table.name)}" data-name="${escapeHtml(table.name)}" title="${escapeHtml(table.name)}">${icon('table', 14)}<span class="truncate">${escapeHtml(table.name)}</span>${table.rowCount != null ? `<span class="count muted" style="margin-left:auto">${escapeHtml(table.rowCount)}</span>` : ''}</button>`).join('') : '<div class="muted" style="padding:14px 7px;font-size:10px;line-height:1.8">连接后加载数据库表。也可以直接输入 SQL 查询。</div>'}</div>`;
}

function resultHtml() {
  const result = app.ui.sqlResult;
  if (!result) return '<div class="empty-state" style="min-height:220px"><div class="empty-icon">' + icon('table', 23) + '</div><h3>等待执行查询</h3><p>在编辑器中输入 SQL，按 Ctrl+Enter 或点击“执行”。</p></div>';
  if (result.error) return `<div class="empty-state"><div class="empty-icon text-red">${icon('error', 23)}</div><h3 class="text-red">查询失败</h3><p class="mono" style="user-select:text">${escapeHtml(result.error)}</p></div>`;
  const rows = result.rows || [];
  const columns = result.columns?.length ? result.columns : (rows[0] ? Object.keys(rows[0]) : []);
  return rows.length ? `<div class="result-table-wrap"><table class="result-table"><thead><tr>${columns.map((column) => `<th>${escapeHtml(typeof column === 'string' ? column : column.name)}</th>`).join('')}</tr></thead><tbody>${rows.map((row) => `<tr>${columns.map((column, columnIndex) => {
    const key = typeof column === 'string' ? column : column.name;
    const value = Array.isArray(row) ? row[columnIndex] : row[key];
    return `<td title="${escapeHtml(value == null ? 'NULL' : typeof value === 'object' ? JSON.stringify(value) : value)}">${escapeHtml(value == null ? 'NULL' : typeof value === 'object' ? JSON.stringify(value) : value)}</td>`;
  }).join('')}</tr>`).join('')}</tbody></table></div>` : `<div class="empty-state" style="min-height:180px"><div class="empty-icon text-green">${icon('check', 23)}</div><h3>执行成功</h3><p>${result.message || '查询完成，没有返回数据行。'}</p></div>`;
}

function queryWorkspace(connection) {
  const status = statusOf(connection);
  const result = app.ui.sqlResult;
  return `<div class="sql-workspace"><div class="sql-editor-wrap"><div class="sql-editor-toolbar"><span class="badge protocol-${connection.type === 'sqlite' ? 'sftp' : 'ssh'}">${escapeHtml(typeLabel(connection.type))}</span><strong class="truncate">${escapeHtml(connection.name)}</strong><span class="spacer"></span><button class="btn btn-sm" data-action="sql-test" data-id="${escapeHtml(connection.id)}" ${status === 'connecting' ? 'disabled' : ''}>${icon('activity', 13)}测试连接</button>${status === 'connected' ? `<button class="btn btn-sm" data-action="sql-disconnect" data-id="${escapeHtml(connection.id)}">${icon('logout', 13)}断开</button>` : `<button class="btn btn-primary btn-sm" data-action="sql-connect" data-id="${escapeHtml(connection.id)}" ${status === 'connecting' ? 'disabled' : ''}>${status === 'connecting' ? '<span class="loading-spinner"></span>连接中' : icon('link', 13) + '连接'}</button>`}<button class="btn btn-primary btn-sm" data-action="sql-execute" ${status !== 'connected' || app.ui.sqlRunning ? 'disabled' : ''}>${app.ui.sqlRunning ? '<span class="loading-spinner"></span>' : icon('play', 13)}执行 SQL</button></div><textarea class="sql-editor" data-input="sql-editor" data-focus-key="sql-editor" spellcheck="false" placeholder="SELECT * FROM table_name LIMIT 100;">${escapeHtml(app.ui.sqlQuery)}</textarea></div><div class="sql-results"><div class="sql-result-meta"><span>${result ? `返回 ${result.rowCount ?? result.rows?.length ?? 0} 行` : '结果'}</span>${result?.durationMs != null ? `<span>耗时 ${escapeHtml(result.durationMs)} ms</span>` : ''}<span class="spacer"></span><span class="kbd">Ctrl</span><span>+</span><span class="kbd">Enter</span><span>执行</span></div>${resultHtml()}</div></div>`;
}

export function render() {
  const connection = selectedConnection();
  if (!connection) {
    return `<div class="page"><div class="page-toolbar"><span class="secondary-text">选择连接打开查询编辑器，或创建一个本地数据库连接。</span><span class="spacer"></span><button class="btn btn-primary btn-sm" data-action="add-sql">${icon('plus', 13)}新建连接</button></div><div class="page-body">${app.state.sqlConnections.length ? `<div class="section-heading"><h2>全部连接</h2><span class="muted">${app.state.sqlConnections.length}</span></div><div class="host-grid" style="grid-template-columns:repeat(auto-fill,minmax(280px,1fr))">${app.state.sqlConnections.map(connectionCard).join('')}</div>` : `<div class="empty-state"><div class="empty-icon">${icon('database', 26)}</div><h3>还没有数据库连接</h3><p>支持 MySQL、PostgreSQL 和 SQLite。连接信息仅保存在本地。</p><button class="btn btn-primary" data-action="add-sql">${icon('plus', 14)}新建连接</button></div>`}</div></div>`;
  }
  return `<div class="page" style="height:100%;overflow:hidden"><div class="page-toolbar"><button class="btn btn-ghost btn-sm" data-action="sql-select" data-id="">${icon('chevronLeft', 13)}全部连接</button><span class="badge">${escapeHtml(typeLabel(connection.type))}</span><strong class="truncate">${escapeHtml(connection.name)}</strong><span class="spacer"></span><span class="secondary-text" style="font-size:10px">${escapeHtml(connection.type === 'sqlite' ? connection.filePath || '未选择文件' : `${connection.host || '—'}:${connection.port || defaultPorts[connection.type]}`)}</span></div><div class="sql-layout">${schemaHtml(connection)}${queryWorkspace(connection)}</div></div>`;
}

function connectionModal(id = '') {
  const existing = app.state.sqlConnections.find((connection) => connection.id === id);
  const connection = existing || { name: '', type: 'sqlite', host: '127.0.0.1', port: 3306, user: 'root', database: '', filePath: '', ssl: false };
  ui.modal({
    title: existing ? '编辑数据库连接' : '新建数据库连接', subtitle: 'MySQL、PostgreSQL 使用网络连接，SQLite 使用本地文件。', size: 'wide',
    content: `<form id="sql-form" class="form-grid">${field('name', '连接名称', connection.name, { required: true, placeholder: '例如：生产业务库' })}<div class="field"><label for="sql-type">数据库类型</label><select id="sql-type" name="type" class="select" data-sql-type><option value="sqlite" ${connection.type === 'sqlite' ? 'selected' : ''}>SQLite</option><option value="mysql" ${connection.type === 'mysql' ? 'selected' : ''}>MySQL</option><option value="postgres" ${['postgresql', 'postgres'].includes(connection.type) ? 'selected' : ''}>PostgreSQL</option></select></div>
      <div class="field full" data-sql-field="file"><label for="sql-file">数据库文件路径</label><div class="row"><input id="sql-file" name="filePath" class="input mono" value="${escapeHtml(connection.filePath || '')}" placeholder="C:\\data\\app.sqlite" /><button type="button" class="btn" data-modal-action="choose-file">${icon('folder', 14)}选择</button></div><span class="field-hint">SQLite 会在文件不存在时创建新数据库。</span></div>
      <div class="field" data-sql-field="network"><label for="sql-host">主机地址</label><input id="sql-host" name="host" class="input" value="${escapeHtml(connection.host || '')}" placeholder="127.0.0.1" /></div>
      <div class="field" data-sql-field="network"><label for="sql-port">端口</label><input id="sql-port" name="port" class="input" type="number" value="${escapeHtml(connection.port || '')}" min="1" max="65535" /></div>
      <div class="field" data-sql-field="network"><label for="sql-user">用户名</label><input id="sql-user" name="user" class="input" value="${escapeHtml(connection.user || connection.username || '')}" autocomplete="off" /></div>
      <div class="field" data-sql-field="network"><label for="sql-password">密码</label><input id="sql-password" name="password" type="password" class="input" value="${escapeHtml(connection.password || '')}" placeholder="${existing ? '留空保持不变' : '请输入密码'}" autocomplete="new-password" /></div>
      <div class="field full" data-sql-field="network"><label for="sql-database">数据库名</label><input id="sql-database" name="database" class="input" value="${escapeHtml(connection.database || '')}" placeholder="app_database" /></div>
      <label class="check-row full" data-sql-field="network"><input type="checkbox" name="ssl" ${connection.ssl ? 'checked' : ''} /><span>启用 TLS / SSL 连接</span></label>
    </form>`,
    buttons: [{ label: '取消', action: 'cancel', variant: 'ghost' }, { label: existing ? '保存修改' : '创建连接', action: 'save', variant: 'primary', icon: 'save' }],
    async onAction(action, element, _event, close, modal) {
      if (action === 'choose-file') {
        const selected = assertOk(await api('selectFile', [{ name: 'SQLite 数据库', extensions: ['sqlite', 'sqlite3', 'db'] }]));
        const file = selected.path || selected.filePath || (Array.isArray(selected.files) ? selected.files[0] : null);
        if (file) modal.querySelector('[name="filePath"]').value = file;
        return;
      }
      if (action !== 'save') return;
      const form = modal.querySelector('#sql-form');
      if (!form.reportValidity()) return;
      const data = new FormData(form);
      const type = String(data.get('type'));
      const payload = { id: existing?.id || crypto.randomUUID(), name: String(data.get('name')).trim(), type, updatedAt: new Date().toISOString() };
      if (type === 'sqlite') payload.filePath = String(data.get('filePath') || '').trim();
      else {
        payload.host = String(data.get('host') || '').trim(); payload.port = Number(data.get('port')) || defaultPorts[type];
        payload.user = String(data.get('user') || '').trim(); payload.database = String(data.get('database') || '').trim();
        payload.ssl = data.has('ssl');
        if (String(data.get('password') || '')) payload.password = String(data.get('password'));
      }
      if (type === 'sqlite' && !payload.filePath) throw new Error('请选择 SQLite 数据库文件路径。');
      if (type !== 'sqlite' && !payload.host) throw new Error('请输入数据库主机地址。');
      await commit({ sqlConnections: existing ? app.state.sqlConnections.map((item) => item.id === existing.id ? payload : item) : [...app.state.sqlConnections, payload] }, existing ? '连接配置已更新。' : '数据库连接已创建。');
      app.ui.selectedSqlId = payload.id; app.ui.sqlResult = null; app.ui.sqlSchema = [];
      close(true); await renderCurrent();
    },
    onMount(modal) {
      const update = () => {
        const type = modal.querySelector('[data-sql-type]').value;
        modal.querySelectorAll('[data-sql-field="network"]').forEach((element) => element.classList.toggle('hidden', type === 'sqlite'));
        modal.querySelectorAll('[data-sql-field="file"]').forEach((element) => element.classList.toggle('hidden', type !== 'sqlite'));
      };
      modal.querySelector('[data-sql-type]').addEventListener('change', (event) => { if (!existing) modal.querySelector('[name="port"]').value = defaultPorts[event.target.value] || ''; update(); });
      modal.querySelector('#sql-form').addEventListener('submit', (event) => { event.preventDefault(); modal.querySelector('[data-modal-action="save"]').click(); });
      update();
    },
  });
}

async function connect(id) {
  const connection = app.state.sqlConnections.find((item) => item.id === id);
  if (!connection) return;
  app.ui.sqlStatuses.set(id, 'connecting'); await renderCurrent();
  try {
    const result = assertOk(await api('sqlConnect', id));
    app.ui.sqlStatuses.set(id, 'connected');
    const tables = result.tables || result.schema || result.entries || [];
    app.ui.sqlSchema = Array.isArray(tables) ? tables.map((table) => typeof table === 'string' ? { name: table } : table) : [];
    if (!app.ui.sqlSchema.length) await loadSchema(connection, false);
    ui.toast(`${connection.name} 已连接。`, 'success');
  } catch (error) { app.ui.sqlStatuses.set(id, 'disconnected'); ui.toast(`连接失败：${errorMessage(error)}`, 'error'); }
  await renderCurrent();
}

async function loadSchema(connection, notify = true) {
  if (!connection || statusOf(connection) !== 'connected') return;
  try {
    let sql;
    if (connection.type === 'sqlite') sql = "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name";
    else if (connection.type === 'mysql') sql = 'SHOW TABLES';
    else sql = "SELECT table_name AS name FROM information_schema.tables WHERE table_schema = current_schema() ORDER BY table_name";
    const result = assertOk(await api('sqlExecute', connection.id, sql));
    app.ui.sqlSchema = (result.rows || []).map((row) => ({ name: Object.values(row)[0] }));
  } catch (error) { if (notify) ui.toast(`结构读取失败：${errorMessage(error)}`, 'error'); }
}

async function testConnection(id) {
  const connection = app.state.sqlConnections.find((item) => item.id === id);
  if (!connection) return;
  try {
    assertOk(await api('sqlConnect', id));
    const result = assertOk(await api('sqlExecute', id, 'SELECT 1 AS ok'));
    app.ui.sqlStatuses.set(id, 'connected');
    ui.toast(`连接测试成功${result.durationMs != null ? `，耗时 ${result.durationMs} ms` : ''}。`, 'success');
    await loadSchema(connection, false); await renderCurrent();
  } catch (error) { app.ui.sqlStatuses.set(id, 'disconnected'); ui.toast(`连接测试失败：${errorMessage(error)}`, 'error'); await renderCurrent(); }
}

async function disconnect(id) {
  try { assertOk(await api('sqlDisconnect', id)); app.ui.sqlStatuses.set(id, 'disconnected'); app.ui.sqlSchema = []; ui.toast('数据库连接已断开。', 'success'); }
  catch (error) { ui.toast(errorMessage(error), 'error'); }
  await renderCurrent();
}

async function execute() {
  const connection = selectedConnection();
  if (!connection || statusOf(connection) !== 'connected') throw new Error('请先连接数据库。');
  const sql = app.ui.sqlQuery.trim();
  if (!sql) throw new Error('请输入要执行的 SQL。');
  app.ui.sqlRunning = true; await renderCurrent();
  const started = performance.now();
  try {
    const result = assertOk(await api('sqlExecute', connection.id, sql));
    app.ui.sqlResult = { rows: result.rows || [], columns: result.columns || [], rowCount: result.rowCount ?? result.affectedRows ?? result.rows?.length ?? 0, durationMs: result.durationMs ?? result.elapsedMs ?? Math.round(performance.now() - started), message: result.message };
    ui.toast(`SQL 执行成功，返回 ${app.ui.sqlResult.rowCount} 行。`, 'success');
  } catch (error) { app.ui.sqlResult = { error: errorMessage(error), rows: [], durationMs: Math.round(performance.now() - started) }; ui.toast(errorMessage(error), 'error'); }
  finally { app.ui.sqlRunning = false; await renderCurrent(); }
}

function sqlMenu(element, connection) {
  ui.contextMenu({ currentTarget: element, clientX: element.getBoundingClientRect().right - 175, clientY: element.getBoundingClientRect().bottom }, [
    { label: '打开查询编辑器', icon: 'code', action: 'open', run: () => { app.ui.selectedSqlId = connection.id; renderCurrent(); } },
    { label: '测试连接', icon: 'activity', action: 'test', run: () => testConnection(connection.id) },
    { label: '编辑连接', icon: 'edit', action: 'edit', run: () => connectionModal(connection.id) },
    { divider: true },
    { label: '删除连接', icon: 'trash', danger: true, action: 'delete', run: async () => { if (!await ui.confirm('删除数据库连接', `确定删除“${connection.name}”？不会删除数据库文件或远端数据。`, { danger: true, confirmLabel: '删除连接' })) return; await commit({ sqlConnections: app.state.sqlConnections.filter((item) => item.id !== connection.id) }, '连接配置已删除。'); app.ui.sqlStatuses.delete(connection.id); if (app.ui.selectedSqlId === connection.id) app.ui.selectedSqlId = ''; renderCurrent(); } },
  ]);
}

export const actions = {
  'add-sql'() { connectionModal(); },
  'sql-select'(element) { app.ui.selectedSqlId = element.dataset.id; app.ui.sqlResult = null; renderCurrent(); },
  'sql-connect'(element) { return connect(element.dataset.id); },
  'sql-test'(element) { return testConnection(element.dataset.id); },
  'sql-disconnect'(element) { return disconnect(element.dataset.id); },
  'sql-execute': execute,
  'sql-refresh-schema'() { return loadSchema(selectedConnection()); },
  'sql-menu'(element) { const connection = app.state.sqlConnections.find((item) => item.id === element.dataset.id); if (connection) sqlMenu(element, connection); },
  'sql-insert-text'(element) { app.ui.sqlQuery += `${app.ui.sqlQuery.trim() ? '\n' : ''}${element.dataset.text}`; renderCurrent(); },
  'sql-table'(element) {
    const name = String(element.dataset.name || '').replace(/"/g, '""');
    app.ui.sqlQuery = `SELECT * FROM "${name}" LIMIT 100;`;
    renderCurrent();
  },
};

export const inputs = {
  'sql-editor'(element) { app.ui.sqlQuery = element.value; },
};

function field(name, label, value, options = {}) {
  return `<div class="field"><label for="${escapeHtml(name)}">${escapeHtml(label)}</label><input class="input" id="${escapeHtml(name)}" name="${escapeHtml(name)}" value="${escapeHtml(value ?? '')}" placeholder="${escapeHtml(options.placeholder || '')}" ${options.required ? 'required' : ''} /></div>`;
}
