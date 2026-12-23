import { icon } from '../icons.js';
import {
  app, ui, api, assertOk, commit, renderCurrent, escapeHtml, safeColor,
  protocolLabel, formatDate, actionHtml, field, errorMessage,
} from '../app.js';

const protocols = [
  ['SSH', 'SSH'], ['Telnet', 'Telnet'], ['RDP', 'RDP'], ['VNC', 'VNC'], ['Serial', '串口'],
];
const defaultPorts = { SSH: 22, TELNET: 23, RDP: 3389, VNC: 5900, SERIAL: 9600 };
const protocolKey = (value) => String(value || 'SSH').toUpperCase();
const tagNames = { red: '生产', blue: '开发', green: '测试', amber: '预发布', purple: '故障排查' };

function tagById(id) { return app.state.tags.find((tag) => tag.id === id); }
function tagDisplayName(tag) { return tagNames[String(tag.name || '').toLowerCase()] || tag.name; }
function groupName(id) {
  if (!id || id === 'default') return '默认分组';
  return app.state.groups.find((group) => group.id === id)?.name || '默认分组';
}

export function header() {
  const count = app.state.hosts.length;
  return {
    title: '主机管理', subtitle: `${count} 台主机 · 本地工作区`,
    actions: `${actionHtml('toggle-privacy', app.ui.privacy ? '退出隐私' : '隐私模式', { icon: app.ui.privacy ? 'eye' : 'eyeOff', hideLabelMobile: true })}
      ${actionHtml('json-import', '导入', { icon: 'upload', hideLabelMobile: true })}
      ${actionHtml('storage-info', '数据与同步', { icon: 'cloud', hideLabelMobile: true })}
      ${actionHtml('add-host', '+ 新建主机', { variant: 'primary', icon: 'plus', testId: 'add-host' })}`,
  };
}

export function secondary() {
  const tags = app.state.tags;
  const groups = app.state.groups;
  return `<div class="secondary-head"><span class="secondary-title">分组导航</span><button class="btn btn-ghost btn-icon btn-sm" data-action="add-host" aria-label="新建主机">${icon('plus', 15)}</button></div>
    <div class="side-section">
      <div class="side-label"><span>主机</span><span class="count">${app.state.hosts.length}</span></div>
      <button class="side-item ${app.ui.hostGroup === 'all' ? 'active' : ''}" data-action="host-group" data-id="all">${icon('server')}<span class="side-name">全部主机</span><span class="count">${app.state.hosts.length}</span></button>
      <button class="side-item ${app.ui.hostGroup === 'default' ? 'active' : ''}" data-action="host-group" data-id="default">${icon('folder')}<span class="side-name">默认分组</span><span class="count">${app.state.hosts.filter((host) => !host.groupId || host.groupId === 'default').length}</span></button>
      ${groups.filter((group) => group.id !== 'default').map((group) => `<button class="side-item indent ${app.ui.hostGroup === group.id ? 'active' : ''}" data-action="host-group" data-id="${escapeHtml(group.id)}"><span class="side-tag-dot" style="background:${safeColor(group.color)}"></span><span class="side-name">${escapeHtml(group.name)}</span><span class="count">${app.state.hosts.filter((host) => host.groupId === group.id).length}</span></button>`).join('')}
    </div>
    <div class="side-section">
      <div class="side-label"><span>标签筛选</span>${icon('tag', 12)}</div>
      <button class="side-item ${app.ui.hostTag === 'all' ? 'active' : ''}" data-action="host-tag" data-id="all">${icon('tag')}<span class="side-name">全部标签</span></button>
      ${tags.map((tag) => `<button class="side-item indent ${app.ui.hostTag === tag.id ? 'active' : ''}" data-action="host-tag" data-id="${escapeHtml(tag.id)}"><span class="side-tag-dot" style="background:${safeColor(tag.color)}"></span><span class="side-name">${escapeHtml(tagDisplayName(tag))}</span><span class="count">${app.state.hosts.filter((host) => host.tags?.includes(tag.id)).length}</span></button>`).join('')}
    </div>
    <div class="side-section">
      <button class="side-item" data-action="manage-groups">${icon('folderPlus')}<span class="side-name">管理分组&标签</span></button>
      <button class="side-item" data-action="manage-credentials">${icon('key')}<span class="side-name">凭证管理</span></button>
    </div>
    <div class="sidebar-footer">${icon('lock', 13)} 数据与凭证仅保存在本地，不会上传到云端。</div>`;
}

