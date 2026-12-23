import { icon } from '../icons.js';
import {
  app, ui, api, assertOk, commit, syncState, renderCurrent, escapeHtml, errorMessage,
} from '../app.js';

const sections = [
  ['general', 'sun', '常规'], ['terminal', 'terminal', '终端'], ['ai', 'sparkles', 'AI'],
  ['sync', 'cloud', '同步'], ['about', 'info', '关于'],
];

export function header() {
  return { title: '设置', subtitle: '本地工作区偏好', actions: '' };
}

export function secondary() {
  return `<div class="secondary-head"><span class="secondary-title">设置</span></div><div class="side-section">${sections.map(([id, iconName, label]) => `<button class="side-item ${app.ui.settingsSection === id ? 'active' : ''}" data-action="settings-section" data-id="${id}">${icon(iconName)}<span class="side-name">${label}</span></button>`).join('')}</div><div class="sidebar-footer">${icon('lock', 13)} 设置保存在本地 Electron 工作区，不会同步到任何云端。</div>`;
}

function settingRow(label, description, control) {
  return `<div class="settings-row"><div><div class="settings-label">${escapeHtml(label)}</div><div class="settings-description">${escapeHtml(description)}</div></div><div class="settings-control">${control}</div></div>`;
}

function toggle(name, checked) {
  return `<label class="switch"><input type="checkbox" data-change="${name}" ${checked ? 'checked' : ''} /><span></span></label>`;
}

function generalSection() {
  const settings = app.state.settings;
  return `<section class="settings-section"><h2>外观与默认行为</h2><p>调整窗口外观和新建主机时的默认协议。</p>
    ${settingRow('界面主题', '深色主题适合低光环境；明亮主题使用相同布局。', `<select class="select select-sm" data-change="setting-theme"><option value="dark" ${settings.theme === 'dark' ? 'selected' : ''}>深色</option><option value="light" ${settings.theme === 'light' ? 'selected' : ''}>明亮</option><option value="system" ${settings.theme === 'system' ? 'selected' : ''}>跟随系统</option></select>`)}
    ${settingRow('默认连接协议', '新建主机表单会预填此协议和对应端口。', `<select class="select select-sm" data-change="setting-protocol"><option value="SSH" ${settings.defaultProtocol === 'SSH' ? 'selected' : ''}>SSH</option><option value="TELNET" ${settings.defaultProtocol === 'TELNET' ? 'selected' : ''}>Telnet</option><option value="RDP" ${settings.defaultProtocol === 'RDP' ? 'selected' : ''}>RDP</option><option value="VNC" ${settings.defaultProtocol === 'VNC' ? 'selected' : ''}>VNC</option><option value="SERIAL" ${settings.defaultProtocol === 'SERIAL' ? 'selected' : ''}>串口</option></select>`)}
    ${settingRow('隐私模式', '隐藏主机卡片上的用户名和地址，防止录屏时泄露。', toggle('setting-privacy', app.ui.privacy))}
  </section><section class="settings-section"><h2>本地数据</h2><p>应用数据由 Electron 保存在当前用户数据目录。</p>${settingRow('备份与恢复', '使用本地 JSON 或加密同步文件迁移数据。', '<button class="btn btn-sm" data-action="settings-section" data-id="sync">' + icon('cloud', 13) + '打开同步设置</button>')}</section>`;
}

