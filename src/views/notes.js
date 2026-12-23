import { icon } from '../icons.js';
import {
  app, ui, commit, renderCurrent, escapeHtml, formatDate, actionHtml,
} from '../app.js';

function groupName(id) { return id ? app.state.noteGroups.find((group) => group.id === id)?.name || '未分组' : '未分组'; }
function selectedNote() { return app.state.notes.find((note) => note.id === app.ui.selectedNoteId) || null; }

function ensureSelection() {
  const notes = filteredNotes();
  if (!notes.some((note) => note.id === app.ui.selectedNoteId)) app.ui.selectedNoteId = notes[0]?.id || '';
}

export function header() {
  return { title: '笔记随记', subtitle: `${app.state.notes.length} 篇本地笔记`, actions: actionHtml('add-note', '+ 新建笔记', { variant: 'primary', icon: 'plus' }) };
}

export function secondary() {
  return `<div class="secondary-head"><span class="secondary-title">笔记分组</span><button class="btn btn-ghost btn-icon btn-sm" data-action="add-note-group" aria-label="新增笔记分组">${icon('plus', 15)}</button></div>
    <div class="side-section"><button class="side-item ${app.ui.noteGroup === 'all' ? 'active' : ''}" data-action="note-group" data-id="all">${icon('note')}<span class="side-name">全部笔记</span><span class="count">${app.state.notes.length}</span></button>${app.state.noteGroups.map((group) => `<button class="side-item indent ${app.ui.noteGroup === group.id ? 'active' : ''}" data-action="note-group" data-id="${escapeHtml(group.id)}">${icon('folder', 15)}<span class="side-name">${escapeHtml(group.name)}</span><span class="count">${app.state.notes.filter((note) => note.groupId === group.id).length}</span></button>`).join('')}<button class="side-item ${app.ui.noteGroup === 'none' ? 'active' : ''}" data-action="note-group" data-id="none">${icon('folder', 15)}<span class="side-name">未分组</span><span class="count">${app.state.notes.filter((note) => !note.groupId).length}</span></button></div>
    <div class="side-section"><button class="side-item" data-action="note-pinned-filter">${icon('pin')}<span class="side-name">置顶笔记</span><span class="count">${app.state.notes.filter((note) => note.pinned).length}</span></button><button class="side-item" data-action="manage-note-groups">${icon('folderPlus')}<span class="side-name">管理分组</span></button></div>
    <div class="sidebar-footer">${icon('lock', 13)} 笔记仅保存在本地。Markdown 预览不会执行 HTML 或脚本。</div>`;
}

function filteredNotes() {
  const query = app.ui.noteSearch.trim().toLowerCase();
  return app.state.notes.filter((note) => {
    if (app.ui.noteGroup === 'none' && note.groupId) return false;
    if (!['all', 'none', 'pinned'].includes(app.ui.noteGroup) && note.groupId !== app.ui.noteGroup) return false;
    if (app.ui.noteGroup === 'pinned' && !note.pinned) return false;
    return !query || `${note.title} ${note.content || ''}`.toLowerCase().includes(query);
  }).sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) || String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
}