function filteredHosts() {
  const query = app.ui.hostSearch.trim().toLowerCase();
  return app.state.hosts.filter((host) => {
    if (app.ui.hostProtocol !== 'all' && protocolKey(host.protocol) !== protocolKey(app.ui.hostProtocol)) return false;
    if (app.ui.hostGroup !== 'all') {
      const group = host.groupId || 'default';
      if (app.ui.hostGroup === 'default' ? group !== 'default' : group !== app.ui.hostGroup) return false;
    }
    if (app.ui.hostTag !== 'all' && !host.tags?.includes(app.ui.hostTag)) return false;
    if (query && !`${host.name} ${app.ui.privacy ? '' : host.host} ${app.ui.privacy ? '' : host.username} ${host.remark || ''}`.toLowerCase().includes(query)) return false;
    return true;
  });
}

function tagsHtml(host) {
  return (host.tags || []).map((id) => tagById(id)).filter(Boolean).slice(0, 3).map((tag) => `<span class="tag" style="--tag-color:${safeColor(tag.color)}" title="${escapeHtml(tagDisplayName(tag))}">${escapeHtml(tagDisplayName(tag))}</span>`).join('') || '<span class="muted" style="font-size:10px">无标签</span>';
}

function protocolTile(host) {
  const protocol = String(host.protocol || 'SSH').toLowerCase();
  const iconName = protocol === 'rdp' || protocol === 'vnc' ? 'monitor' : protocol === 'serial' ? 'bolt' : protocol === 'telnet' ? 'globe' : 'terminal';
  return `<span class="protocol-tile ${protocol}">${icon(iconName, 20)}</span>`;
}

function hostCard(host) {
  const selected = app.ui.selectedHosts.has(host.id);
  const privacy = app.ui.privacy;
  const latencyValue = app.ui.latencyMap.has(host.id) ? app.ui.latencyMap.get(host.id) : host.latency;
  const address = privacy ? '••••••••••' : host.host;
  const username = privacy ? '••••••' : (host.username || '未知用户');
  const latency = latencyValue == null ? '-- ms' : `${latencyValue} ms`;
  return `<article class="host-card ${selected ? 'selected' : ''}" data-action="select-host" data-id="${escapeHtml(host.id)}" data-testid="host-card" tabindex="0" aria-label="${escapeHtml(host.name)}">
    <div class="host-card-top">${protocolTile(host)}<div class="host-card-title"><div class="host-name-line"><span class="host-name">${escapeHtml(host.name)}</span></div><span class="badge protocol-${escapeHtml(String(host.protocol || 'SSH').toLowerCase())}">${escapeHtml(protocolLabel(host.protocol))}</span></div><div class="host-card-meta"><span class="host-latency"><span class="dot ${latencyValue != null && latencyValue < 100 ? 'online' : latencyValue != null ? 'busy' : 'offline'}"></span>${escapeHtml(latency)}</span><button class="btn btn-ghost btn-icon btn-sm host-card-menu" data-action="host-menu" data-id="${escapeHtml(host.id)}" aria-label="更多操作">${icon('more', 17)}</button></div></div>
    <div class="host-address">${icon('link', 12)}<span class="truncate">${escapeHtml(username)}@${escapeHtml(address)}${privacy ? '' : `:${escapeHtml(host.port)}`}</span></div>
    <div class="host-remark">${escapeHtml(host.remark || `${groupName(host.groupId)} · 暂无备注`)}</div>
    <div class="host-tags">${tagsHtml(host)}</div>
    <div class="host-card-bottom"><button class="btn quick-connect" data-action="quick-connect" data-id="${escapeHtml(host.id)}" data-testid="quick-connect">${icon('play', 12)}快速连接</button></div>
  </article>`;
}

function hostListRow(host) {
  const selected = app.ui.selectedHosts.has(host.id);
  return `<div class="host-list-row ${selected ? 'selected' : ''}" data-action="select-host" data-id="${escapeHtml(host.id)}" data-testid="host-card">
    <input class="checkbox" type="checkbox" data-action="toggle-host-select" data-id="${escapeHtml(host.id)}" ${selected ? 'checked' : ''} aria-label="选择 ${escapeHtml(host.name)}" />
    <div class="host-list-main">${protocolTile(host)}<div class="truncate"><div class="host-name">${escapeHtml(host.name)}</div><div class="muted" style="font-size:9px">${escapeHtml(groupName(host.groupId))}</div></div></div>
    <span class="badge protocol-${escapeHtml(String(host.protocol || 'SSH').toLowerCase())}">${escapeHtml(protocolLabel(host.protocol))}</span>
    <span class="host-list-address truncate">${escapeHtml(app.ui.privacy ? '••••••' : host.username || '')}@${escapeHtml(app.ui.privacy ? '••••••••' : host.host)}:${escapeHtml(host.port)}</span>
    <div class="host-tags">${tagsHtml(host)}</div>
    <span class="host-latency">${(app.ui.latencyMap.has(host.id) ? app.ui.latencyMap.get(host.id) : host.latency) == null ? '-- ms' : `${escapeHtml(app.ui.latencyMap.has(host.id) ? app.ui.latencyMap.get(host.id) : host.latency)} ms`}</span>
    <div class="row"><button class="btn btn-primary btn-sm" data-action="quick-connect" data-id="${escapeHtml(host.id)}" data-testid="quick-connect">连接</button><button class="btn btn-ghost btn-icon btn-sm" data-action="host-menu" data-id="${escapeHtml(host.id)}" aria-label="更多操作">${icon('more', 15)}</button></div>
  </div>`;
}

