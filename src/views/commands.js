import { icon } from '../icons.js';
import {
  app, ui, api, assertOk, commit, renderCurrent, escapeHtml, protocolLabel, actionHtml,
  errorMessage, formatDate,
} from '../app.js';

function variablesOf(command) {
  return [...new Set([...String(command || '').matchAll(/\{\{\s*([^{}]+?)\s*\}\}/g)].map((match) => match[1].trim()))];
}

function groupName(id) { return id ? app.state.commandGroups.find((group) => group.id === id)?.name || '未分组' : '未分组'; }

export function header() {
  return {
    title: '指令集', subtitle: `${app.state.commands.length} 条指令`,
    actions: actionHtml('add-command', '+ 新增指令', { variant: 'primary', icon: 'plus' }),
  };
}

export function secondary() {
  return `<div class="secondary-head"><span class="secondary-title">指令分组</span><button class="btn btn-ghost btn-icon btn-sm" data-action="add-command-group" aria-label="新增指令分组">${icon('plus', 15)}</button></div>
    <div class="side-section"><button class="side-item ${app.ui.commandGroup === 'all' ? 'active' : ''}" data-action="command-group" data-id="all">${icon('command')}<span class="side-name">全部指令</span><span class="count">${app.state.commands.length}</span></button>
      ${app.state.commandGroups.map((group) => `<button class="side-item indent ${app.ui.commandGroup === group.id ? 'active' : ''}" data-action="command-group" data-id="${escapeHtml(group.id)}">${icon('folder', 15)}<span class="side-name">${escapeHtml(group.name)}</span><span class="count">${app.state.commands.filter((command) => command.groupId === group.id).length}</span></button>`).join('')}
      <button class="side-item ${app.ui.commandGroup === 'none' ? 'active' : ''}" data-action="command-group" data-id="none">${icon('folder', 15)}<span class="side-name">未分组</span><span class="count">${app.state.commands.filter((command) => !command.groupId).length}</span></button>
    </div>
    <div class="side-section"><button class="side-item" data-action="manage-command-groups">${icon('folderPlus')}<span class="side-name">管理分组</span></button></div>
    <div class="sidebar-footer">使用 <span class="mono">{{变量名}}</span> 插入动态内容。测试执行会通过真实 SSH 接口发送命令。</div>`;
}

function filteredCommands() {
  const query = app.ui.commandSearch.trim().toLowerCase();
  return app.state.commands.filter((command) => {
    if (app.ui.commandGroup === 'none' && command.groupId) return false;
    if (!['all', 'none'].includes(app.ui.commandGroup) && command.groupId !== app.ui.commandGroup) return false;
    return !query || `${command.name} ${command.command} ${command.description || ''}`.toLowerCase().includes(query);
  });
}

function commandCard(command) {
  const variables = variablesOf(command.command);
  return `<article class="command-card"><div class="command-card-title">${icon('command', 17)}<h3 class="truncate">${escapeHtml(command.name)}</h3><span class="spacer"></span>${command.confirm ? `<span class="badge text-yellow" title="执行前需要二次确认">${icon('shield', 10)}确认</span>` : ''}<button class="btn btn-ghost btn-icon btn-sm" data-action="command-menu" data-id="${escapeHtml(command.id)}" aria-label="更多操作">${icon('more', 15)}</button></div><div class="command-code">${escapeHtml(command.command)}</div><div class="command-description" title="${escapeHtml(command.description || '')}">${escapeHtml(command.description || groupName(command.groupId))}</div><div class="row" style="margin-top:9px;height:20px">${variables.slice(0, 3).map((name) => `<span class="tag">${escapeHtml(name)}</span>`).join('') || '<span class="muted" style="font-size:10px">无变量</span>'}</div><div class="command-card-footer"><span class="muted" style="font-size:9px;margin-right:auto">${formatDate(command.updatedAt, true)}</span><button class="btn btn-sm" data-action="insert-command" data-id="${escapeHtml(command.id)}">${icon('terminal', 13)}插入终端</button><button class="btn btn-primary btn-sm" data-action="test-command" data-id="${escapeHtml(command.id)}">${icon('play', 12)}测试执行</button></div></article>`;
}