function terminalSection() {
  const settings = app.state.settings;
  return `<section class="settings-section"><h2>终端显示</h2><p>设置会应用到所有已打开和新建的 xterm 会话。</p>
    ${settingRow('终端字号', `${settings.fontSize || 13} px · JetBrains Mono / Cascadia Code`, `<div class="row"><button class="btn btn-icon btn-sm" data-action="terminal-font-down" aria-label="减小字号">${icon('minus', 13)}</button><input class="input input-sm" style="width:64px;text-align:center" type="number" min="9" max="24" value="${escapeHtml(settings.fontSize || 13)}" data-change="setting-font" aria-label="终端字号" /><button class="btn btn-icon btn-sm" data-action="terminal-font-up" aria-label="增大字号">${icon('plus', 13)}</button></div>`)}
    ${settingRow('监控刷新间隔', '间隔过短可能增加远端主机负担。', `<select class="select select-sm" data-change="setting-monitor"><option value="3000" ${Number(settings.monitorInterval) === 3000 ? 'selected' : ''}>3 秒</option><option value="5000" ${Number(settings.monitorInterval) === 5000 || !settings.monitorInterval ? 'selected' : ''}>5 秒</option><option value="10000" ${Number(settings.monitorInterval) === 10000 ? 'selected' : ''}>10 秒</option><option value="30000" ${Number(settings.monitorInterval) === 30000 ? 'selected' : ''}>30 秒</option></select>`)}
    ${settingRow('新会话自动录制', 'SSH 连接建立后自动调用会话录制接口，可在终端工具栏停止。', toggle('setting-recording', Boolean(settings.recording)))}
  </section><section class="settings-section"><h2>快捷键</h2><p>快捷键在应用全局生效，输入框内除 Ctrl+K 外不会拦截普通文本。</p><div class="about-grid"><div class="about-stat"><strong>Ctrl + K</strong><span>全局搜索</span></div><div class="about-stat"><strong>Ctrl + T</strong><span>新建终端</span></div><div class="about-stat"><strong>Ctrl + ,</strong><span>打开设置</span></div><div class="about-stat"><strong>Ctrl + F</strong><span>终端内容搜索</span></div><div class="about-stat"><strong>Ctrl + Enter</strong><span>执行 SQL</span></div><div class="about-stat"><strong>Esc</strong><span>关闭弹窗 / 菜单</span></div></div></section>`;
}

function aiSection() {
  const settings = app.state.settings.ai || {};
  return `<section class="settings-section"><h2>AI 接口</h2><p>ShellScope 不内置 AI 服务，需要你配置任意 OpenAI 兼容接口。</p><div class="about-card"><span class="about-logo">${icon('sparkles')}</span><div class="grow"><div class="about-title">${escapeHtml(settings.model || '尚未配置模型')}</div><div class="about-version mono truncate">${escapeHtml(settings.baseUrl || '尚未配置 Base URL')}</div></div><button class="btn btn-primary" data-action="ai-settings">${icon('settings', 14)}配置接口</button></div><div class="notice info" style="margin-top:14px">${icon('shield')}<div>API Key 保存在本地状态中。注入主机上下文时不会包含密码、私钥或口令。请求直接由 Electron 发送至你配置的地址。</div></div></section>`;
}

function syncSection() {
  return `<section class="settings-section"><h2>本地备份与加密同步</h2><p>数据始终由你掌控。备份与同步文件均在本机生成，不会上传到任何云端。</p>
    ${settingRow('本地 JSON', '适合备份和迁移；是否包含凭证取决于后端导出实现。', '<div class="row"><button class="btn btn-sm" data-action="json-export">' + icon('download', 13) + '导出</button><button class="btn btn-sm" data-action="json-import">' + icon('upload', 13) + '导入</button></div>')}
    ${settingRow('本地加密同步', '使用密码在本地加密同步文件，可选择性包含凭证。', '<button class="btn btn-primary btn-sm" data-action="encrypted-sync">' + icon('lock', 13) + '加密同步</button>')}
    ${settingRow('本地数据边界', '查看数据存储位置，以及本地 JSON 导出与加密同步方式。', '<button class="btn btn-sm" data-action="storage-info">' + icon('info', 13) + '查看说明</button>')}
  </section><section class="settings-section"><h2>安全说明</h2><p>请妥善保管导出的 JSON、私钥和加密同步文件。</p><div class="notice warning">${icon('warning')}<div>本地加密同步文件的密码无法由应用找回。关闭设备自动备份前，请确认备份文件已成功生成且可读取。</div></div></section>`;
}