export function render() {
  const hosts = filteredHosts();
  const allSelected = hosts.length > 0 && hosts.every((host) => app.ui.selectedHosts.has(host.id));
  return `<div class="page">
    <div class="page-toolbar">
      <div class="toolbar-search">${icon('search', 15)}<input class="input input-sm" data-input="host-search" data-focus-key="host-search" value="${escapeHtml(app.ui.hostSearch)}" placeholder="搜索主机名称、地址或备注…" data-testid="host-search" /></div>
      <select class="select select-sm" style="width:100px" data-change="host-protocol" aria-label="协议筛选"><option value="all">全部协议</option>${protocols.map(([value, label]) => `<option value="${value}" ${app.ui.hostProtocol === value ? 'selected' : ''}>${label}</option>`).join('')}</select>
      <button class="btn btn-sm" data-action="refresh-hosts" ${app.ui.refreshingHosts ? 'disabled' : ''}>${app.ui.refreshingHosts ? '<span class="loading-spinner"></span>' : icon('refresh', 14)}刷新</button>
      <button class="btn btn-sm ${allSelected ? 'active' : ''}" data-action="select-all-hosts">${icon(allSelected ? 'checkSquare' : 'square', 14)}全选</button>
      <div class="segmented" aria-label="显示方式"><button class="${app.ui.hostView === 'card' ? 'active' : ''}" data-action="host-view" data-id="card" aria-label="卡片视图">${icon('grid', 15)}</button><button class="${app.ui.hostView === 'list' ? 'active' : ''}" data-action="host-view" data-id="list" aria-label="列表视图">${icon('list', 15)}</button></div>
      ${app.ui.selectedHosts.size ? `<span class="secondary-text" style="font-size:11px;margin-left:4px">已选 ${app.ui.selectedHosts.size} 项</span><button class="btn btn-danger btn-sm" data-action="delete-selected-hosts">${icon('trash', 13)}删除</button>` : ''}
      <span class="spacer"></span><span class="filter-summary">显示 ${hosts.length} / ${app.state.hosts.length}</span>
    </div>
    <div class="page-body">
      ${app.state.hosts.length ? (hosts.length ? (app.ui.hostView === 'card'
        ? `<div class="host-grid">${hosts.map(hostCard).join('')}</div>`
        : `<div class="host-list"><div class="host-list-head"><span></span><span>名称 / 分组</span><span>协议</span><span>连接地址</span><span>标签</span><span>延迟</span><span>操作</span></div>${hosts.map(hostListRow).join('')}</div>`)
        : `<div class="empty-state"><div class="empty-icon">${icon('search', 25)}</div><h3>没有匹配的主机</h3><p>试试更换关键词、协议或分组筛选条件。</p><button class="btn" data-action="clear-host-filters">清除筛选</button></div>`)
        : `<div class="empty-state"><div class="empty-icon">${icon('server', 25)}</div><h3>还没有主机</h3><p>添加第一台 SSH、Telnet、RDP 或串口设备，开始管理你的基础设施。</p><button class="btn btn-primary" data-action="add-host">${icon('plus', 15)}新建主机</button></div>`}
    </div>
  </div>`;
}

