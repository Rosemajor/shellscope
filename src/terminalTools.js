import { icon } from './icons.js';
import {
  app, ui, bus, api, assertOk, errorMessage, escapeHtml, formatBytes, formatDate, protocolLabel,
} from './app.js';
import { TerminalManager } from './terminal.js';

const remoteJoin = (base, name) => `${String(base || '/').replace(/\/+$/, '')}/${String(name).replace(/^\/+/, '')}`;
const remoteDir = (path) => {
  const normalized = `/${String(path || '/').replace(/^\/+/, '')}`;
  if (normalized === '/') return '/';
  return normalized.replace(/\/+$/, '').slice(0, normalized.replace(/\/+$/, '').lastIndexOf('/')) || '/';
};
const basename = (path) => String(path || '/').split(/[\\/]/).filter(Boolean).pop() || '/';

function fileEntry(entry) {
  const attrs = entry.attrs || {};
  const longname = String(entry.longname || '');
  return {
    name: entry.filename || entry.name || '',
    path: entry.path || remoteJoin('', entry.filename || entry.name || ''),
    isDir: entry.isDirectory ?? entry.isDir ?? attrs.isDirectory ?? attrs.isDir ?? longname.startsWith('d'),
    size: Number(entry.size ?? attrs.size ?? 0),
    mode: typeof (entry.mode || attrs.permissions || attrs.mode) === 'number' ? ((entry.mode || attrs.permissions || attrs.mode) & 0o777).toString(8).padStart(3, '0') : (entry.mode || attrs.permissions || attrs.mode || '--'),
    modifiedAt: entry.modifiedAt || entry.modifyTime || entry.mtime || attrs.mtime,
    owner: entry.owner ?? entry.uid ?? attrs.uid,
  };
}

