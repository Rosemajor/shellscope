import { icon } from '../icons.js';
import {
  app, ui, api, assertOk, commit, renderCurrent, escapeHtml, formatDate, actionHtml, errorMessage,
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

export function header() {
  const settings = aiSettings();
  return {
    title: 'AI 助手', subtitle: settings.model ? `模型 ${settings.model}` : '需要配置 OpenAI 兼容接口',
    actions: `${actionHtml('ai-settings', 'AI 设置', { icon: 'settings' })}${actionHtml('new-ai-chat', '+ 新对话', { variant: 'primary', icon: 'plus' })}`,
  };
}

export function secondary() {
  ensureConversation();
  return `<div class="secondary-head"><span class="secondary-title">AI 会话</span><button class="btn btn-ghost btn-icon btn-sm" data-action="new-ai-chat" aria-label="新对话">${icon('plus', 15)}</button></div><div class="side-section"><div class="ai-session-list">${app.ui.conversations.map((conversation) => `<div class="ai-session ${conversation.id === app.ui.activeConversationId ? 'active' : ''}" data-action="select-ai-chat" data-id="${escapeHtml(conversation.id)}" role="button" tabindex="0"><div class="ai-session-title">${escapeHtml(conversation.title)}</div><div class="ai-session-date">${formatDate(conversation.updatedAt, true)} · ${conversation.messages.length} 条消息</div></div>`).join('')}</div></div><div class="side-section"><button class="side-item" data-action="ai-settings">${icon('settings')}<span class="side-name">模型与接口设置</span></button><button class="side-item" data-action="clear-ai-chat">${icon('trash')}<span class="side-name">清空当前对话</span></button></div><div class="sidebar-footer">${icon('info', 13)} ShellScope 不内置 AI 服务，请求只会发送到你配置的接口。</div>`;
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

function messageHtml(message) {
  const isUser = message.role === 'user';
  return `<div class="chat-message ${isUser ? 'user' : 'assistant'}"><div class="chat-avatar">${icon(isUser ? 'user' : 'bot', 16)}</div><div class="chat-bubble">${escapeHtml(message.content || (message.pending ? '正在思考…' : ''))}</div></div>`;
}

export function render() {
  ensureConversation();
  const conversation = activeConversation();
  const settings = aiSettings();
  const configured = Boolean(settings.model && settings.baseUrl);
  return `<div class="ai-layout"><aside class="ai-sessions"><div class="row"><button class="btn btn-primary btn-sm grow" data-action="new-ai-chat">${icon('plus', 13)}新对话</button></div><div class="ai-session-list">${app.ui.conversations.map((item) => `<div class="ai-session ${item.id === conversation?.id ? 'active' : ''}" data-action="select-ai-chat" data-id="${escapeHtml(item.id)}" role="button" tabindex="0"><div class="ai-session-title">${escapeHtml(item.title)}</div><div class="ai-session-date">${formatDate(item.updatedAt, true)}</div></div>`).join('')}</div><button class="btn btn-ghost btn-sm" data-action="delete-ai-chat">${icon('trash', 13)}删除当前会话</button></aside>
    <section class="chat-panel"><div class="chat-header"><span class="protocol-tile">${icon('sparkles', 18)}</span><div><div class="chat-model">${escapeHtml(settings.model || '未配置模型')}</div><div class="muted mono truncate" style="font-size:9px;max-width:360px">${escapeHtml(settings.baseUrl || '未配置 Base URL')}</div></div><span class="spacer"></span>${configured ? '<span class="badge text-green">接口已配置</span>' : '<span class="badge text-yellow">需要配置</span>'}<button class="btn btn-ghost btn-icon btn-sm" data-action="ai-settings" aria-label="AI 设置">${icon('settings', 15)}</button><button class="btn btn-ghost btn-icon btn-sm" data-action="clear-ai-chat" aria-label="清空对话">${icon('trash', 15)}</button></div>
      <div class="chat-messages">${conversation?.messages.length ? conversation.messages.map(messageHtml).join('') : `<div class="chat-welcome"><div class="empty-icon">${icon('bot', 28)}</div><h2>配置你的 AI 助手</h2><p>ShellScope 不内置模型服务。请配置任意 OpenAI 兼容接口的模型名称、Base URL 与 API Key，即可进行本地聊天或注入当前主机上下文。</p>${configured ? '' : '<button class="btn btn-primary" data-action="ai-settings">' + icon('settings', 14) + '配置 AI 接口</button>'}<div class="row wrap" style="justify-content:center;margin-top:18px"><button class="btn" data-action="ai-suggestion" data-text="帮我检查这台主机的安全配置要点">安全配置建议</button><button class="btn" data-action="ai-suggestion" data-text="解释 Linux 磁盘使用率过高的排查步骤">磁盘排查思路</button><button class="btn" data-action="ai-suggestion" data-text="为 SSH 会话录制一份运维检查清单">生成检查清单</button></div></div>`}${app.ui.chatContext && currentHostContext() ? `<div class="chat-context">${icon('server', 11)} 已注入主机上下文：${escapeHtml(contextLabel())}</div>` : ''}</div>
      <div class="chat-composer"><div class="composer-box"><textarea class="composer-textarea" data-ai-input data-focus-key="ai-input" placeholder="输入消息，Enter 发送，Shift+Enter 换行…">${escapeHtml(app.ui.aiDraft || '')}</textarea><div class="composer-actions"><label class="context-toggle"><input type="checkbox" data-change="ai-context" ${app.ui.chatContext ? 'checked' : ''} />${icon('server', 11)}注入当前主机</label><span class="muted" style="font-size:9px">${escapeHtml(contextLabel())}</span><span class="spacer"></span>${app.ui.aiBusy ? `<button class="btn btn-danger btn-sm" data-action="ai-stop">${icon('stop', 12)}停止</button><button class="btn btn-primary btn-sm" disabled>${icon('send', 12)}发送</button>` : `<button class="btn btn-primary btn-sm" data-action="ai-send">${icon('send', 12)}发送</button>`}</div></div><div class="muted" style="font-size:9px;margin-top:6px">AI 输出可能不准确，请勿直接执行未经核对的命令。</div></div>
    </section></div>`;
}

export function openAISettings() {
  const settings = aiSettings();
  ui.modal({
    title: 'AI 接口设置', subtitle: '配置你自己的 OpenAI 兼容服务。ShellScope 不内置模型或转发服务。', size: 'wide',
    content: `<form id="ai-settings-form" class="form-grid">${field('ai-model', '模型名称', settings.model || '', { placeholder: '例如：your-model-name', required: true })}${field('ai-temperature', '温度', settings.temperature ?? 0.3, { type: 'number', min: 0, max: 2, step: 0.1 })}<div class="field full"><label for="ai-base-url">Base URL</label><input id="ai-base-url" name="baseUrl" class="input mono" value="${escapeHtml(settings.baseUrl || '')}" placeholder="https://your-provider.example/v1" required /><span class="field-hint">填写兼容 /chat/completions 的服务地址，不要包含具体的 chat/completions 路径。</span></div><div class="field full"><label for="ai-key">API Key</label><input id="ai-key" name="apiKey" type="password" class="input" value="${escapeHtml(settings.apiKey || '')}" placeholder="${settings.apiKey || settings.hasApiKey ? '已配置，留空保持不变' : '输入你的 API Key'}" autocomplete="new-password" /><span class="field-hint">密钥保存在本地状态中。使用无鉴权的本地服务时可以不填。</span></div><div class="notice info full">${icon('info')}<div>发送消息时，Electron 后端会直接请求所配置的地址。当前主机上下文只包含名称、协议、地址、用户名和备注，不包含密码或私钥。</div></div></form>`,
    buttons: [{ label: '取消', action: 'cancel', variant: 'ghost' }, { label: '保存设置', action: 'save', variant: 'primary', icon: 'save' }],
    async onAction(action, _element, _event, close, modal) {
      if (action !== 'save') return;
      const form = modal.querySelector('#ai-settings-form');
      if (!form.reportValidity()) return;
      const data = new FormData(form);
      const payload = { model: String(data.get('model') || '').trim(), baseUrl: String(data.get('baseUrl') || '').trim().replace(/\/+$/, ''), temperature: Math.max(0, Math.min(2, Number(data.get('temperature')) || 0)), apiKey: String(data.get('apiKey') || '') || settings.apiKey || '' };
      try { new URL(payload.baseUrl); } catch { throw new Error('请输入有效的 Base URL。'); }
      await commit({ settings: { ...app.state.settings, ai: payload } }, 'AI 接口设置已保存。'); close(true); await renderCurrent();
    },
    onMount(modal) { modal.querySelector('#ai-settings-form').addEventListener('submit', (event) => { event.preventDefault(); modal.querySelector('[data-modal-action="save"]').click(); }); },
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
  conversation.messages.push({ role: 'assistant', content: '', pending: true });
  conversation.updatedAt = new Date().toISOString();
  if (conversation.title === '新对话') conversation.title = content.slice(0, 22);
  const context = app.ui.chatContext ? currentHostContext() : null;
  const messages = [];
  if (context) messages.push({ role: 'system', content: `当前 SSH 主机上下文（不含凭证）：${JSON.stringify(context)}。回答可结合此信息，但不要臆造未提供的主机状态。` });
  messages.push(...conversation.messages.filter((message) => !message.pending).map(({ role, content: value }) => ({ role, content: value })));
  const assistantMessage = conversation.messages[conversation.messages.length - 1];
  const generation = (app.ui.aiGeneration || 0) + 1;
  app.ui.aiGeneration = generation; app.ui.aiBusy = true; app.ui.aiDraft = '';
  await renderCurrent();
  try {
    const result = assertOk(await api('aiChat', messages, { ai: { ...settings } }));
    if (generation !== app.ui.aiGeneration || app.ui.aiStopped === generation) return;
    const reply = result.reply || result.content || result.text || result.message?.content || result.message || result.choices?.[0]?.message?.content;
    assistantMessage.content = typeof reply === 'string' ? reply : reply ? JSON.stringify(reply, null, 2) : '接口没有返回文本内容。';
    assistantMessage.pending = false;
  } catch (error) {
    if (generation !== app.ui.aiGeneration || app.ui.aiStopped === generation) return;
    assistantMessage.content = `请求失败：${errorMessage(error)}\n\n请检查 Base URL、模型名称、API Key 和网络连接。`;
    assistantMessage.pending = false; assistantMessage.error = true;
    ui.toast(`AI 请求失败：${errorMessage(error)}`, 'error');
  } finally {
    if (generation === app.ui.aiGeneration) { app.ui.aiBusy = false; await renderCurrent(); }
  }
}

function newConversation() {
  if (app.ui.aiBusy) { ui.toast('请先停止当前请求。', 'warning'); return; }
  const now = new Date().toISOString();
  const conversation = { id: crypto.randomUUID(), title: '新对话', createdAt: now, updatedAt: now, messages: [] };
  app.ui.conversations.unshift(conversation); app.ui.activeConversationId = conversation.id; app.ui.aiDraft = ''; renderCurrent();
}

export const actions = {
  'ai-settings': openAISettings,
  'new-ai-chat': newConversation,
  'select-ai-chat'(element) { if (app.ui.aiBusy) { ui.toast('请先停止当前请求。', 'warning'); return; } app.ui.activeConversationId = element.dataset.id; app.ui.aiDraft = ''; renderCurrent(); },
  'ai-send': sendMessage,
  'ai-stop'() { app.ui.aiStopped = app.ui.aiGeneration; app.ui.aiBusy = false; const conversation = activeConversation(); const pending = conversation?.messages.at(-1); if (pending?.pending) { pending.pending = false; pending.content = '已停止等待响应。已发送的请求可能仍会在后端完成。'; } renderCurrent(); ui.toast('已停止等待 AI 响应。', 'warning'); },
  'ai-suggestion'(element) { app.ui.aiDraft = element.dataset.text; renderCurrent(); setTimeout(() => document.querySelector('[data-ai-input]')?.focus(), 20); },
  async 'clear-ai-chat'() { const conversation = activeConversation(); if (!conversation) return; if (!await ui.confirm('清空当前对话', '当前会话中的所有消息将被清空。', { danger: true, confirmLabel: '清空' })) return; conversation.messages = []; conversation.title = '新对话'; conversation.updatedAt = new Date().toISOString(); renderCurrent(); },
  async 'delete-ai-chat'() { if (app.ui.aiBusy) throw new Error('请先停止当前请求。'); if (!await ui.confirm('删除当前会话', '此操作会删除当前会话及其消息。', { danger: true, confirmLabel: '删除会话' })) return; app.ui.conversations = app.ui.conversations.filter((item) => item.id !== app.ui.activeConversationId); app.ui.activeConversationId = app.ui.conversations[0]?.id || ''; ensureConversation(); renderCurrent(); },
};

export const inputs = {
  'ai-input'(element) { app.ui.aiDraft = element.value; },
};

export const changes = {
  'ai-context'(element) { app.ui.chatContext = element.checked; renderCurrent({ secondary: false, topbar: false, scrollTop: document.getElementById('main-content').scrollTop }); },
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