function hostModal(id = '') {
  const existing = app.state.hosts.find((host) => host.id === id);
  const host = existing || {
    name: '', host: '', port: defaultPorts[protocolKey(app.state.settings.defaultProtocol)] || 22,
    protocol: app.state.settings.defaultProtocol || 'SSH', username: 'root', groupId: '',
    tags: [], remark: '', authType: 'password', encoding: 'utf-8', trustHostKey: false,
  };
  const groups = [['', '默认分组'], ...app.state.groups.map((group) => [group.id, group.name])];
  const credentials = [['', '直接输入凭证'], ...app.state.credentials.map((credential) => [credential.id, credential.name])];
  const authSecret = (key) => existing?.[key] || '';
  ui.modal({
    title: existing ? '编辑主机' : '新建主机', subtitle: existing ? '留空的密码、私钥或口令将保留原值。' : '配置连接信息与本地认证方式。',
    size: 'wide', testId: 'host-modal', enterAction: 'save',
    content: `<form id="host-form" class="form-grid">
      ${field('name', '主机名称', host.name, { required: true, testId: 'host-name', placeholder: '例如：生产 Web 服务器' })}
      <div class="field"><label for="host-protocol">连接协议</label><select id="host-protocol" name="protocol" class="select" data-host-protocol>${protocols.map(([value, label]) => `<option value="${value}" ${protocolKey(host.protocol) === protocolKey(value) ? 'selected' : ''}>${label}</option>`).join('')}</select></div>
      ${field('host', protocolKey(host.protocol) === 'SERIAL' ? '串口设备路径' : '主机地址', host.host, { required: true, testId: 'host-address', placeholder: protocolKey(host.protocol) === 'SERIAL' ? 'COM3 或 /dev/ttyUSB0' : 'IP 地址或域名' })}
      ${field('port', '端口 / 波特率', host.port, { type: 'number', min: 1, max: 65535, testId: 'host-port' })}
      ${field('username', '用户名', host.username, { placeholder: 'root', testId: 'host-username' })}
      <div class="field"><label for="host-group">所属分组</label><select id="host-group" name="groupId" class="select">${groups.map(([value, label]) => `<option value="${escapeHtml(value)}" ${(host.groupId || '') === value ? 'selected' : ''}>${escapeHtml(label)}</option>`).join('')}</select></div>
      <div class="field full"><span class="field-label">标签</span><div class="tag-picker">${app.state.tags.map((tag) => `<label class="tag-option"><input type="checkbox" name="tags" value="${escapeHtml(tag.id)}" ${host.tags?.includes(tag.id) ? 'checked' : ''} /><span style="--tag-color:${safeColor(tag.color)}"><span class="side-tag-dot" style="background:${safeColor(tag.color)}"></span>${escapeHtml(tagDisplayName(tag))}</span></label>`).join('') || '<span class="muted">尚未创建标签</span>'}</div></div>
      <div class="form-section"><div class="form-section-title">认证与安全</div><div class="form-grid">
        <div class="field"><label for="host-auth">认证方式</label><select id="host-auth" name="authType" class="select" data-host-auth><option value="password" ${host.authType === 'password' ? 'selected' : ''}>密码</option><option value="key" ${host.authType === 'key' ? 'selected' : ''}>私钥</option><option value="agent" ${host.authType === 'agent' ? 'selected' : ''}>SSH Agent / 无密码</option></select></div>
        <div class="field"><label for="host-credential">关联已保存凭证（可选）</label><select id="host-credential" name="credentialId" class="select">${credentials.map(([value, label]) => `<option value="${escapeHtml(value)}" ${(host.credentialId || '') === value ? 'selected' : ''}>${escapeHtml(label)}</option>`).join('')}</select></div>
        <div class="field" data-secret="password"><label for="host-password">密码</label><input id="host-password" name="password" type="password" class="input" value="${escapeHtml(authSecret('password'))}" placeholder="${existing ? (host.hasPassword ? '已保存，留空保持不变' : '请输入密码') : '请输入密码'}" autocomplete="new-password" data-testid="host-password" /></div>
        <div class="field" data-secret="privateKey"><label for="host-private-key">私钥内容或路径</label><textarea id="host-private-key" name="privateKey" class="textarea" placeholder="${existing ? (host.hasPrivateKey ? '已保存，留空保持不变' : '粘贴 OpenSSH 私钥或填写路径') : '粘贴 OpenSSH 私钥或填写路径'}">${escapeHtml(authSecret('privateKey'))}</textarea></div>
        <div class="field" data-secret="privateKey"><label for="host-passphrase">私钥口令</label><input id="host-passphrase" name="passphrase" type="password" class="input" value="${escapeHtml(authSecret('passphrase'))}" placeholder="${existing ? (host.hasPassphrase ? '已保存，留空保持不变' : '可选') : '可选'}" autocomplete="new-password" /></div>
        <div class="field"><label for="host-jump">跳板机</label><select id="host-jump" name="jumpHostId" class="select"><option value="">不使用跳板机</option>${app.state.hosts.filter((item) => item.id !== id).map((item) => `<option value="${escapeHtml(item.id)}" ${host.jumpHostId === item.id ? 'selected' : ''}>${escapeHtml(item.name)}</option>`).join('')}</select></div>
        <div class="field"><label for="host-encoding">终端编码</label><select id="host-encoding" name="encoding" class="select">${['utf-8', 'gbk', 'gb18030'].map((encoding) => `<option value="${encoding}" ${host.encoding === encoding ? 'selected' : ''}>${encoding}</option>`).join('')}</select></div>
        <label class="check-row" style="align-self:end;padding-bottom:8px"><input type="checkbox" name="trustHostKey" ${host.trustHostKey ? 'checked' : ''} /><span>自动信任首次连接的主机密钥</span></label>
        <div class="field"><label for="host-x11-screen">X11 屏幕号</label><input id="host-x11-screen" name="x11Screen" type="number" class="input" min="0" max="1000" value="${escapeHtml(host.x11Screen ?? 0)}" /></div>
        <label class="check-row" style="align-self:end;padding-bottom:8px"><input type="checkbox" name="x11" ${host.x11 ? 'checked' : ''} /><span>启用 X11 转发（需本地 X server）</span></label>
      </div></div>
      <div class="field full"><label for="host-remark">备注</label><textarea id="host-remark" name="remark" class="textarea" style="min-height:64px" placeholder="用途、环境或维护说明">${escapeHtml(host.remark || '')}</textarea></div>
    </form>`,
    buttons: [{ label: '取消', action: 'cancel', variant: 'ghost' }, { label: existing ? '保存修改' : '创建主机', action: 'save', variant: 'primary', icon: 'save', testId: 'host-save' }],
    async onAction(action, _element, _event, close, modal) {
      if (action !== 'save') return;
      const form = modal.querySelector('#host-form');
      if (!form.reportValidity()) return;
      const data = new FormData(form);
      const protocol = String(data.get('protocol'));
      const payload = {
        id: existing?.id || crypto.randomUUID(), name: String(data.get('name')).trim(), host: String(data.get('host')).trim(),
        port: Number(data.get('port')) || defaultPorts[protocolKey(protocol)], protocol, username: String(data.get('username') || '').trim(),
        groupId: String(data.get('groupId') || ''), tags: data.getAll('tags'), remark: String(data.get('remark') || '').trim(),
        authType: String(data.get('authType') || 'password'), credentialId: String(data.get('credentialId') || '') || undefined,
        jumpHostId: String(data.get('jumpHostId') || '') || undefined, encoding: String(data.get('encoding') || 'utf-8'),
        trustHostKey: data.has('trustHostKey'), x11: data.has('x11'), x11Screen: Number(data.get('x11Screen')) || 0, lastConnected: existing?.lastConnected,
        hasPassword: existing?.hasPassword || false, hasPrivateKey: existing?.hasPrivateKey || false, hasPassphrase: existing?.hasPassphrase || false,
      };
      const secrets = [['password', 'hasPassword'], ['privateKey', 'hasPrivateKey'], ['passphrase', 'hasPassphrase']];
      for (const [key, flag] of secrets) {
        const value = String(data.get(key) || '');
        if (value) { payload[key] = value; payload[flag] = true; }
      }
      const hosts = existing ? app.state.hosts.map((item) => item.id === existing.id ? payload : item) : [...app.state.hosts, payload];
      await commit({ hosts }, existing ? '主机已更新。' : '主机已创建。');
      close(true);
      await renderCurrent();
    },
    onMount(modal) {
      const update = () => {
        const protocol = modal.querySelector('[data-host-protocol]').value;
        modal.querySelector('[name="host"]').placeholder = protocolKey(protocol) === 'SERIAL' ? 'COM3 或 /dev/ttyUSB0' : 'IP 地址或域名';
        const auth = modal.querySelector('[data-host-auth]').value;
        modal.querySelectorAll('[data-secret]').forEach((element) => {
          element.classList.toggle('hidden', auth === 'agent' || (auth === 'password' && element.dataset.secret !== 'password') || (auth === 'key' && element.dataset.secret === 'password'));
        });
      };
      modal.querySelector('[data-host-protocol]').addEventListener('change', (event) => {
        if (!existing) modal.querySelector('[name="port"]').value = defaultPorts[protocolKey(event.target.value)] || 22;
        update();
      });
      modal.querySelector('[data-host-auth]').addEventListener('change', update);
      modal.querySelector('#host-form').addEventListener('submit', (event) => { event.preventDefault(); modal.querySelector('[data-testid="host-save"]').click(); });
      update();
    },
  });
}