export function openSftp(session) {
  let currentPath = session.currentPath || '/';
  let entries = [];
  let loading = false;
  let search = '';
  let followTerminal = true;
  let selectedPath = '';
  let history = [currentPath];
  let historyIndex = 0;
  let loadSequence = 0;
  let panelElement = null;
  const transfers = new Map();
  const drawTransfers = () => {
    const status = panelElement?.querySelector('[data-sftp-transfer]') || document.querySelector('[data-sftp-transfer]');
    if (!status) return;
    status.innerHTML = transfers.size ? [...transfers.entries()].map(([id, transfer]) => `<div class="sftp-transfer-row"><span class="sftp-transfer-direction ${transfer.direction}">${icon(transfer.direction === 'upload' ? 'upload' : 'download', 12)}</span><span class="grow truncate">${escapeHtml(transfer.name || id)}</span><span class="sftp-transfer-size">${formatBytes(Number(transfer.loaded) || 0)} / ${formatBytes(Number(transfer.total) || 0)}</span><span class="sftp-transfer-percent">${escapeHtml(transfer.percent ?? 0)}%</span>${['uploading', 'downloading', 'started', 'pending'].includes(transfer.status) ? `<button class="btn btn-ghost btn-icon btn-sm" data-modal-action="sftp-cancel" data-id="${escapeHtml(id)}" aria-label="取消传输">${icon('close', 12)}</button>` : ''}</div>`).join('') : '<span class="muted">暂无传输任务</span>';
  };
  const unsubscribeProgress = bus.on('sftp:progress:local', (payload) => {
    const previous = transfers.get(payload.transferId) || {};
    transfers.set(payload.transferId, { ...previous, ...payload, name: previous.name || payload.name || payload.transferId });
    drawTransfers();
  });
  const unsubscribePath = bus.on('terminal:path', (payload) => {
    if (!followTerminal || payload.sessionId !== session.id || payload.path === currentPath) return;
    load(payload.path, panelElement);
  });

  const setStatus = (message) => {
    const status = panelElement?.querySelector('[data-sftp-status]') || document.querySelector('[data-sftp-status]');
    if (status) status.textContent = message;
  };
  const updatePath = (modal) => {
    const input = modal.querySelector('[data-sftp-path]');
    if (input) input.value = currentPath;
    const segments = currentPath.split('/').filter(Boolean);
    let path = '/';
    const crumbs = [{ name: '根目录', path: '/' }];
    for (const segment of segments) {
      path = `${path === '/' ? '' : path}/${segment}`;
      crumbs.push({ name: segment, path });
    }
    modal.querySelector('[data-sftp-breadcrumb]').innerHTML = crumbs.map((crumb, index) => `${index ? '<span class="sftp-crumb-separator">/</span>' : ''}<button class="sftp-crumb ${index === crumbs.length - 1 ? 'active' : ''}" data-modal-action="sftp-go" data-path="${escapeHtml(crumb.path)}">${escapeHtml(crumb.name)}</button>`).join('');
  };
  const drawToolbarState = (modal) => {
    const back = modal.querySelector('[data-modal-action="sftp-back"]');
    const forward = modal.querySelector('[data-modal-action="sftp-forward"]');
    const up = modal.querySelector('[data-modal-action="sftp-up"]');
    const download = modal.querySelector('[data-modal-action="sftp-download-selected"]');
    const follow = modal.querySelector('[data-sftp-follow]');
    if (back) back.disabled = historyIndex <= 0;
    if (forward) forward.disabled = historyIndex >= history.length - 1;
    if (up) up.disabled = currentPath === '/';
    if (download) download.disabled = !selectedPath;
    if (follow) {
      follow.classList.toggle('active', followTerminal);
      follow.setAttribute('aria-pressed', String(followTerminal));
      follow.innerHTML = `${icon('link', 13)}${followTerminal ? '跟随终端' : '已暂停跟随'}`;
    }
  };
  const drawStats = (modal) => {
    const files = entries.filter((entry) => !entry.isDir);
    const directories = entries.length - files.length;
    const total = files.reduce((sum, entry) => sum + entry.size, 0);
    modal.querySelector('[data-sftp-stats]').innerHTML = `<span>PATH <strong>${escapeHtml(currentPath)}</strong></span><span>DIR <strong>${directories}</strong></span><span>FILE <strong>${files.length}</strong></span><span>TOTAL <strong>${formatBytes(total)}</strong></span>`;
  };
  const drawFiles = (modal) => {
    const body = modal.querySelector('[data-sftp-files]');
    if (loading) {
      body.innerHTML = '<div class="sftp-loading"><span class="loading-spinner"></span><strong>正在读取远端目录</strong><span class="muted mono">' + escapeHtml(currentPath) + '</span></div>';
      return;
    }
    const query = search.trim().toLowerCase();
    const sorted = entries
      .filter((entry) => !query || entry.name.toLowerCase().includes(query))
      .sort((a, b) => Number(b.isDir) - Number(a.isDir) || a.name.localeCompare(b.name, 'zh-CN'));
    body.innerHTML = sorted.length ? `<table class="sftp-table"><thead><tr><th>名称</th><th>大小</th><th>修改时间</th><th>权限</th><th></th></tr></thead><tbody>${sorted.map((entry) => `<tr class="${selectedPath === entry.path ? 'selected' : ''}" data-sftp-row data-path="${escapeHtml(entry.path)}">
      <td><button class="sftp-name" data-modal-action="sftp-open" data-path="${escapeHtml(entry.path)}" data-dir="${entry.isDir ? '1' : '0'}">${icon(entry.isDir ? 'folder' : 'file', 16)}<span class="truncate">${escapeHtml(entry.name)}</span>${entry.isDir ? '<span class="muted">进入</span>' : ''}</button></td>
      <td class="sftp-size">${entry.isDir ? '—' : formatBytes(entry.size)}</td>
      <td class="sftp-modified">${formatDate(typeof entry.modifiedAt === 'number' ? entry.modifiedAt * 1000 : entry.modifiedAt, true)}</td>
      <td class="sftp-mode">${escapeHtml(entry.mode)}</td>
      <td><div class="sftp-actions">${!entry.isDir ? `<button class="btn btn-ghost btn-icon btn-sm" data-modal-action="sftp-download" data-path="${escapeHtml(entry.path)}" aria-label="下载">${icon('download', 13)}</button>` : ''}<button class="btn btn-ghost btn-icon btn-sm" data-modal-action="sftp-rename" data-path="${escapeHtml(entry.path)}" aria-label="重命名">${icon('edit', 13)}</button><button class="btn btn-ghost btn-icon btn-sm" data-modal-action="sftp-chmod" data-path="${escapeHtml(entry.path)}" aria-label="修改权限">${icon('lock', 13)}</button><button class="btn btn-ghost btn-icon btn-sm danger-hover" data-modal-action="sftp-remove" data-path="${escapeHtml(entry.path)}" data-dir="${entry.isDir ? '1' : '0'}" aria-label="删除">${icon('trash', 13)}</button></div></td>
    </tr>`).join('')}</tbody></table>` : `<div class="sftp-empty"><div class="empty-icon">${icon(query ? 'search' : 'folder', 24)}</div><h3>${query ? '没有匹配的文件' : '目录为空'}</h3><p>${query ? '尝试其他关键词。' : '可以上传本地文件或在远端创建目录。'}</p></div>`;
    drawStats(modal);
    drawToolbarState(modal);
  };
  const load = async (pathValue = currentPath, targetModal = panelElement, options = {}) => {
    if (!targetModal?.isConnected) return;
    const sequence = ++loadSequence;
    const normalized = pathValue === '~' ? session.currentPath || '/' : `/${String(pathValue || '/').replace(/^\/+/, '')}`.replace(/\/+$/, '') || '/';
    loading = true;
    currentPath = normalized;
    selectedPath = '';
    if (options.history !== false && currentPath !== history[historyIndex]) {
      history = history.slice(0, historyIndex + 1);
      history.push(currentPath);
      historyIndex = history.length - 1;
    }
    updatePath(targetModal);
    drawFiles(targetModal);
    drawToolbarState(targetModal);
    setStatus('正在读取…');
    try {
      const result = assertOk(await api('sftpList', session.id, currentPath), '目录读取失败');
      if (sequence !== loadSequence) return;
      const listing = Array.isArray(result) ? result : result.entries || result.files || [];
      entries = listing.map(fileEntry).filter((entry) => entry.name && entry.name !== '.' && entry.name !== '..');
      if (currentPath === session.currentPath) {
        session.statsSequence += 1;
        const files = entries.filter((entry) => !entry.isDir);
        session.directoryStats = { dirs: entries.length - files.length, files: files.length, total: files.reduce((sum, entry) => sum + entry.size, 0) };
        session.statsPath = currentPath;
        TerminalManager.updateStatusDom();
      }
      setStatus(`${entries.length} 个项目 · ${session.host.name}`);
    } catch (error) {
      if (sequence !== loadSequence) return;
      entries = [];
      setStatus(errorMessage(error));
      ui.toast(errorMessage(error), 'error');
    } finally {
      if (sequence === loadSequence) {
        loading = false;
        if (targetModal.isConnected) drawFiles(targetModal);
      }
    }
  };
  const downloadFile = async (remotePathValue, targetModal) => {
    const selected = assertOk(await api('saveFile', basename(remotePathValue)));
    const localPath = selected.path || selected.filePath;
    if (!localPath) return;
    const name = basename(remotePathValue);
    const result = assertOk(await api('sftpDownload', session.id, remotePathValue, localPath));
    if (result.transferId) transfers.set(result.transferId, { direction: 'download', name, loaded: result.bytes || 0, total: result.bytes || 0, percent: 100, status: 'completed' });
    drawTransfers();
    ui.toast('文件下载完成。', 'success');
  };

  const dialog = ui.modal({
    title: `文件管理 · ${session.host.name}`, subtitle: '实时跟随终端目录，浏览、上传、下载和管理远端文件。', size: 'xl', testId: 'sftp-panel',
    content: `<div class="sftp-layout">
      <div class="sftp-panel-head"><div class="sftp-panel-title">${icon('folder', 18)}<div><strong>远端文件</strong><span class="muted">${escapeHtml(session.host.username || '')}@${escapeHtml(session.host.host)}</span></div></div><button class="btn btn-sm active" data-sftp-follow aria-pressed="true">${icon('link', 13)}跟随终端</button></div>
      <div class="sftp-pathbar"><div class="sftp-history-buttons"><button class="btn btn-icon" data-modal-action="sftp-back" aria-label="后退" disabled>${icon('chevronLeft', 15)}</button><button class="btn btn-icon" data-modal-action="sftp-forward" aria-label="前进" disabled>${icon('chevronRight', 15)}</button><button class="btn btn-icon" data-modal-action="sftp-up" aria-label="上一级">${icon('arrowUp', 15)}</button></div><nav class="sftp-breadcrumb" data-sftp-breadcrumb aria-label="远端路径"></nav><button class="btn btn-icon" data-modal-action="sftp-refresh" data-testid="sftp-refresh" aria-label="刷新">${icon('refresh', 15)}</button></div>
      <div class="sftp-actionbar"><div class="sftp-search">${icon('search', 14)}<input class="input" data-sftp-search placeholder="搜索当前目录…" autocomplete="off" /></div><span class="spacer"></span><button class="btn btn-sm" data-modal-action="sftp-mkdir">${icon('folderPlus', 14)}新建目录</button><button class="btn btn-sm" data-modal-action="sftp-download-selected" disabled>${icon('download', 14)}下载选中</button><button class="btn btn-primary btn-sm" data-modal-action="sftp-upload" data-testid="sftp-upload">${icon('upload', 14)}上传文件</button></div>
      <div class="sftp-transfer" data-sftp-transfer><span class="muted">暂无传输任务</span></div>
      <div class="sftp-files" data-sftp-files></div>
      <div class="sftp-footer"><span data-sftp-status>就绪</span><div class="sftp-stats" data-sftp-stats></div></div>
    </div>`,
    buttons: [{ label: '关闭', action: 'close', variant: 'ghost' }],
    async onAction(action, element, _event, close, targetModal) {
      if (action === 'close') return;
      try {
        if (action === 'sftp-refresh') { await load(currentPath, targetModal, { history: false }); return; }
        if (action === 'sftp-go') { await load(element.dataset.path || targetModal.querySelector('[data-sftp-path]').value || currentPath, targetModal); return; }
        if (action === 'sftp-back' || action === 'sftp-forward') {
          const next = historyIndex + (action === 'sftp-back' ? -1 : 1);
          if (next < 0 || next >= history.length) return;
          historyIndex = next;
          await load(history[historyIndex], targetModal, { history: false });
          return;
        }
        if (action === 'sftp-up') { await load(remoteDir(currentPath), targetModal); return; }
        if (action === 'sftp-open') {
          if (element.dataset.dir === '1') await load(element.dataset.path, targetModal);
          else {
            selectedPath = selectedPath === element.dataset.path ? '' : element.dataset.path;
            targetModal.querySelectorAll('[data-sftp-row]').forEach((row) => row.classList.toggle('selected', row.dataset.path === selectedPath));
            drawToolbarState(targetModal);
          }
          return;
        }
        if (action === 'sftp-download-selected') { if (selectedPath) await downloadFile(selectedPath, targetModal); return; }
        if (action === 'sftp-download') { await downloadFile(element.dataset.path, targetModal); return; }
        if (action === 'sftp-mkdir') {
          const name = await ui.prompt('新建远端目录', '目录名称', '新建文件夹');
          if (!name) return;
          assertOk(await api('sftpMkdir', session.id, remoteJoin(currentPath, name))); await load(currentPath, targetModal, { history: false }); ui.toast('目录已创建。', 'success'); return;
        }
        if (action === 'sftp-upload') {
          const selected = assertOk(await api('selectFile', [{ name: '所有文件', extensions: [] }]));
          const localPath = selected.path || selected.filePath || (Array.isArray(selected.files) ? selected.files[0] : null);
          if (!localPath) return;
          const remotePathValue = remoteJoin(currentPath, basename(localPath));
          const name = basename(localPath);
          const result = assertOk(await api('sftpUpload', session.id, localPath, remotePathValue));
          if (result.transferId) transfers.set(result.transferId, { direction: 'upload', name, loaded: result.bytes || 0, total: result.bytes || 0, percent: 100, status: 'completed' });
          drawTransfers();
          ui.toast('文件上传完成。', 'success');
          await load(currentPath, targetModal, { history: false });
          return;
        }
        if (action === 'sftp-rename') {
          const name = await ui.prompt('重命名', '新名称', basename(element.dataset.path));
          if (!name) return;
          assertOk(await api('sftpRename', session.id, element.dataset.path, remoteJoin(remoteDir(element.dataset.path), name))); await load(currentPath, targetModal, { history: false }); ui.toast('重命名完成。', 'success'); return;
        }
        if (action === 'sftp-chmod') {
          const mode = await ui.prompt('修改权限', '八进制权限（例如 755）', '644');
          if (!mode || !/^[0-7]{3,4}$/.test(mode)) { if (mode) ui.toast('请输入 3 或 4 位八进制权限。', 'warning'); return; }
          assertOk(await api('sftpChmod', session.id, element.dataset.path, mode)); ui.toast('权限已更新。', 'success'); return;
        }
        if (action === 'sftp-remove') {
          if (!await ui.confirm('删除远端项目', `确定删除“${element.dataset.path}”？远端文件将无法通过回收站恢复。`, { danger: true, confirmLabel: '删除' })) return;
          assertOk(await api('sftpRemove', session.id, element.dataset.path, element.dataset.dir === '1')); await load(currentPath, targetModal, { history: false }); ui.toast('已删除。', 'success'); return;
        }
        if (action === 'sftp-cancel') {
          const transferId = element.dataset.id;
          if (transferId) { assertOk(await api('sftpCancel', transferId)); transfers.delete(transferId); drawTransfers(); ui.toast('已请求取消传输。', 'success'); }
        }
      } catch (error) { ui.toast(errorMessage(error), 'error'); }
    },
    onMount(targetModal) {
      panelElement = targetModal;
      drawTransfers();
      targetModal.querySelector('[data-sftp-search]').addEventListener('input', (event) => { search = event.target.value; drawFiles(targetModal); });
      targetModal.querySelector('[data-sftp-files]').addEventListener('dblclick', (event) => {
        const name = event.target.closest('.sftp-name');
        if (name?.dataset.dir === '0') downloadFile(name.dataset.path, targetModal).catch((error) => ui.toast(errorMessage(error), 'error'));
      });
      targetModal.querySelector('[data-sftp-follow]').addEventListener('click', async (event) => {
        const button = event.currentTarget;
        button.disabled = true;
        try {
          followTerminal = !followTerminal;
          drawToolbarState(targetModal);
          if (followTerminal) {
            const path = await TerminalManager.refreshCurrentPath(session);
            await load(path, targetModal);
          }
        } finally {
          button.disabled = false;
          button.blur();
        }
      });
      updatePath(targetModal);
      drawToolbarState(targetModal);
      load(currentPath, targetModal, { history: false });
    },
    onClose() { panelElement = null; unsubscribeProgress(); unsubscribePath(); },
  });
  return dialog;
}