export function render() {
  const commands = filteredCommands();
  return `<div class="page"><div class="page-toolbar"><div class="toolbar-search">${icon('search', 15)}<input class="input input-sm" data-input="command-search" data-focus-key="command-search" value="${escapeHtml(app.ui.commandSearch)}" placeholder="搜索指令名称或内容…" /></div><div class="segmented"><button class="${app.ui.commandView === 'card' ? 'active' : ''}" data-action="command-view" data-id="card" aria-label="卡片视图">${icon('grid', 15)}</button><button class="${app.ui.commandView === 'list' ? 'active' : ''}" data-action="command-view" data-id="list" aria-label="列表视图">${icon('list', 15)}</button></div><span class="spacer"></span><span class="filter-summary">${commands.length} 条指令</span></div><div class="page-body">${commands.length ? (app.ui.commandView === 'card' ? `<div class="command-grid">${commands.map(commandCard).join('')}</div>` : `<div class="command-list"><div class="command-list-row muted" style="min-height:34px;font-size:10px"><span>名称</span><span>命令</span><span>分组</span><span>操作</span></div>${commands.map((command) => `<div class="command-list-row"><div class="row">${icon('command', 15)}<span class="truncate">${escapeHtml(command.name)}</span></div><span class="mono truncate" title="${escapeHtml(command.command)}">${escapeHtml(command.command)}</span><span class="secondary-text truncate">${escapeHtml(groupName(command.groupId))}</span><div class="row"><button class="btn btn-sm" data-action="insert-command" data-id="${escapeHtml(command.id)}">插入</button><button class="btn btn-primary btn-sm" data-action="test-command" data-id="${escapeHtml(command.id)}">执行</button><button class="btn btn-ghost btn-icon btn-sm" data-action="edit-command" data-id="${escapeHtml(command.id)}" aria-label="编辑">${icon('edit', 14)}</button></div></div>`).join('')}</div>`) : `<div class="empty-state"><div class="empty-icon">${icon('command', 25)}</div><h3>${app.state.commands.length ? '没有匹配的指令' : '还没有指令'}</h3><p>保存常用命令，支持变量、二次确认和直接插入当前终端。</p><button class="btn btn-primary" data-action="add-command">${icon('plus', 14)}新增指令</button></div>`}</div></div>`;
}

function commandModal(id = '') {
  const existing = app.state.commands.find((command) => command.id === id);
  const command = existing || { name: '', command: '', description: '', groupId: app.ui.commandGroup === 'all' || app.ui.commandGroup === 'none' ? '' : app.ui.commandGroup, confirm: false };
  ui.modal({
    title: existing ? '编辑指令' : '新增指令', subtitle: '使用 {{变量名}} 声明执行或插入前需要填写的变量。', size: 'wide',
    content: `<form id="command-form" class="form-grid">${field('name', '指令名称', command.name, { required: true, placeholder: '例如：查看磁盘使用' })}<div class="field"><label for="command-group">分组</label><select id="command-group" name="groupId" class="select"><option value="">未分组</option>${app.state.commandGroups.map((group) => `<option value="${escapeHtml(group.id)}" ${command.groupId === group.id ? 'selected' : ''}>${escapeHtml(group.name)}</option>`).join('')}</select></div><div class="field full"><label for="command-content">命令内容</label><textarea id="command-content" name="command" class="textarea mono" style="min-height:130px" required placeholder="df -h&#10;echo {{环境名称}}">${escapeHtml(command.command)}</textarea><span class="field-hint">变量示例：{{主机}}、{{路径}}、{{服务名}}</span></div><div class="field full"><label for="command-description">说明</label><input id="command-description" name="description" class="input" value="${escapeHtml(command.description || '')}" placeholder="用途与注意事项" /></div><label class="check-row full"><input type="checkbox" name="confirm" ${command.confirm ? 'checked' : ''} /><span><strong>执行前二次确认</strong><br>测试执行和批量执行前显示确认提示，适合删除、重启等高风险命令。</span></label></form>`,
    buttons: [{ label: '取消', action: 'cancel', variant: 'ghost' }, { label: '保存指令', action: 'save', variant: 'primary', icon: 'save' }],
    async onAction(action, _element, _event, close, modal) {
      if (action !== 'save') return;
      const form = modal.querySelector('#command-form');
      if (!form.reportValidity()) return;
      const data = new FormData(form);
      const payload = { id: existing?.id || crypto.randomUUID(), name: String(data.get('name')).trim(), command: String(data.get('command')).trim(), description: String(data.get('description') || '').trim(), groupId: String(data.get('groupId') || ''), confirm: data.has('confirm'), createdAt: existing?.createdAt || new Date().toISOString(), updatedAt: new Date().toISOString() };
      await commit({ commands: existing ? app.state.commands.map((item) => item.id === existing.id ? payload : item) : [...app.state.commands, payload] }, '指令已保存。');
      close(true); await renderCurrent();
    },
    onMount(modal) { modal.querySelector('#command-form').addEventListener('submit', (event) => { event.preventDefault(); modal.querySelector('[data-modal-action="save"]').click(); }); },
  });
}

