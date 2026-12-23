import { icon } from '../icons.js';
import {
  app, ui, api, assertOk, commit, renderCurrent, escapeHtml, formatDate, actionHtml, errorMessage, bus,
} from '../app.js';
import { TerminalManager } from '../terminal.js';

function ensureConversation() {
  if (!app.ui.conversations.length) {
    const now = new Date().toISOString();
    app.ui.conversations.push({ id: crypto.randomUUID(), title: '新对话', createdAt: now, updatedAt: now, messages: [] });
  }
  if (!app.ui.conversations.some((conversation) => conversation.id === app.ui.activeConversationId)) app.ui.activeConversationId = app.ui.conversations[0].id;
}

function activeConversation() { return app.ui.conversations.find((conversation) => conversation.id === app.ui.activeConversationId) || null; }
function aiSettings() { return app.state.settings.ai || {}; }
function mcpServers() { return Array.isArray(app.state.settings.mcp?.servers) ? app.state.settings.mcp.servers : []; }

export function header() {
  const settings = aiSettings();
  return {
    title: 'AI 助手', subtitle: settings.model ? `模型 ${settings.model}` : '需要配置 OpenAI 兼容接口',
    actions: `${actionHtml('mcp-settings', 'MCP 工具', { icon: 'server' })}${actionHtml('ai-settings', 'AI 设置', { icon: 'settings' })}${actionHtml('new-ai-chat', '+ 新对话', { variant: 'primary', icon: 'plus' })}`,
  };
}

export function secondary() {
  ensureConversation();
  return `<div class="secondary-head"><span class="secondary-title">AI 会话</span><button class="btn btn-ghost btn-icon btn-sm" data-action="new-ai-chat" aria-label="新对话">${icon('plus', 15)}</button></div><div class="side-section"><div class="ai-session-list">${app.ui.conversations.map((conversation) => `<div class="ai-session ${conversation.id === app.ui.activeConversationId ? 'active' : ''}" data-action="select-ai-chat" data-id="${escapeHtml(conversation.id)}" role="button" tabindex="0"><div class="ai-session-title">${escapeHtml(conversation.title)}</div><div class="ai-session-date">${formatDate(conversation.updatedAt, true)} · ${conversation.messages.length} 条消息</div></div>`).join('')}</div></div><div class="side-section"><button class="side-item" data-action="ai-settings">${icon('settings')}<span class="side-name">模型与接口设置</span></button><button class="side-item" data-action="mcp-settings">${icon('server')}<span class="side-name">MCP 服务器与工具</span></button><button class="side-item" data-action="clear-ai-chat">${icon('trash')}<span class="side-name">清空当前对话</span></button></div><div class="sidebar-footer">${icon('info', 13)} ShellScope 不内置 AI 服务，请求只会发送到你配置的接口。</div>`;
}

function currentHostContext() {
  const host = TerminalManager.current?.host;
  if (!host) return null;
  return {
    name: host.name, host: host.host, port: host.port, protocol: host.protocol,
    username: host.username, groupId: host.groupId, remark: host.remark,
  };
}

function contextLabel() {
  const host = TerminalManager.current?.host;
  return host ? `${host.name} · ${host.host}` : '当前没有活动主机';
}

function toolStepHtml(step) {
  const argsText = JSON.stringify(step.arguments ?? {}, null, 2);
  const resultText = step.pending ? '正在执行…' : String(step.result || '');
  const status = step.pending ? '调用中…' : step.error ? '失败' : `${step.durationMs ?? 0} ms`;
  const preview = String(resultText).slice(0, 6000);
  return `<div class="chat-tool ${step.error ? 'error' : ''} ${step.pending ? 'pending' : ''}"><div class="chat-tool-head">${icon('tool', 12)}<span class="chat-tool-name">${escapeHtml(step.name || 'tool')}</span><span class="muted">${escapeHtml(status)}</span></div><details class="chat-tool-details"><summary>参数与结果</summary><pre class="chat-tool-pre">参数：${escapeHtml(argsText)}</pre><pre class="chat-tool-pre">结果：${escapeHtml(preview)}</pre></details></div>`;
}

function messageHtml(message) {
  const isUser = message.role === 'user';
  const placeholder = message.pending ? (message.toolSteps?.some((step) => step.pending) ? '正在调用工具…' : '正在思考…') : '';
  const bubble = escapeHtml(message.content || placeholder);
  if (isUser) {
    return `<div class="chat-message user"><div class="chat-avatar">${icon('user', 16)}</div><div class="chat-bubble">${bubble}</div></div>`;
  }
  const tools = Array.isArray(message.toolSteps) && message.toolSteps.length
    ? `<div class="chat-tool-list">${message.toolSteps.map(toolStepHtml).join('')}</div>`
    : '';
  return `<div class="chat-message assistant${message.error ? ' error' : ''}"><div class="chat-avatar">${icon('bot', 16)}</div><div class="chat-message-body"><div class="chat-bubble">${bubble}</div>${tools}</div></div>`;
}