export function openTunnel(session) {
  const drawForwards = (modal) => {
    const list = modal.querySelector('[data-forward-list]');
    list.innerHTML = session.forwards.length ? session.forwards.map((forward) => `<div class="tunnel-item">${icon('tunnel', 15)}<div class="grow"><div>${escapeHtml(forward.label || forward.type)}</div><div class="mono">${escapeHtml(forward.description || `${forward.localPort || forward.bindPort} → ${forward.remoteHost || forward.targetHost}:${forward.remotePort || forward.targetPort}`)}</div></div><button class="btn btn-ghost btn-icon btn-sm" data-modal-action="unforward" data-id="${escapeHtml(forward.id)}" aria-label="关闭隧道">${icon('close', 14)}</button></div>`).join('') : '<div class="muted" style="font-size:11px;padding:8px 0">暂无活动隧道</div>';
  };
  ui.modal({
    title: 'SSH 隧道', subtitle: `通过 ${session.host.name} 建立端口转发。`, size: 'wide',
    content: `<div class="form-grid">
      <div class="field"><label for="tunnel-type">转发类型</label><select id="tunnel-type" class="select" data-tunnel-type><option value="local">本地转发</option><option value="remote">远程转发</option><option value="dynamic">动态 SOCKS5</option></select></div><div></div>
      <div class="field" data-tunnel-field="local"><label for="tunnel-bind">本地监听地址</label><input id="tunnel-bind" class="input" value="127.0.0.1" data-tunnel-bind /></div>
      <div class="field" data-tunnel-field="local"><label for="tunnel-local-port">本地端口</label><input id="tunnel-local-port" class="input" type="number" min="1" max="65535" value="8080" data-tunnel-local-port /></div>
      <div class="field" data-tunnel-field="remote"><label for="tunnel-remote-bind">远端监听地址</label><input id="tunnel-remote-bind" class="input" value="127.0.0.1" data-tunnel-remote-bind /></div>
      <div class="field" data-tunnel-field="remote"><label for="tunnel-remote-port">远端端口</label><input id="tunnel-remote-port" class="input" type="number" min="1" max="65535" value="8080" data-tunnel-remote-port /></div>
      <div class="field" data-tunnel-field="target"><label for="tunnel-target-host">目标主机</label><input id="tunnel-target-host" class="input" value="127.0.0.1" data-tunnel-target-host /></div>
      <div class="field" data-tunnel-field="target"><label for="tunnel-target-port">目标端口</label><input id="tunnel-target-port" class="input" type="number" min="1" max="65535" value="80" data-tunnel-target-port /></div>
      <div class="field full"><button class="btn btn-primary" data-modal-action="create-forward">${icon('plus', 14)}建立隧道</button></div>
    </div><div class="form-section"><div class="form-section-title">活动隧道</div><div data-forward-list></div></div>`,
    buttons: [{ label: '关闭', action: 'close', variant: 'ghost' }],
    async onAction(action, element, _event, close, modal) {
      if (action === 'close') return;
      if (action === 'unforward') {
        try { assertOk(await api('sshUnforward', element.dataset.id)); session.forwards = session.forwards.filter((item) => item.id !== element.dataset.id); drawForwards(modal); ui.toast('隧道已关闭。', 'success'); }
        catch (error) { ui.toast(errorMessage(error), 'error'); }
        return;
      }
      const type = modal.querySelector('[data-tunnel-type]').value;
      const localPort = Number(modal.querySelector('[data-tunnel-local-port]').value);
      const remotePort = Number(modal.querySelector('[data-tunnel-remote-port]').value);
      const config = type === 'dynamic'
        ? { type: 'dynamic', bindHost: '127.0.0.1', bindPort: localPort }
        : type === 'remote'
          ? { type: 'remote', bindHost: modal.querySelector('[data-tunnel-remote-bind]').value, bindPort: remotePort, localHost: modal.querySelector('[data-tunnel-target-host]').value, localPort: Number(modal.querySelector('[data-tunnel-target-port]').value) }
          : { type: 'local', bindHost: modal.querySelector('[data-tunnel-bind]').value, bindPort: localPort, remoteHost: modal.querySelector('[data-tunnel-target-host]').value, remotePort: Number(modal.querySelector('[data-tunnel-target-port]').value) };
      if (!config.bindPort || (!config.remotePort && type === 'local') || (!config.localPort && type === 'remote')) throw new Error('请填写有效的端口。');
      try {
        const result = assertOk(await api('sshForward', session.id, config));
        const id = result.forwardId || result.id;
        session.forwards.push({ id, type, description: type === 'dynamic' ? `SOCKS5 127.0.0.1:${localPort}` : type === 'remote' ? `远端 ${remotePort} → ${config.localHost}:${config.localPort}` : `本地 ${localPort} → ${config.remoteHost}:${config.remotePort}`, label: type === 'dynamic' ? '动态 SOCKS5' : type === 'remote' ? '远程转发' : '本地转发' });
        drawForwards(modal); ui.toast('隧道已建立。', 'success');
      } catch (error) { ui.toast(errorMessage(error), 'error'); }
    },
    onMount(modal) {
      drawForwards(modal);
      modal.querySelector('[data-tunnel-type]').addEventListener('change', (event) => {
        const type = event.target.value;
        modal.querySelectorAll('[data-tunnel-field="local"]').forEach((element) => element.classList.toggle('hidden', type !== 'local' && type !== 'dynamic'));
        modal.querySelectorAll('[data-tunnel-field="remote"]').forEach((element) => element.classList.toggle('hidden', type !== 'remote'));
        modal.querySelectorAll('[data-tunnel-field="target"]').forEach((element) => element.classList.toggle('hidden', type === 'dynamic'));
      });
      modal.querySelector('[data-tunnel-type]').dispatchEvent(new Event('change'));
    },
  });
}