function commandMenu(element, command) {
  ui.contextMenu({ currentTarget: element, clientX: element.getBoundingClientRect().right - 175, clientY: element.getBoundingClientRect().bottom }, [
    { label: '测试执行', icon: 'play', action: 'run', run: () => executeCommand(command.id) },
    { label: '插入当前终端', icon: 'terminal', action: 'insert', run: () => import('./terminalView.js').then((view) => view.insertCommandIntoCurrent(command.id)) },
    { label: '编辑', icon: 'edit', action: 'edit', run: () => commandModal(command.id) },
    { divider: true },
    { label: '删除指令', icon: 'trash', danger: true, action: 'delete', run: async () => { if (await ui.confirm('删除指令', `确定删除“${command.name}”？`, { danger: true, confirmLabel: '删除' })) { await commit({ commands: app.state.commands.filter((item) => item.id !== command.id) }, '指令已删除。'); renderCurrent(); } } },
  ]);
}

async function executeCommand(id) {
  const command = app.state.commands.find((item) => item.id === id);
  if (!command) throw new Error('指令不存在。');
  const hosts = app.state.hosts.filter((host) => host.protocol === 'SSH' || host.protocol === 'SFTP');
  if (!hosts.length) throw new Error('没有可用的 SSH 主机，请先新增主机。');
  const variables = variablesOf(command.command);
  const initialHost = hosts[0];
  const defaults = { host: initialHost.host, name: initialHost.name, user: initialHost.username || '', port: initialHost.port, date: new Date().toLocaleDateString('zh-CN') };
  ui.modal({
    title: `测试执行 · ${command.name}`, subtitle: '命令会通过 sshExecute 在所选主机真实执行。', size: 'wide',
    content: `<div class="form-grid"><div class="field"><label for="execute-host">执行主机</label><select id="execute-host" class="select">${hosts.map((host) => `<option value="${escapeHtml(host.id)}">${escapeHtml(host.name)} · ${escapeHtml(host.host)}</option>`).join('')}</select></div><div class="field"><label for="execute-timeout">超时（毫秒）</label><input id="execute-timeout" class="input" type="number" value="30000" min="1000" max="300000" /></div>${variables.map((name, index) => field(`variable-${index}`, `变量 · ${name}`, defaults[name] || '', { id: `variable-${index}`, placeholder: `请输入${name}` })).join('')}<div class="field full"><label>命令预览</label><div class="output-block" data-command-preview>${escapeHtml(command.command)}</div></div>${command.confirm ? '<label class="check-row full"><input type="checkbox" data-execute-confirm /><span><strong>我确认要在所选主机上执行此命令</strong><br>此指令已标记为需要二次确认。</span></label>' : '<div class="notice warning full">' + icon('warning') + '<div>请核对命令与目标主机。测试执行会产生真实远端影响。</div></div>'}<div class="field full"><div class="section-heading"><h2>执行结果</h2><span class="muted" data-execute-meta>尚未执行</span></div><div data-execute-result><div class="empty-state" style="min-height:110px"><p>填写变量后开始执行。</p></div></div></div></div>`,
    buttons: [{ label: '关闭', action: 'close', variant: 'ghost' }, { label: '执行命令', action: 'run', variant: 'primary', icon: 'play' }],
    async onAction(action, _element, _event, close, modal) {
      if (action === 'close') return;
      if (command.confirm && !modal.querySelector('[data-execute-confirm]').checked) throw new Error('请先勾选二次确认。');
      const hostId = modal.querySelector('#execute-host').value;
      const values = {};
      variables.forEach((name, index) => {
        const input = modal.querySelector(`#variable-${index}`);
        if (!input.value.trim()) throw new Error(`请填写变量“${name}”。`);
        values[name] = input.value;
      });
      let resolved = command.command;
      variables.forEach((name) => { resolved = resolved.replace(new RegExp(`\\{\\{\\s*${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\}\\}`, 'g'), values[name]); });
      const runButton = modal.querySelector('[data-modal-action="run"]');
      runButton.disabled = true; runButton.innerHTML = '<span class="loading-spinner"></span>执行中';
      modal.querySelector('[data-execute-result]').innerHTML = '<div class="empty-state" style="min-height:110px"><span class="loading-spinner"></span><p>正在等待远端结果…</p></div>';
      const started = performance.now();
      try {
        const result = assertOk(await api('sshExecute', hostId, resolved, Math.max(1000, Number(modal.querySelector('#execute-timeout').value) || 30000)));
        const output = result.output || result.stdout || result.data || result.result || JSON.stringify(result.rows || {}, null, 2);
        const duration = result.durationMs || Math.round(performance.now() - started);
        modal.querySelector('[data-execute-meta]').textContent = `耗时 ${duration} ms · 退出码 ${result.code ?? result.exitCode ?? 0}`;
        modal.querySelector('[data-execute-result]').innerHTML = `<div class="output-block">${escapeHtml(typeof output === 'string' ? output : JSON.stringify(output, null, 2)) || '命令执行成功，无输出。'}</div>`;
      } catch (error) {
        modal.querySelector('[data-execute-meta]').textContent = `耗时 ${Math.round(performance.now() - started)} ms`;
        modal.querySelector('[data-execute-result]').innerHTML = `<div class="notice warning">${icon('error')}<div>${escapeHtml(errorMessage(error))}</div></div>`;
      } finally { runButton.disabled = false; runButton.innerHTML = `${icon('play', 14)}再次执行`; }
    },
    onMount(modal) {
      const update = () => {
        const host = hosts.find((item) => item.id === modal.querySelector('#execute-host').value);
        variables.forEach((name, index) => {
          const input = modal.querySelector(`#variable-${index}`);
          if (!input.dataset.touched) input.value = ({ host: host?.host, name: host?.name, user: host?.username, port: host?.port, date: new Date().toLocaleDateString('zh-CN') })[name] || '';
          input.addEventListener('input', () => { input.dataset.touched = '1'; }, { once: true });
        });
        let preview = command.command;
        variables.forEach((name, index) => { preview = preview.replace(new RegExp(`\\{\\{\\s*${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\}\\}`, 'g'), modal.querySelector(`#variable-${index}`).value || `{{${name}}}`); });
        modal.querySelector('[data-command-preview]').textContent = preview;
      };
      modal.querySelector('#execute-host').addEventListener('change', update);
      modal.querySelectorAll('[id^="variable-"]').forEach((input) => input.addEventListener('input', update));
      update();
    },
  });
}