export function render() {
  ensureConversation();
  const conversation = activeConversation();
  const settings = aiSettings();
  const configured = Boolean(settings.model && settings.baseUrl);
  const servers = mcpServers();
  const enabledServers = servers.filter((server) => server.enabled).length;
  return `<div class="ai-layout"><aside class="ai-sessions"><div class="row"><button class="btn btn-primary btn-sm grow" data-action="new-ai-chat">${icon('plus', 13)}新对话</button></div><div class="ai-session-list">${app.ui.conversations.map((item) => `<div class="ai-session ${item.id === conversation?.id ? 'active' : ''}" data-action="select-ai-chat" data-id="${escapeHtml(item.id)}" role="button" tabindex="0"><div class="ai-session-title">${escapeHtml(item.title)}</div><div class="ai-session-date">${formatDate(item.updatedAt, true)}</div></div>`).join('')}</div><button class="btn btn-ghost btn-sm" data-action="delete-ai-chat">${icon('trash', 13)}删除当前会话</button></aside>
    <section class="chat-panel"><div class="chat-header"><span class="protocol-tile">${icon('sparkles', 18)}</span><div><div class="chat-model">${escapeHtml(settings.model || '未配置模型')}</div><div class="muted mono truncate" style="font-size:9px;max-width:360px">${escapeHtml(settings.baseUrl || '未配置 Base URL')}</div></div><span class="spacer"></span>${configured ? '<span class="badge text-green">接口已配置</span>' : '<span class="badge text-yellow">需要配置</span>'}<button class="btn btn-ghost btn-icon btn-sm" data-action="mcp-settings" aria-label="MCP 工具" title="MCP 服务器与工具">${icon('server', 15)}</button><button class="btn btn-ghost btn-icon btn-sm" data-action="ai-settings" aria-label="AI 设置">${icon('settings', 15)}</button><button class="btn btn-ghost btn-icon btn-sm" data-action="clear-ai-chat" aria-label="清空对话">${icon('trash', 15)}</button></div>
      <div class="chat-messages">${conversation?.messages.length ? conversation.messages.map(messageHtml).join('') : `<div class="chat-welcome"><div class="empty-icon">${icon('bot', 28)}</div><h2>配置你的 AI 助手</h2><p>ShellScope 不内置模型服务。请配置任意 OpenAI 兼容接口的模型名称、Base URL 与 API Key，即可进行本地聊天、流式输出，或勾选「允许调用工具」让 AI 使用内置运维工具与 MCP 工具。</p>${configured ? '' : '<button class="btn btn-primary" data-action="ai-settings">' + icon('settings', 14) + '配置 AI 接口</button>'}<div class="row wrap" style="justify-content:center;margin-top:18px"><button class="btn" data-action="ai-suggestion" data-text="列出我配置的主机，并给出安全配置建议">主机安全建议</button><button class="btn" data-action="ai-suggestion" data-text="解释 Linux 磁盘使用率过高的排查步骤">磁盘排查思路</button><button class="btn" data-action="ai-suggestion" data-text="为 SSH 会话录制一份运维检查清单">生成检查清单</button></div></div>`}${app.ui.chatContext && currentHostContext() ? `<div class="chat-context">${icon('server', 11)} 已注入主机上下文：${escapeHtml(contextLabel())}</div>` : ''}</div>
      <div class="chat-composer"><div class="composer-box"><textarea class="composer-textarea" data-ai-input data-input="ai-input" data-focus-key="ai-input" placeholder="输入消息，Enter 发送，Shift+Enter 换行…">${escapeHtml(app.ui.aiDraft || '')}</textarea><div class="composer-actions"><label class="context-toggle"><input type="checkbox" data-change="ai-context" ${app.ui.chatContext ? 'checked' : ''} />${icon('server', 11)}注入当前主机</label><label class="context-toggle" title="允许 AI 调用内置运维工具与已启用的 MCP 工具"><input type="checkbox" data-change="ai-tools" ${app.ui.aiTools ? 'checked' : ''} />${icon('tool', 11)}允许调用工具${enabledServers ? `（${enabledServers} 个 MCP）` : ''}</label><span class="spacer"></span>${app.ui.aiBusy ? `<button class="btn btn-danger btn-sm" data-action="ai-stop">${icon('stop', 12)}停止</button><button class="btn btn-primary btn-sm" disabled>${icon('send', 12)}发送</button>` : `<button class="btn btn-primary btn-sm" data-action="ai-send">${icon('send', 12)}发送</button>`}</div></div><div class="muted" style="font-size:9px;margin-top:6px">AI 输出可能不准确，请勿直接执行未经核对的命令。工具调用会显示在对话中，请先确认结果再继续。</div></div>
    </section></div>`;
}