function plainPreview(content) {
  return String(content || '').replace(/```[\s\S]*?```/g, ' ').replace(/[#>*_`~\[\]()]/g, '').replace(/\s+/g, ' ').trim();
}

function inlineMarkdown(value) {
  return escapeHtml(value)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/__([^_]+)__/g, '<strong>$1</strong>')
    .replace(/\*([^*]+)\*/g, '<em>$1</em>')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+|mailto:[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
}

export function renderMarkdown(source) {
  const text = String(source || '');
  const blocks = [];
  let working = text.replace(/```([^\n]*)\n?([\s\S]*?)```/g, (_match, language, code) => {
    const index = blocks.push(`<pre><code${language ? ` data-language="${escapeHtml(language.trim())}"` : ''}>${escapeHtml(code.replace(/\n$/, ''))}</code></pre>`) - 1;
    return `\n@@CODEBLOCK${index}@@\n`;
  });
  const lines = working.split(/\r?\n/);
  const output = [];
  let paragraph = [];
  let listType = '';
  let quote = [];
  const flushParagraph = () => { if (paragraph.length) { output.push(`<p>${inlineMarkdown(paragraph.join(' '))}</p>`); paragraph = []; } };
  const flushList = () => { if (listType) { output.push(`</${listType}>`); listType = ''; } };
  const flushQuote = () => { if (quote.length) { output.push(`<blockquote>${inlineMarkdown(quote.join(' '))}</blockquote>`); quote = []; } };
  for (const line of lines) {
    if (/^@@CODEBLOCK\d+@@$/.test(line.trim())) {
      flushParagraph(); flushList(); flushQuote();
      output.push(blocks[Number(line.trim().match(/\d+/)[0])] || ''); continue;
    }
    if (!line.trim()) { flushParagraph(); flushList(); flushQuote(); continue; }
    const heading = line.match(/^(#{1,6})\s+(.+)$/);
    if (heading) { flushParagraph(); flushList(); flushQuote(); const level = heading[1].length; output.push(`<h${level}>${inlineMarkdown(heading[2])}</h${level}>`); continue; }
    if (/^\s*([-*_])(?:\s*\1){2,}\s*$/.test(line)) { flushParagraph(); flushList(); flushQuote(); output.push('<hr>'); continue; }
    if (/^>\s?/.test(line)) { flushParagraph(); flushList(); quote.push(line.replace(/^>\s?/, '')); continue; }
    flushQuote();
    const unordered = line.match(/^\s*[-*+]\s+(.+)$/);
    const ordered = line.match(/^\s*\d+[.)]\s+(.+)$/);
    if (unordered || ordered) {
      flushParagraph();
      const type = unordered ? 'ul' : 'ol';
      if (listType !== type) { flushList(); output.push(`<${type}>`); listType = type; }
      output.push(`<li>${inlineMarkdown((unordered || ordered)[1])}</li>`); continue;
    }
    flushList(); paragraph.push(line.trim());
  }
  flushParagraph(); flushList(); flushQuote();
  return output.join('\n');
}

export function render() {
  ensureSelection();
  const notes = filteredNotes();
  const note = selectedNote();
  return `<div class="page"><div class="page-toolbar"><div class="toolbar-search">${icon('search', 15)}<input class="input input-sm" data-input="note-search" data-focus-key="note-search" value="${escapeHtml(app.ui.noteSearch)}" placeholder="搜索笔记标题或内容…" /></div><span class="spacer"></span><span class="filter-summary">${notes.length} 篇笔记</span><button class="btn btn-primary btn-sm" data-action="add-note">${icon('plus', 13)}新建笔记</button></div>
    ${app.state.notes.length ? `<div class="notes-layout"><aside class="notes-list-panel"><div class="notes-list">${notes.map((item) => `<button class="note-list-item ${item.id === note?.id ? 'active' : ''}" data-action="select-note" data-id="${escapeHtml(item.id)}"><div class="note-list-title">${item.pinned ? icon('pin', 12) : ''}<span class="truncate">${escapeHtml(item.title || '无标题笔记')}</span></div><div class="note-list-preview">${escapeHtml(plainPreview(item.content) || '空白笔记')}</div><div class="note-list-date">${escapeHtml(groupName(item.groupId))} · ${formatDate(item.updatedAt, true)}</div></button>`).join('') || '<div class="empty-state" style="min-height:200px"><p>没有匹配的笔记</p></div>'}</div></aside><section class="note-editor-panel">${note ? noteEditor(note) : '<div class="empty-state"><h3>选择一篇笔记</h3><p>从左侧列表选择，或新建一篇笔记。</p></div>'}</section></div>` : `<div class="empty-state"><div class="empty-icon">${icon('note', 26)}</div><h3>还没有笔记</h3><p>记录服务器配置、故障排查过程或操作结论。支持 Markdown 与纯文本。</p><button class="btn btn-primary" data-action="add-note">${icon('plus', 14)}新建笔记</button></div>`}</div>`;
}

function noteEditor(note) {
  const preview = app.ui.noteMode === 'preview';
  return `<div class="note-editor-toolbar"><input class="note-title-input" data-input="note-title" data-focus-key="note-title" value="${escapeHtml(note.title || '')}" placeholder="无标题笔记" aria-label="笔记标题" /><span class="badge">${escapeHtml(groupName(note.groupId))}</span>${app.ui.noteDirty ? '<span class="text-yellow" style="font-size:10px">未保存</span>' : '<span class="muted" style="font-size:10px">已保存</span>'}<div class="segmented"><button class="${!preview && note.format !== 'text' ? 'active' : ''}" data-action="note-mode" data-id="markdown" title="Markdown 编辑">${icon('code', 14)}</button><button class="${!preview && note.format === 'text' ? 'active' : ''}" data-action="note-mode" data-id="text" title="纯文本编辑">${icon('file', 14)}</button><button class="${preview ? 'active' : ''}" data-action="note-mode" data-id="preview" title="Markdown 预览">${icon('eye', 14)}</button></div><button class="btn btn-ghost btn-icon btn-sm ${note.pinned ? 'text-yellow' : ''}" data-action="pin-note" aria-label="${note.pinned ? '取消置顶' : '置顶'}">${icon('pin', 15)}</button><button class="btn btn-primary btn-sm" data-action="save-note">${icon('save', 13)}保存</button><button class="btn btn-ghost btn-icon btn-sm" data-action="delete-note" aria-label="删除笔记">${icon('trash', 15)}</button></div>
    ${preview ? `<div class="markdown-preview">${renderMarkdown(note.content) || '<p class="muted">暂无内容</p>'}</div>` : `<textarea class="note-editor" data-input="note-content" data-focus-key="note-content" spellcheck="false" placeholder="${note.format === 'text' ? '开始记录…' : '# 标题\\n\\n使用 Markdown 记录内容…'}">${escapeHtml(note.content || '')}</textarea>`}
    <div class="note-statusbar"><span>${note.content?.length || 0} 字符</span><span>最近更新：${formatDate(note.updatedAt, true)}</span><span class="spacer"></span><span>${note.format === 'text' ? '纯文本' : 'Markdown'}</span></div>`;
}

async function addNote() {
  const note = { id: crypto.randomUUID(), title: '无标题笔记', content: '', groupId: ['all', 'none', 'pinned'].includes(app.ui.noteGroup) ? '' : app.ui.noteGroup, format: 'markdown', pinned: false, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
  await commit({ notes: [note, ...app.state.notes] }, '笔记已创建。');
  app.ui.selectedNoteId = note.id; app.ui.noteDirty = false; app.ui.noteMode = 'markdown'; await renderCurrent();
}

async function saveNote() {
  const note = selectedNote();
  if (!note) return;
  note.updatedAt = new Date().toISOString();
  await commit({ notes: app.state.notes.map((item) => item.id === note.id ? { ...note } : item) }, '笔记已保存。');
  app.ui.noteDirty = false; await renderCurrent();
}

async function addNoteGroup() {
  const name = await ui.prompt('新增笔记分组', '分组名称', '');
  if (!name) return;
  await commit({ noteGroups: [...app.state.noteGroups, { id: crypto.randomUUID(), name }] }, '笔记分组已创建。'); renderCurrent();
}

function manageNoteGroups() {
  ui.modal({
    title: '管理笔记分组', subtitle: '删除分组后，笔记会移动到“未分组”。', size: 'narrow',
    content: `<div>${app.state.noteGroups.map((group) => `<div class="group-manager-row"><span class="grow">${escapeHtml(group.name)}</span><span class="muted">${app.state.notes.filter((note) => note.groupId === group.id).length}</span><button class="btn btn-ghost btn-icon btn-sm" data-modal-action="delete" data-id="${escapeHtml(group.id)}" aria-label="删除分组">${icon('trash', 14)}</button></div>`).join('') || '<div class="empty-state" style="min-height:120px"><p>尚未创建分组</p></div>'}<button class="btn btn-primary btn-sm" data-modal-action="add">${icon('plus', 13)}新增分组</button></div>`,
    buttons: [{ label: '关闭', action: 'close', variant: 'ghost' }],
    async onAction(action, element, _event, close) {
      if (action === 'add') { const name = await ui.prompt('新增笔记分组', '分组名称', ''); if (name) { await commit({ noteGroups: [...app.state.noteGroups, { id: crypto.randomUUID(), name }] }, '分组已创建。'); close(); manageNoteGroups(); } return; }
      if (action === 'delete') { if (!await ui.confirm('删除分组', '笔记会保留在“未分组”中。', { danger: true, confirmLabel: '删除分组' })) return; await commit({ noteGroups: app.state.noteGroups.filter((group) => group.id !== element.dataset.id), notes: app.state.notes.map((note) => note.groupId === element.dataset.id ? { ...note, groupId: '' } : note) }, '分组已删除。'); close(); manageNoteGroups(); }
    },
  });
}

export const actions = {
  'add-note': addNote,
  'save-note': saveNote,
  async 'select-note'(element) { if (app.ui.noteDirty && !await ui.confirm('放弃未保存修改', '当前笔记有未保存修改，仍要切换吗？', { danger: true, confirmLabel: '放弃修改' })) return; app.ui.selectedNoteId = element.dataset.id; app.ui.noteDirty = false; renderCurrent({ secondary: false, topbar: false, scrollTop: document.getElementById('main-content').scrollTop }); },
  'note-group'(element) { app.ui.noteGroup = element.dataset.id; renderCurrent(); },
  'note-pinned-filter'() { app.ui.noteGroup = 'pinned'; renderCurrent(); },
  'note-mode'(element) { app.ui.noteMode = element.dataset.id; if (element.dataset.id !== 'preview') { const note = selectedNote(); if (note) note.format = element.dataset.id; app.ui.noteDirty = true; } renderCurrent({ secondary: false, topbar: false, scrollTop: document.getElementById('main-content').scrollTop }); },
  async 'pin-note'() { const note = selectedNote(); if (!note) return; await commit({ notes: app.state.notes.map((item) => item.id === note.id ? { ...item, pinned: !item.pinned, updatedAt: new Date().toISOString() } : item) }, note.pinned ? '已取消置顶。' : '笔记已置顶。'); await renderCurrent(); },
  async 'delete-note'() { const note = selectedNote(); if (!note) return; if (!await ui.confirm('删除笔记', `确定删除“${note.title || '无标题笔记'}”？此操作无法撤销。`, { danger: true, confirmLabel: '删除笔记' })) return; await commit({ notes: app.state.notes.filter((item) => item.id !== note.id) }, '笔记已删除。'); app.ui.selectedNoteId = ''; app.ui.noteDirty = false; await renderCurrent(); },
  'add-note-group': addNoteGroup,
  'manage-note-groups': manageNoteGroups,
};

export const inputs = {
  'note-search'(element) { app.ui.noteSearch = element.value; return renderCurrent({ secondary: false, topbar: false, scrollTop: document.getElementById('main-content').scrollTop }); },
  'note-title'(element) { const note = selectedNote(); if (note) { note.title = element.value; app.ui.noteDirty = true; } },
  'note-content'(element) { const note = selectedNote(); if (note) { note.content = element.value; app.ui.noteDirty = true; } },
};