async function connectHost(id) {
  const host = app.state.hosts.find((item) => item.id === id);
  if (!host) throw new Error('主机不存在。');
  if (protocolKey(host.protocol) === 'RDP') {
    assertOk(await api('rdpLaunch', host));
    ui.toast(`已请求启动 RDP：${host.name}`, 'success');
    return;
  }
  const { TerminalManager } = await import('../terminal.js');
  await TerminalManager.openHost(id);
}

async function deleteHosts(ids) {
  const names = app.state.hosts.filter((host) => ids.includes(host.id)).map((host) => host.name);
  if (!names.length) return;
  const confirmed = await ui.confirm('删除主机', `确定删除“${names.slice(0, 3).join('、')}”${names.length > 3 ? `等 ${names.length} 台主机` : ''}？此操作不会删除远端服务器。`, { danger: true, confirmLabel: '删除主机' });
  if (!confirmed) return;
  await commit({ hosts: app.state.hosts.filter((host) => !ids.includes(host.id)) }, '主机已从本地列表删除。');
  ids.forEach((id) => app.ui.selectedHosts.delete(id));
  await renderCurrent();
}

function hostMenu(element, host) {
  ui.contextMenu({ currentTarget: element, clientX: element.getBoundingClientRect().right - 170, clientY: element.getBoundingClientRect().bottom }, [
    { label: '连接', icon: 'play', action: 'connect', run: () => connectHost(host.id) },
    { label: '编辑主机', icon: 'edit', action: 'edit', run: () => hostModal(host.id) },
    { label: '复制主机', icon: 'copy', action: 'copy', run: () => {
      const copy = { ...host, id: crypto.randomUUID(), name: `${host.name} 副本`, lastConnected: undefined, latency: undefined };
      delete copy.password; delete copy.privateKey; delete copy.passphrase;
      copy.hasPassword = false; copy.hasPrivateKey = false; copy.hasPassphrase = false;
      commit({ hosts: [...app.state.hosts, copy] }, '已创建不含凭证的主机副本。').then(renderCurrent);
    } },
    { divider: true },
    { label: '删除主机', icon: 'trash', danger: true, action: 'delete', run: () => deleteHosts([host.id]) },
  ]);
}