export function openAISettings() {
  const settings = aiSettings();
  ui.modal({
    title: 'AI 接口设置', subtitle: '配置你自己的 OpenAI 兼容服务。ShellScope 不内置模型或转发服务。', size: 'wide',
    content: `<form id="ai-settings-form" class="form-grid">${field('ai-model', '模型名称', settings.model || '', { placeholder: '例如：your-model-name', required: true })}${field('ai-temperature', '温度', settings.temperature ?? 0.3, { type: 'number', min: 0, max: 2, step: 0.1 })}<div class="field full"><label for="ai-base-url">Base URL</label><input id="ai-base-url" name="baseUrl" class="input mono" value="${escapeHtml(settings.baseUrl || '')}" placeholder="https://your-provider.example/v1" required /><span class="field-hint">填写兼容 /chat/completions 的服务地址，不要包含具体的 chat/completions 路径。模板变量语法与普通 OpenAI 接口一致。</span></div><div class="field full"><label for="ai-key">API Key</label><input id="ai-key" name="apiKey" type="password" class="input" value="${escapeHtml(settings.apiKey || '')}" placeholder="${settings.apiKey || settings.hasApiKey ? '已配置，留空保持不变' : '输入你的 API Key'}" autocomplete="new-password" /><span class="field-hint">密钥通过系统安全存储加密后保存在本地。使用无鉴权的本地服务时可以不填。</span></div><div class="field full"><label class="context-toggle"><input id="ai-enable-builtin-tools" type="checkbox" ${settings.enableBuiltinTools !== false ? 'checked' : ''} />启用内置运维工具（主机列表、SSH 命令执行、笔记检索）</label><span class="field-hint">仅在对话中勾选「允许调用工具」时生效；未勾选时模型只能纯文本对话。AI 请求会自动开启流式输出并支持 OpenAI Function Calling / Tools。</span></div><div class="notice info full">${icon('info')}<div>发送消息时，Electron 后端会直接请求所配置的地址。当前主机上下文只包含名称、协议、地址、用户名和备注，不包含密码或私钥。</div></div></form>`,
    buttons: [{ label: '取消', action: 'cancel', variant: 'ghost' }, { label: '保存设置', action: 'save', variant: 'primary', icon: 'save' }],
    async onAction(action, _element, _event, close, modal) {
      if (action !== 'save') return;
      const form = modal.querySelector('#ai-settings-form');
      if (!form.reportValidity()) return;
      const payload = {
        model: modal.querySelector('#ai-model').value.trim(),
        baseUrl: modal.querySelector('#ai-base-url').value.trim().replace(/\/+$/, ''),
        temperature: Math.max(0, Math.min(2, Number(modal.querySelector('#ai-temperature').value) || 0)),
        apiKey: modal.querySelector('#ai-key').value || '',
        enableBuiltinTools: modal.querySelector('#ai-enable-builtin-tools').checked,
      };
      try { new URL(payload.baseUrl); } catch { throw new Error('请输入有效的 Base URL。'); }
      await commit({ settings: { ...app.state.settings, ai: payload } }, 'AI 接口设置已保存。'); close(true); await renderCurrent();
    },
    onMount(modal) { modal.querySelector('#ai-settings-form').addEventListener('submit', (event) => { event.preventDefault(); modal.querySelector('[data-modal-action="save"]').click(); }); },
  });
}

function generateToken() {
  return `${crypto.randomUUID()}${crypto.randomUUID()}`.replace(/-/g, '');
}