export function openBatch() {
  const hosts = app.state.hosts.filter((host) => host.protocol === 'SSH' || host.protocol === 'SFTP');
  const results = [];
  ui.modal({
    title: '批量执行', subtitle: '在所选 SSH 主机上依次执行同一条命令。', size: 'wide',
    content: `<div class="form-grid"><div class="field full"><label for="batch-command">执行命令</label><textarea id="batch-command" class="textarea mono" placeholder="例如：uptime">uptime</textarea></div><div class="field"><label for="batch-timeout">单次超时（毫秒）</label><input id="batch-timeout" class="input" type="number" value="30000" min="1000" max="300000" /></div><div class="field full"><span class="field-label">选择主机（${hosts.length}）</span><div class="tag-picker">${hosts.map((host) => `<label class="tag-option"><input type="checkbox" name="batch-host" value="${escapeHtml(host.id)}" /><span>${escapeHtml(host.name)}</span></label>`).join('') || '<span class="muted">没有 SSH 主机</span>'}</div></div><div class="field full"><div class="notice warning">${icon('warning')}<div>命令会真实在远端执行。请确认所选主机和命令，尤其是包含删除、重启或写入操作的命令。</div></div></div><div class="field full"><div data-batch-results></div></div></div>`,
    buttons: [{ label: '关闭', action: 'close', variant: 'ghost' }, { label: '开始执行', action: 'run', variant: 'primary', icon: 'play' }],
    async onAction(action, element, _event, close, modal) {
      if (action === 'close') return;
      const selected = [...modal.querySelectorAll('[name="batch-host"]:checked')].map((input) => input.value);
      const command = modal.querySelector('#batch-command').value.trim();
      if (!selected.length) throw new Error('请至少选择一台主机。');
      if (!command) throw new Error('请输入要执行的命令。');
      const runButton = modal.querySelector('[data-modal-action="run"]');
      runButton.disabled = true; runButton.innerHTML = '<span class="loading-spinner"></span>执行中';
      const timeoutMs = Math.max(1000, Number(modal.querySelector('#batch-timeout').value) || 30000);
      results.length = 0;
      for (const id of selected) {
        const host = app.state.hosts.find((item) => item.id === id);
        const result = { host, status: 'running', output: '' };
        results.push(result); drawResults(modal, results);
        try {
          const response = assertOk(await api('sshExecute', id, command, timeoutMs));
          result.status = 'success'; result.output = response.output || response.stdout || response.data || JSON.stringify(response.rows || response.result || {});
        } catch (error) { result.status = 'error'; result.output = errorMessage(error); }
        drawResults(modal, results);
      }
      runButton.disabled = false; runButton.innerHTML = `${icon('play', 14)}再次执行`;
      ui.toast('批量执行完成。', results.some((item) => item.status === 'error') ? 'warning' : 'success');
    },
    onMount(modal) { drawResults(modal, results); },
  });
}