function manageGroups() {
  ui.modal({
    title: '管理分组&标签', subtitle: '调整本地主机分类。名称与颜色会立即用于主机卡片和筛选。', size: 'wide',
    content: `<div class="form-grid">
      <div><div class="section-heading"><h2>分组</h2><button class="btn btn-sm" data-modal-action="add-group">${icon('plus', 13)}新增分组</button></div><div id="group-rows">${app.state.groups.map((group) => `<div class="group-manager-row" data-row="group" data-id="${escapeHtml(group.id)}"><input type="color" value="${safeColor(group.color)}" data-row-color aria-label="分组颜色" /><input class="input input-sm" value="${escapeHtml(group.name)}" data-row-name aria-label="分组名称" />${group.id === 'default' ? '<span class="muted" style="font-size:10px">默认</span>' : `<button class="btn btn-ghost btn-icon btn-sm" data-modal-action="remove-group" data-id="${escapeHtml(group.id)}" aria-label="删除分组">${icon('trash', 14)}</button>`}</div>`).join('')}</div></div>
      <div><div class="section-heading"><h2>标签</h2><button class="btn btn-sm" data-modal-action="add-tag">${icon('plus', 13)}新增标签</button></div><div id="tag-rows">${app.state.tags.map((tag) => `<div class="group-manager-row" data-row="tag" data-id="${escapeHtml(tag.id)}"><input type="color" value="${safeColor(tag.color)}" data-row-color aria-label="标签颜色" /><input class="input input-sm" value="${escapeHtml(tagDisplayName(tag))}" data-row-name aria-label="标签名称" /><button class="btn btn-ghost btn-icon btn-sm" data-modal-action="remove-tag" data-id="${escapeHtml(tag.id)}" aria-label="删除标签">${icon('trash', 14)}</button></div>`).join('')}</div></div>
    </div>`,
    buttons: [{ label: '取消', action: 'cancel', variant: 'ghost' }, { label: '保存分类', action: 'save', variant: 'primary', icon: 'save' }],
    async onAction(action, element, _event, close, modal) {
      if (action === 'save') {
        const groups = [...modal.querySelectorAll('[data-row="group"]')].map((row) => ({ id: row.dataset.id, name: row.querySelector('[data-row-name]').value.trim() || '未命名分组', color: row.querySelector('[data-row-color]').value }));
        const tags = [...modal.querySelectorAll('[data-row="tag"]')].map((row) => ({ id: row.dataset.id, name: row.querySelector('[data-row-name]').value.trim() || '未命名标签', color: row.querySelector('[data-row-color]').value }));
        await commit({ groups, tags }, '分组与标签已保存。'); close(true); await renderCurrent(); return;
      }
      const type = action === 'add-group' ? 'group' : action === 'add-tag' ? 'tag' : element.dataset.manager?.replace('remove-', '');
      if (action.startsWith('add-')) {
        const id = crypto.randomUUID();
        const row = document.createElement('div');
        row.className = 'group-manager-row'; row.dataset.row = type; row.dataset.id = id;
        row.innerHTML = `<input type="color" value="#6b7280" data-row-color aria-label="颜色" /><input class="input input-sm" placeholder="名称" data-row-name aria-label="名称" />${type === 'group' ? `<button class="btn btn-ghost btn-icon btn-sm" data-modal-action="remove-group" data-id="${id}" aria-label="删除">${icon('trash', 14)}</button>` : `<button class="btn btn-ghost btn-icon btn-sm" data-modal-action="remove-tag" data-id="${id}" aria-label="删除">${icon('trash', 14)}</button>`}`;
        modal.querySelector(`#${type}-rows`).append(row); row.querySelector('[data-row-name]').focus(); return;
      }
      if (action.startsWith('remove-')) {
        const row = element.closest('[data-row]');
        if (!row) return;
        if (type === 'group') {
          await commit({ hosts: app.state.hosts.map((host) => host.groupId === row.dataset.id ? { ...host, groupId: '' } : host) });
          app.ui.hostGroup = 'all';
        } else {
          await commit({ hosts: app.state.hosts.map((host) => ({ ...host, tags: (host.tags || []).filter((id) => id !== row.dataset.id) })) });
          app.ui.hostTag = 'all';
        }
        row.remove();
      }
    },
  });
}