function parsePairs(textValue, separator, label) {
  const pairs = [];
  for (const rawLine of String(textValue || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const index = line.indexOf(separator);
    if (index <= 0) throw new Error(`${label} 格式不正确：${line}（应为 ${separator === '=' ? 'KEY=VALUE' : 'Key: Value'}）。`);
    const key = line.slice(0, index).trim();
    const value = line.slice(index + separator.length).trim();
    if (!key) throw new Error(`${label} 缺少名称：${line}`);
    pairs.push({ key, value });
  }
  return pairs;
}

function formatPairs(pairs, separator) {
  return (Array.isArray(pairs) ? pairs : []).map((pair) => separator === '=' ? `${pair.key}=${pair.value}` : `${pair.key}: ${pair.value}`).join('\n');
}

async function testMcpServer(server) {
  try {
    const result = assertOk(await api('mcpListTools', server));
    const names = (result.tools || []).map((tool) => tool.name);
    if (names.length) ui.toast(`连接成功，发现 ${names.length} 个工具：${names.slice(0, 6).join('、')}${names.length > 6 ? '…' : ''}`, 'success', 6000);
    else ui.toast('连接成功，但该服务器没有提供工具。', 'warning', 5000);
  } catch (error) {
    ui.toast(`MCP 连接失败：${errorMessage(error)}`, 'error', 7000);
  }
}

export async function openMcpSettings() {
  const mcp = app.state.settings.mcp || {};
  const server = mcp.server || {};
  const servers = mcpServers();
  let status = null;
  try { status = await api('getMcpStatus'); } catch { status = null; }
  const running = Boolean(status?.running);
  const statusText = running
    ? `运行中 · http://${status.host}:${status.port}${status.path || '/mcp'}`
    : (status?.error ? `未运行：${status.error}` : '未启用');
  const port = Number(server.port) || 47123;
  const token = String(server.token || '');
  const rows = servers.length
    ? servers.map((item) => `<div class="mcp-server-row"><div class="grow"><div class="mcp-server-name">${escapeHtml(item.name)} <span class="badge ${item.enabled ? 'text-green' : 'text-yellow'}">${item.enabled ? '已启用' : '已停用'}</span></div><div class="muted mono truncate" style="font-size:10px">${item.transport === 'http' ? escapeHtml(item.url || '尚未填写 URL') : escapeHtml([item.command, ...(item.args || [])].filter(Boolean).join(' ') || '尚未填写命令')}</div></div><button class="btn btn-sm btn-ghost" data-modal-action="test-mcp-server" data-id="${escapeHtml(item.id)}" ${item.enabled ? '' : 'disabled'}>${icon('bolt', 13)}测试</button><button class="btn btn-sm btn-ghost btn-icon" data-modal-action="edit-mcp-server" data-id="${escapeHtml(item.id)}" aria-label="编辑">${icon('edit', 14)}</button><button class="btn btn-sm btn-ghost btn-icon" data-modal-action="delete-mcp-server" data-id="${escapeHtml(item.id)}" aria-label="删除">${icon('trash', 14)}</button></div>`).join('')
    : '<div class="muted" style="font-size:11px;padding:8px 0">尚未添加 MCP 服务器。可添加本地 stdio 服务器（如文件系统、数据库工具）或 Streamable HTTP 服务器。</div>';
  ui.modal({
    title: 'MCP 服务器与工具', subtitle: '接入外部 MCP 工具供 AI 助手调用，或把 ShellScope 作为本地 MCP 服务端开放给外部客户端。', size: 'wide',
    content: `<div class="mcp-section"><div class="mcp-section-head"><strong>MCP 客户端</strong><span class="muted">为 AI 助手提供外部工具</span><button class="btn btn-sm btn-primary" data-modal-action="add-mcp-server">${icon('plus', 13)}添加服务器</button></div>${rows}</div>
      <div class="mcp-section"><div class="mcp-section-head"><strong>外部 MCP 服务端</strong><span class="badge ${running ? 'text-green' : 'text-yellow'}">${escapeHtml(statusText)}</span></div>
      <form id="mcp-server-settings-form" class="form-grid">
        <div class="field"><label class="context-toggle"><input id="mcp-server-enabled" type="checkbox" ${server.enabled ? 'checked' : ''} />启用本地 MCP 服务端</label><span class="field-hint">仅监听 127.0.0.1，使用 Bearer Token 鉴权。</span></div>
        <div class="field"><label for="mcp-server-port">监听端口</label><input id="mcp-server-port" class="input mono" type="number" min="1024" max="65535" value="${escapeHtml(port)}" /></div>
        <div class="field full"><label for="mcp-server-token">访问 Token</label><div class="row"><input id="mcp-server-token" class="input mono grow" value="${escapeHtml(token)}" placeholder="点击右侧按钮生成" autocomplete="off" /><button class="btn btn-sm" type="button" data-modal-action="regen-mcp-token">${icon('refresh', 13)}生成 Token</button></div><span class="field-hint">外部客户端请求时携带 Header：<code>Authorization: Bearer &lt;Token&gt;</code>。</span></div>
        <div class="field full"><label class="context-toggle"><input id="mcp-server-exec" type="checkbox" ${server.allowExec ? 'checked' : ''} />允许外部客户端通过 ssh_exec 执行 SSH 命令</label><span class="field-hint">默认关闭。开启后外部 MCP 客户端可使用已保存的主机凭证执行命令，请确认你信任该客户端。</span></div>
        <div class="notice info full">${icon('link')}<div>外部客户端 Endpoint：<span class="mono mcp-endpoint">http://127.0.0.1:${escapeHtml(port)}${escapeHtml(status?.path || '/mcp')}</span>；暴露的工具：主机列表、主机详情、笔记、命令模板${server.allowExec ? '、SSH 执行' : ''}，不会返回任何密码或私钥。同一时间仅接受一个外部客户端连接会共享本机已保存的主机配置。</div></div>
      </form></div>`,
    buttons: [{ label: '关闭', action: 'cancel', variant: 'ghost' }, { label: '保存服务端设置', action: 'save', variant: 'primary', icon: 'save' }],
    async onAction(action, element, _event, close, modal) {
      if (action === 'regen-mcp-token') { modal.querySelector('#mcp-server-token').value = generateToken(); return; }
      if (action === 'add-mcp-server') { close(); openMcpServerEdit(null); return; }
      if (action === 'edit-mcp-server') { const id = element.dataset.id; close(); openMcpServerEdit(id); return; }
      if (action === 'delete-mcp-server') {
        const id = element.dataset.id;
        const target = mcpServers().find((item) => item.id === id);
        if (!target) return;
        if (!await ui.confirm('删除 MCP 服务器', `确定删除「${target.name}」吗？`, { danger: true, confirmLabel: '删除' })) return;
        const nextServers = mcpServers().filter((item) => item.id !== id);
        try {
          await commit({ settings: { ...app.state.settings, mcp: { ...app.state.settings.mcp, servers: nextServers } } }, 'MCP 服务器已删除。');
        } catch { return; }
        close(); await openMcpSettings();
        return;
      }
      if (action === 'test-mcp-server') {
        const target = mcpServers().find((item) => item.id === element.dataset.id);
        if (!target) return;
        element.disabled = true;
        try { await testMcpServer(target); } finally { element.disabled = false; }
        return;
      }
      if (action !== 'save') return;
      const form = modal.querySelector('#mcp-server-settings-form');
      if (!form.reportValidity()) return;
      const enabled = modal.querySelector('#mcp-server-enabled').checked;
      const portValue = Number(modal.querySelector('#mcp-server-port').value);
      const allowExec = modal.querySelector('#mcp-server-exec').checked;
      let nextToken = modal.querySelector('#mcp-server-token').value.trim();
      if (!Number.isInteger(portValue) || portValue < 1024 || portValue > 65535) throw new Error('端口必须是 1024-65535 之间的整数。');
      if (enabled && !nextToken) { nextToken = generateToken(); modal.querySelector('#mcp-server-token').value = nextToken; }
      const nextSettings = {
        ...app.state.settings,
        mcp: { ...app.state.settings.mcp, servers: mcpServers(), server: { enabled, port: portValue, allowExec, token: nextToken } },
      };
      try {
        await commit({ settings: nextSettings }, enabled ? 'MCP 服务端设置已保存并正在应用。' : 'MCP 服务端设置已保存。');
      } catch { return; }
      close(true);
      await openMcpSettings();
    },
    onMount(modal) {
      modal.querySelector('#mcp-server-settings-form').addEventListener('submit', (event) => {
        event.preventDefault();
        modal.querySelector('.modal-footer [data-modal-action="save"]')?.click();
      });
    },
  });
}

function openMcpServerEdit(serverId) {
  const existing = serverId ? mcpServers().find((item) => item.id === serverId) : null;
  const server = existing || { id: '', name: '', transport: 'stdio', enabled: true, command: '', args: [], env: [], url: '', headers: [] };
  const isNew = !existing;
  ui.modal({
    title: isNew ? '添加 MCP 服务器' : '编辑 MCP 服务器', subtitle: '支持本地 stdio 子进程与 Streamable HTTP 两种传输方式。', size: 'wide',
    content: `<form id="mcp-server-edit-form" class="form-grid">
      ${field('mcp-name', '名称', server.name || '', { placeholder: '例如：filesystem / 运维工具', required: true })}
      <div class="field"><label for="mcp-transport">传输方式</label><select id="mcp-transport" class="select" name="transport"><option value="stdio" ${server.transport !== 'http' ? 'selected' : ''}>stdio（本地子进程）</option><option value="http" ${server.transport === 'http' ? 'selected' : ''}>Streamable HTTP</option></select></div>
      <div class="field full mcp-stdio-fields"><label for="mcp-command">启动命令</label><input id="mcp-command" class="input mono" value="${escapeHtml(server.command || '')}" placeholder="例如：npx 或 node" /><span class="field-hint">stdio 服务器会以当前用户权限在本机启动子进程，请只添加可信的服务器。</span></div>
      <div class="field full mcp-stdio-fields"><label for="mcp-args">参数（每行一个）</label><textarea id="mcp-args" class="input mono" rows="3" placeholder="-y&#10;@modelcontextprotocol/server-filesystem&#10;D:\notes">${escapeHtml((server.args || []).join('\n'))}</textarea></div>
      <div class="field full mcp-stdio-fields"><label for="mcp-env">环境变量（每行 KEY=VALUE）</label><textarea id="mcp-env" class="input mono" rows="2" placeholder="API_KEY=...">${escapeHtml(formatPairs(server.env, '='))}</textarea></div>
      <div class="field full mcp-http-fields"><label for="mcp-url">MCP 服务端 URL</label><input id="mcp-url" class="input mono" value="${escapeHtml(server.url || '')}" placeholder="http://127.0.0.1:8000/mcp" /><span class="field-hint">Streamable HTTP 端点，通常以 /mcp 结尾。</span></div>
      <div class="field full mcp-http-fields"><label for="mcp-headers">HTTP Headers（每行 Key: Value）</label><textarea id="mcp-headers" class="input mono" rows="2" placeholder="Authorization: Bearer ...">${escapeHtml(formatPairs(server.headers, ':'))}</textarea></div>
      <div class="field full"><label class="context-toggle"><input id="mcp-enabled" type="checkbox" ${server.enabled ? 'checked' : ''} />启用此 MCP 服务器</label></div>
      <div class="notice info full">${icon('info')}<div>MCP 工具只会在 AI 对话中勾选「允许调用工具」时提供给模型。环境变量与 Headers 保存在本地状态文件中，请妥善保管。</div></div>
    </form>`,
    buttons: [{ label: '取消', action: 'cancel', variant: 'ghost' }, { label: '保存服务器', action: 'save', variant: 'primary', icon: 'save' }],
    async onAction(action, _element, _event, close, modal) {
      if (action !== 'save') return;
      const form = modal.querySelector('#mcp-server-edit-form');
      if (!form.reportValidity()) return;
      const transport = modal.querySelector('#mcp-transport').value === 'http' ? 'http' : 'stdio';
      const name = modal.querySelector('#mcp-name').value.trim();
      if (!name) throw new Error('请输入服务器名称。');
      const command = modal.querySelector('#mcp-command').value.trim();
      const url = modal.querySelector('#mcp-url').value.trim();
      if (transport === 'stdio' && !command) throw new Error('请输入 stdio 启动命令。');
      if (transport === 'http') {
        let parsed;
        try { parsed = new URL(url); } catch { throw new Error('请输入有效的 http/https URL。'); }
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('URL 必须使用 http 或 https。');
      }
      const args = modal.querySelector('#mcp-args').value.split(/\r?\n/).map((item) => item.trim()).filter(Boolean);
      const env = parsePairs(modal.querySelector('#mcp-env').value, '=', '环境变量');
      const headers = parsePairs(modal.querySelector('#mcp-headers').value, ':', 'HTTP Headers');
      const record = {
        id: existing?.id || crypto.randomUUID(),
        name, transport,
        enabled: modal.querySelector('#mcp-enabled').checked,
        command: transport === 'stdio' ? command : '',
        args: transport === 'stdio' ? args : [],
        env: transport === 'stdio' ? env : [],
        url: transport === 'http' ? url : '',
        headers: transport === 'http' ? headers : [],
      };
      const nextServers = existing ? mcpServers().map((item) => item.id === existing.id ? record : item) : [...mcpServers(), record];
      try {
        await commit({ settings: { ...app.state.settings, mcp: { ...app.state.settings.mcp, servers: nextServers, server: app.state.settings.mcp?.server || {} } } }, isNew ? 'MCP 服务器已添加。' : 'MCP 服务器已更新。');
      } catch { return; }
      close(true);
      await openMcpSettings();
    },
    onMount(modal) {
      const transport = modal.querySelector('#mcp-transport');
      const sync = () => {
        const http = transport.value === 'http';
        modal.querySelectorAll('.mcp-stdio-fields').forEach((element) => element.classList.toggle('hidden', http));
        modal.querySelectorAll('.mcp-http-fields').forEach((element) => element.classList.toggle('hidden', !http));
      };
      transport.addEventListener('change', sync);
      sync();
      modal.querySelector('#mcp-server-edit-form').addEventListener('submit', (event) => { event.preventDefault(); modal.querySelector('[data-modal-action="save"]').click(); });
    },
  });
}

async function sendMessage() {
  if (app.ui.aiBusy) return;
  const conversation = activeConversation();
  const content = String(app.ui.aiDraft || '').trim();
  const settings = aiSettings();
  if (!content) throw new Error('请输入消息。');
  if (!settings.model || !settings.baseUrl) { openAISettings(); ui.toast('请先配置模型名称和 Base URL。', 'warning'); return; }
  conversation.messages.push({ role: 'user', content });
  const assistantMessage = { role: 'assistant', content: '', pending: true, toolSteps: [] };
  conversation.messages.push(assistantMessage);
  conversation.updatedAt = new Date().toISOString();
  if (conversation.title === '新对话') conversation.title = content.slice(0, 22);
  const context = app.ui.chatContext ? currentHostContext() : null;
  const messages = [];
  if (context) messages.push({ role: 'system', content: `当前 SSH 主机上下文（不含凭证）：${JSON.stringify(context)}。回答可结合此信息，但不要臆造未提供的主机状态。` });
  if (app.ui.aiTools) messages.push({ role: 'system', content: '你可以使用提供的工具查询主机状态或检索笔记。仅在需要时调用工具；执行修改类命令前先向用户说明目的。工具调用失败时根据错误信息调整或告知用户。' });
  messages.push(...conversation.messages.filter((message) => !message.pending && message.content).map(({ role, content: value }) => ({ role, content: value })));
  const generation = (app.ui.aiGeneration || 0) + 1;
  const requestId = crypto.randomUUID();
  app.ui.aiGeneration = generation;
  app.ui.aiBusy = true;
  app.ui.aiDraft = '';
  app.ui.aiStopped = 0;
  app.ui.aiRequestId = requestId;
  app.ui.aiPendingMessage = assistantMessage;
  await renderCurrent();
  try {
    const result = assertOk(await api('aiChat', messages, { ai: { ...settings } }, {
      requestId,
      useTools: Boolean(app.ui.aiTools),
      maxRounds: 6,
    }));
    if (generation !== app.ui.aiGeneration || app.ui.aiStopped === generation) return;
    const reply = result.reply || result.content || result.text || result.message?.content || result.message || result.choices?.[0]?.message?.content;
    assistantMessage.content = typeof reply === 'string' ? reply : reply ? JSON.stringify(reply, null, 2) : '接口没有返回文本内容。';
    if (Array.isArray(result.steps)) assistantMessage.toolSteps = result.steps;
    if (Array.isArray(result.warnings) && result.warnings.length) ui.toast(`部分 MCP 服务器不可用：${result.warnings.join('；')}`, 'warning', 7000);
    if (result.truncated) ui.toast('已达到最大工具调用轮数，AI 已停止继续调用工具。', 'warning', 5000);
    assistantMessage.pending = false;
  } catch (error) {
    if (generation !== app.ui.aiGeneration || app.ui.aiStopped === generation) return;
    assistantMessage.content = `请求失败：${errorMessage(error)}\n\n请检查 Base URL、模型名称、API Key 和网络连接。`;
    assistantMessage.pending = false;
    assistantMessage.error = true;
    ui.toast(`AI 请求失败：${errorMessage(error)}`, 'error');
  } finally {
    if (generation === app.ui.aiGeneration) {
      app.ui.aiBusy = false;
      app.ui.aiPendingMessage = null;
      app.ui.aiRequestId = '';
      await renderCurrent();
    }
  }
}

function onAiDelta(payload) {
  if (!payload || payload.requestId !== app.ui.aiRequestId) return;
  const message = app.ui.aiPendingMessage;
  if (!message) return;
  message.content = `${message.content || ''}${payload.delta || ''}`;
  if (app.route !== 'ai') return;
  const bubbles = document.querySelectorAll('.chat-messages .chat-message.assistant .chat-bubble');
  const bubble = bubbles[bubbles.length - 1];
  if (bubble) {
    bubble.textContent = message.content || '正在思考…';
    const container = document.querySelector('.chat-messages');
    if (container) container.scrollTop = container.scrollHeight;
  }
}

function onAiTool(payload) {
  if (!payload || payload.requestId !== app.ui.aiRequestId) return;
  const message = app.ui.aiPendingMessage;
  if (!message) return;
  if (!Array.isArray(message.toolSteps)) message.toolSteps = [];
  if (payload.phase === 'start') {
    message.toolSteps.push({ id: payload.id, name: payload.name, arguments: payload.arguments || {}, pending: true });
  } else if (payload.phase === 'end') {
    const step = message.toolSteps.find((item) => item.id === payload.id && item.pending) || message.toolSteps[message.toolSteps.length - 1];
    if (step) {
      step.pending = false;
      step.result = payload.result || '';
      step.error = Boolean(payload.error);
      step.durationMs = payload.durationMs || 0;
    }
  }
  if (app.route === 'ai') renderCurrent({ secondary: false, topbar: false, scrollTop: 0 }).catch(() => {});
}

bus.on('ai:delta', onAiDelta);
bus.on('ai:tool', onAiTool);

function newConversation() {
  if (app.ui.aiBusy) { ui.toast('请先停止当前请求。', 'warning'); return; }
  const now = new Date().toISOString();
  const conversation = { id: crypto.randomUUID(), title: '新对话', createdAt: now, updatedAt: now, messages: [] };
  app.ui.conversations.unshift(conversation); app.ui.activeConversationId = conversation.id; app.ui.aiDraft = ''; renderCurrent();
}

export const actions = {
  'ai-settings': openAISettings,
  'mcp-settings': openMcpSettings,
  'new-ai-chat': newConversation,
  'select-ai-chat'(element) { if (app.ui.aiBusy) { ui.toast('请先停止当前请求。', 'warning'); return; } app.ui.activeConversationId = element.dataset.id; app.ui.aiDraft = ''; renderCurrent(); },
  'ai-send': sendMessage,
  'ai-stop'() {
    app.ui.aiStopped = app.ui.aiGeneration;
    app.ui.aiBusy = false;
    const requestId = app.ui.aiRequestId;
    if (requestId) api('aiAbort', requestId).catch(() => {});
    const conversation = activeConversation();
    const pending = conversation?.messages.at(-1);
    if (pending?.pending) {
      pending.pending = false;
      if (!pending.content) pending.content = '已停止生成。';
      for (const step of pending.toolSteps || []) {
        if (step.pending) { step.pending = false; step.error = true; step.result = '已停止'; }
      }
    }
    app.ui.aiPendingMessage = null;
    app.ui.aiRequestId = '';
    renderCurrent();
    ui.toast('已停止 AI 响应。', 'warning');
  },
  'ai-suggestion'(element) { app.ui.aiDraft = element.dataset.text; renderCurrent(); setTimeout(() => document.querySelector('[data-ai-input]')?.focus(), 20); },
  async 'clear-ai-chat'() { const conversation = activeConversation(); if (!conversation) return; if (!await ui.confirm('清空当前对话', '当前会话中的所有消息将被清空。', { danger: true, confirmLabel: '清空' })) return; conversation.messages = []; conversation.title = '新对话'; conversation.updatedAt = new Date().toISOString(); renderCurrent(); },
  async 'delete-ai-chat'() { if (app.ui.aiBusy) throw new Error('请先停止当前请求。'); if (!await ui.confirm('删除当前会话', '此操作会删除当前会话及其消息。', { danger: true, confirmLabel: '删除会话' })) return; app.ui.conversations = app.ui.conversations.filter((item) => item.id !== app.ui.activeConversationId); app.ui.activeConversationId = app.ui.conversations[0]?.id || ''; ensureConversation(); renderCurrent(); },
};

export const inputs = {
  'ai-input'(element) { app.ui.aiDraft = element.value; },
};

export const changes = {
  'ai-context'(element) { app.ui.chatContext = element.checked; renderCurrent({ secondary: false, topbar: false, scrollTop: document.getElementById('main-content').scrollTop }); },
  'ai-tools'(element) { app.ui.aiTools = element.checked; },
};

export function afterRender() {
  const messages = document.querySelector('.chat-messages');
  if (messages) messages.scrollTop = messages.scrollHeight;
  const input = document.querySelector('[data-ai-input]');
  input?.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); sendMessage().catch((error) => ui.toast(errorMessage(error), 'error')); }
  });
}

function field(name, label, value, options = {}) {
  return `<div class="field"><label for="${escapeHtml(name)}">${escapeHtml(label)}</label><input class="input" id="${escapeHtml(name)}" name="${escapeHtml(name)}" type="${options.type || 'text'}" value="${escapeHtml(value ?? '')}" placeholder="${escapeHtml(options.placeholder || '')}" ${options.required ? 'required' : ''} ${options.min != null ? `min="${options.min}"` : ''} ${options.max != null ? `max="${options.max}"` : ''} ${options.step ? `step="${options.step}"` : ''} /></div>`;
}