function aboutSection() {
  return `<section class="settings-section"><h2>关于 ShellScope</h2><p>本地优先的开源 SSH 主机管理与运维桌面工具。</p><div class="about-card"><span class="about-logo">${icon('logo')}</span><div><div class="about-title">ShellScope</div><div class="about-version">版本 ${escapeHtml(app.ui.appVersion || '读取中…')} · 原生 HTML / CSS / ES Modules</div></div></div><div class="about-grid"><div class="about-stat"><strong>${app.state.hosts.length}</strong><span>本地主机</span></div><div class="about-stat"><strong>${app.state.commands.length}</strong><span>指令</span></div><div class="about-stat"><strong>${app.state.notes.length}</strong><span>笔记</span></div></div><div class="notice info" style="margin-top:16px">${icon('info')}<div>ShellScope 以 MIT 许可证开源。终端、SFTP、监控、SQL 等功能由本地 Electron 后端实现；未启动 Electron 后端的纯浏览器预览仅展示界面。</div></div><div class="settings-row"><div><div class="settings-label">开源许可与技术组件</div><div class="settings-description">MIT License · xterm 6.0.0 · addon-fit · addon-web-links · addon-search</div></div><div class="settings-control"><button class="btn btn-sm" data-action="about">${icon('info', 13)}关于 ShellScope</button></div></div></section>`;
}

export function render() {
  const content = { general: generalSection, terminal: terminalSection, ai: aiSection, sync: syncSection, about: aboutSection }[app.ui.settingsSection] || generalSection;
  return `<div class="page settings-page">${content()}</div>`;
}

async function saveSetting(key, value, message = '设置已保存。') {
  const settings = { ...app.state.settings, [key]: value };
  if (key === 'fontSize') settings.terminalFontSize = value;
  if (key === 'theme') settings.terminalTheme = value;
  await commit({ settings }, message);
  if (key === 'theme') await syncState();
  if (key === 'fontSize') {
    const { TerminalManager } = await import('../terminal.js');
    TerminalManager.sessions.forEach((session) => session.panes.forEach((pane) => { pane.term.options.fontSize = value; }));
    if (TerminalManager.current) TerminalManager.fitSession(TerminalManager.current);
  }
  await renderCurrent();
}

export const actions = {
  'settings-section'(element) { app.ui.settingsSection = element.dataset.id; renderCurrent(); document.getElementById('main-content').scrollTop = 0; },
  'ai-settings'() { return import('./ai.js').then((view) => view.openAISettings()); },
  async 'terminal-font-up'() { const { TerminalManager } = await import('../terminal.js'); return TerminalManager.setFontSize(Number(app.state.settings.fontSize) + 1); },
  async 'terminal-font-down'() { const { TerminalManager } = await import('../terminal.js'); return TerminalManager.setFontSize(Number(app.state.settings.fontSize) - 1); },
};

export const changes = {
  'setting-theme'(element) { return saveSetting('theme', element.value); },
  'setting-protocol'(element) { return saveSetting('defaultProtocol', element.value); },
  'setting-font'(element) { return saveSetting('fontSize', Math.max(9, Math.min(24, Number(element.value) || 13))); },
  'setting-monitor'(element) { return saveSetting('monitorInterval', Number(element.value)); },
  'setting-recording'(element) { return saveSetting('recording', element.checked); },
  'setting-privacy'(element) { app.ui.privacy = element.checked; renderCurrent(); },
};

export async function afterRender() {
  if (app.ui.settingsSection === 'about' && !app.ui.appVersion) {
    try {
      const result = assertOk(await api('appGetVersion'));
      app.ui.appVersion = result.version || result;
      setTimeout(() => renderCurrent({ secondary: false, topbar: false }), 0);
    } catch (error) {
      app.ui.appVersion = window.shellscope ? '不可用' : '浏览器预览';
      if (window.shellscope) ui.toast(`版本读取失败：${errorMessage(error)}`, 'error');
      setTimeout(() => renderCurrent({ secondary: false, topbar: false }), 0);
    }
  }
}