function drawResults(modal, results) {
  const root = modal?.querySelector('[data-batch-results]');
  if (!root) return;
  root.innerHTML = `<div class="section-heading"><h2>执行结果</h2><span class="muted" style="font-size:10px">按选择顺序执行</span></div>${results.map((result) => `<div class="result-item ${result.status === 'error' ? 'error' : ''}"><div class="result-item-head"><span class="dot ${result.status === 'success' ? 'online' : result.status === 'error' ? 'offline' : 'busy'}"></span><strong>${escapeHtml(result.host?.name || '主机')}</strong><span class="muted">${result.status === 'running' ? '执行中' : result.status === 'success' ? '成功' : '失败'}</span></div><div class="result-output">${escapeHtml(result.output || '…')}</div></div>`).join('')}`;
}

export function openHistory(session) {
  ui.modal({
    title: '历史命令', subtitle: session ? `当前主机：${session.host.name}` : '本地命令历史', size: 'wide',
    content: '<div data-history-list><div class="empty-state" style="min-height:180px"><span class="loading-spinner"></span><p>正在读取历史…</p></div></div>',
    buttons: [{ label: '关闭', action: 'close', variant: 'ghost' }],
    async onMount(modal) {
      try {
        const result = assertOk(await api('getSessionHistory'));
        const history = result.history || result.entries || result || [];
        modal.querySelector('[data-history-list]').innerHTML = Array.isArray(history) && history.length ? `<div class="command-list">${history.slice().reverse().slice(0, 200).map((entry) => `<div class="command-list-row" style="grid-template-columns:140px 110px minmax(0,1fr)"><span class="muted">${formatDate(entry.timestamp || entry.createdAt, true)}</span><span class="badge">${escapeHtml(entry.hostName || entry.host || session?.host.name || '本地')}</span><span class="mono truncate" title="${escapeHtml(entry.command)}">${escapeHtml(entry.command)}</span></div>`).join('')}</div>` : '<div class="empty-state" style="min-height:180px"><div class="empty-icon">' + icon('history', 23) + '</div><h3>暂无历史命令</h3><p>执行命令后，记录会显示在这里。</p></div>';
      } catch (error) { modal.querySelector('[data-history-list]').innerHTML = `<div class="empty-state"><h3>读取失败</h3><p>${escapeHtml(errorMessage(error))}</p></div>`; }
    },
  });
}

export function insertCommand(command) {
  const session = TerminalManager.current;
  if (!session) throw new Error('请先打开一个终端会话。');
  TerminalManager.write(session, command.replace(/\r?\n$/, '') + '\r');
}

export { protocolLabel };