async function addCommandGroup() {
  const name = await ui.prompt('新增指令分组', '分组名称', '');
  if (!name) return;
  await commit({ commandGroups: [...app.state.commandGroups, { id: crypto.randomUUID(), name }] }, '指令分组已创建。');
  renderCurrent();
}

function manageCommandGroups() {
  ui.modal({
    title: '管理指令分组', subtitle: '删除分组后，组内指令会移动到“未分组”。', size: 'narrow',
    content: `<div>${app.state.commandGroups.map((group) => `<div class="group-manager-row"><span class="side-tag-dot" style="background:#6b7280"></span><span class="grow">${escapeHtml(group.name)}</span><span class="muted">${app.state.commands.filter((command) => command.groupId === group.id).length}</span><button class="btn btn-ghost btn-icon btn-sm" data-modal-action="delete" data-id="${escapeHtml(group.id)}" aria-label="删除分组">${icon('trash', 14)}</button></div>`).join('') || '<div class="empty-state" style="min-height:130px"><p>尚未创建分组</p></div>'}<button class="btn btn-primary btn-sm" data-modal-action="add">${icon('plus', 13)}新增分组</button></div>`,
    buttons: [{ label: '关闭', action: 'close', variant: 'ghost' }],
    async onAction(action, element, _event, close) {
      if (action === 'add') { const name = await ui.prompt('新增指令分组', '分组名称', ''); if (name) { await commit({ commandGroups: [...app.state.commandGroups, { id: crypto.randomUUID(), name }] }, '分组已创建。'); close(); manageCommandGroups(); } return; }
      if (action === 'delete') {
        if (!await ui.confirm('删除分组', '组内指令会保留在“未分组”中。', { danger: true, confirmLabel: '删除分组' })) return;
        await commit({ commandGroups: app.state.commandGroups.filter((group) => group.id !== element.dataset.id), commands: app.state.commands.map((command) => command.groupId === element.dataset.id ? { ...command, groupId: '' } : command) }, '分组已删除。');
        close(); manageCommandGroups();
      }
    },
  });
}

export const actions = {
  'add-command'() { commandModal(); },
  'edit-command'(element) { commandModal(element.dataset.id); },
  'command-menu'(element) { const command = app.state.commands.find((item) => item.id === element.dataset.id); if (command) commandMenu(element, command); },
  'command-group'(element) { app.ui.commandGroup = element.dataset.id; renderCurrent(); },
  'command-view'(element) { app.ui.commandView = element.dataset.id; renderCurrent({ secondary: false, topbar: false, scrollTop: document.getElementById('main-content').scrollTop }); },
  'test-command'(element) { return executeCommand(element.dataset.id); },
  'insert-command'(element) { return import('./terminalView.js').then((view) => view.insertCommandIntoCurrent(element.dataset.id)); },
  'add-command-group': addCommandGroup,
  'manage-command-groups': manageCommandGroups,
};

export const inputs = {
  'command-search'(element) { app.ui.commandSearch = element.value; return renderCurrent({ secondary: false, topbar: false, scrollTop: document.getElementById('main-content').scrollTop }); },
};

function field(name, label, value, options = {}) {
  return `<div class="field"><label for="${escapeHtml(options.id || name)}">${escapeHtml(label)}</label><input class="input" id="${escapeHtml(options.id || name)}" value="${escapeHtml(value || '')}" placeholder="${escapeHtml(options.placeholder || '')}" /></div>`;
}