function credentialModal(id = '') {
  const existing = app.state.credentials.find((credential) => credential.id === id);
  const credential = existing || { name: '', username: '', authType: 'password', password: '', privateKey: '', passphrase: '' };
  ui.modal({
    title: existing ? '编辑凭证' : '新建凭证', subtitle: '凭证仅用于本机连接，不会显示在主机卡片中。', size: 'wide',
    content: `<form id="credential-form" class="form-grid">
      ${field('name', '凭证名称', credential.name, { required: true, placeholder: '例如：生产环境管理员' })}
      <div class="field"><label for="credential-type">凭证类型</label><select id="credential-type" name="authType" class="select"><option value="password" ${credential.authType === 'password' ? 'selected' : ''}>密码</option><option value="key" ${credential.authType === 'key' ? 'selected' : ''}>私钥</option></select></div>
      ${field('username', '用户名', credential.username, { placeholder: 'root' })}
      <div></div>
      <div class="field full" data-cred-secret="password"><label for="credential-password">密码</label><input id="credential-password" name="password" type="password" class="input" value="${escapeHtml(credential.password || '')}" placeholder="${existing ? '留空保持不变' : '请输入密码'}" autocomplete="new-password" /></div>
      <div class="field full" data-cred-secret="privateKey"><label for="credential-private-key">私钥内容或路径</label><textarea id="credential-private-key" name="privateKey" class="textarea" placeholder="${existing ? '留空保持不变' : '粘贴私钥或填写路径'}">${escapeHtml(credential.privateKey || '')}</textarea></div>
      <div class="field full" data-cred-secret="privateKey"><label for="credential-passphrase">私钥口令</label><input id="credential-passphrase" name="passphrase" type="password" class="input" placeholder="${existing ? '留空保持不变' : '可选'}" autocomplete="new-password" /></div>
    </form>`,
    buttons: [{ label: '取消', action: 'cancel', variant: 'ghost' }, { label: '保存凭证', action: 'save', variant: 'primary', icon: 'key' }],
    async onAction(action, _element, _event, close, modal) {
      if (action !== 'save') return;
      const form = modal.querySelector('#credential-form');
      if (!form.reportValidity()) return;
      const data = new FormData(form);
      const payload = { id: existing?.id || crypto.randomUUID(), name: String(data.get('name')).trim(), username: String(data.get('username') || '').trim(), authType: String(data.get('authType')), updatedAt: new Date().toISOString() };
      for (const key of ['password', 'privateKey', 'passphrase']) if (String(data.get(key) || '')) payload[key] = String(data.get(key));
      await commit({ credentials: existing ? app.state.credentials.map((item) => item.id === existing.id ? payload : item) : [...app.state.credentials, payload] }, '凭证已保存。');
      close(true); await renderCurrent();
    },
    onMount(modal) {
      modal.querySelector('[name="authType"]').addEventListener('change', (event) => {
        modal.querySelectorAll('[data-cred-secret]').forEach((element) => element.classList.toggle('hidden', element.dataset.credSecret !== event.target.value));
      });
      modal.querySelector('[name="authType"]').dispatchEvent(new Event('change'));
      modal.querySelector('#credential-form').addEventListener('submit', (event) => { event.preventDefault(); modal.querySelector('[data-modal-action="save"]').click(); });
    },
  });
}

function manageCredentials() {
  ui.modal({
    title: '凭证管理', subtitle: `${app.state.credentials.length} 个本地凭证 · 秘密值已脱敏显示`, size: 'wide',
    content: `<div class="col">${app.state.credentials.map((credential) => `<div class="credential-row"><span class="protocol-tile">${icon('key', 18)}</span><div class="credential-info"><div class="credential-name">${escapeHtml(credential.name)}</div><div class="credential-meta">${escapeHtml(credential.username || '未设置用户名')} · ${credential.authType === 'privateKey' ? '私钥' : '密码'} · ${formatDate(credential.updatedAt, true)}</div></div><button class="btn btn-sm" data-modal-action="edit" data-id="${escapeHtml(credential.id)}">编辑</button><button class="btn btn-ghost btn-icon btn-sm" data-modal-action="delete" data-id="${escapeHtml(credential.id)}" aria-label="删除凭证">${icon('trash', 15)}</button></div>`).join('') || `<div class="empty-state" style="min-height:180px"><div class="empty-icon">${icon('key', 23)}</div><h3>尚未保存凭证</h3><p>新建凭证后可复用于多台主机。</p></div>`}<button class="btn btn-primary" data-modal-action="add">${icon('plus', 14)}新建凭证</button></div>`,
    buttons: [{ label: '关闭', action: 'close', variant: 'ghost' }],
    async onAction(action, element, _event, close) {
      if (action === 'add' || action === 'edit') { credentialModal(element.dataset.id); return; }
      if (action === 'delete') {
        const credential = app.state.credentials.find((item) => item.id === element.dataset.id);
        if (!await ui.confirm('删除凭证', `确定删除凭证“${credential?.name || ''}”？引用它的主机需要重新配置认证。`, { danger: true, confirmLabel: '删除' })) return;
        await commit({ credentials: app.state.credentials.filter((item) => item.id !== element.dataset.id), hosts: app.state.hosts.map((host) => host.credentialId === element.dataset.id ? { ...host, credentialId: undefined } : host) }, '凭证已删除。');
        close(); manageCredentials();
      }
    },
  });
}

export const actions = {
  'add-host'() { hostModal(); },
  'toggle-privacy'() { app.ui.privacy = !app.ui.privacy; commit({ settings: { ...app.state.settings, privacy: app.ui.privacy } }).catch((error) => ui.toast(errorMessage(error), 'error')); renderCurrent(); },
  'host-group'(element) { app.ui.hostGroup = element.dataset.id; renderCurrent(); },
  'host-tag'(element) { app.ui.hostTag = element.dataset.id; renderCurrent(); },
  'host-view'(element) { app.ui.hostView = element.dataset.id; commit({ settings: { ...app.state.settings, view: element.dataset.id } }).catch((error) => ui.toast(errorMessage(error), 'error')); renderCurrent(); },
  'host-menu'(element) { const host = app.state.hosts.find((item) => item.id === element.dataset.id); if (host) hostMenu(element, host); },
  'select-host'(element) {
    if (element.dataset.id && app.ui.selectedHosts.has(element.dataset.id)) app.ui.selectedHosts.delete(element.dataset.id);
    else if (element.dataset.id) app.ui.selectedHosts.add(element.dataset.id);
    renderCurrent({ secondary: false, topbar: false, scrollTop: document.getElementById('main-content').scrollTop });
  },
  'toggle-host-select'(element) {
    if (element.checked) app.ui.selectedHosts.add(element.dataset.id); else app.ui.selectedHosts.delete(element.dataset.id);
    renderCurrent({ secondary: false, topbar: false, scrollTop: document.getElementById('main-content').scrollTop });
  },
  'select-all-hosts'() {
    const hosts = filteredHosts();
    const all = hosts.length && hosts.every((host) => app.ui.selectedHosts.has(host.id));
    hosts.forEach((host) => all ? app.ui.selectedHosts.delete(host.id) : app.ui.selectedHosts.add(host.id));
    renderCurrent({ secondary: false, topbar: false, scrollTop: document.getElementById('main-content').scrollTop });
  },
  'clear-host-filters'() { app.ui.hostSearch = ''; app.ui.hostProtocol = 'all'; app.ui.hostGroup = 'all'; app.ui.hostTag = 'all'; renderCurrent(); },
  'quick-connect'(element) { return connectHost(element.dataset.id); },
  'delete-selected-hosts'() { return deleteHosts([...app.ui.selectedHosts]); },
  'manage-groups': manageGroups,
  'manage-credentials': manageCredentials,
  async 'refresh-hosts'() {
    app.ui.refreshingHosts = true; renderCurrent();
    await new Promise((resolve) => setTimeout(resolve, 550));
    app.state.hosts.forEach((host, index) => app.ui.latencyMap.set(host.id, 8 + ((index * 37 + Math.floor(Math.random() * 25)) % 132)));
    app.ui.refreshingHosts = false;
    await renderCurrent();
    ui.toast('已刷新模拟延迟；此版本没有独立 ping 接口。', 'success');
  },
};

export const inputs = {
  'host-search'(element) { app.ui.hostSearch = element.value; return renderCurrent({ secondary: false, topbar: false, scrollTop: document.getElementById('main-content').scrollTop }); },
};

export const changes = {
  'host-protocol'(element) { app.ui.hostProtocol = element.value; renderCurrent({ secondary: false, topbar: false, scrollTop: document.getElementById('main-content').scrollTop }); },
};

export async function cleanup() { app.ui.selectedHosts.clear(); }
