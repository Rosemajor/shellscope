'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const {
  app,
  BrowserWindow,
  Menu,
  Tray,
  dialog,
  ipcMain,
  safeStorage,
  shell
} = require('electron');
const { AppError, PathGuard, absolutePath, array, bool, object, safeError, text } = require('./common.cjs');
const { Store } = require('./store.cjs');
const { SessionManager } = require('./sessions.cjs');
const { SQLManager } = require('./sql.cjs');
const { SyncManager } = require('./sync.cjs');
const { ArchiveManager } = require('./archives.cjs');
const { VNCManager } = require('./vnc.cjs');
const { aiChat } = require('./ai.cjs');
const { MCPManager, ShellScopeMcpServer, createBuiltinTools } = require('./mcp.cjs');

app.setName('ShellScope');

const indexPath = path.join(__dirname, '..', 'src', 'index.html');
const indexUrl = pathToFileURL(indexPath).href;
let mainWindow = null;
let tray = null;
let store = null;
let sessions = null;
let sql = null;
let sync = null;
let archives = null;
let vnc = null;
let mcpClients = null;
let mcpServer = null;
const aiRequests = new Map();
let paths = null;
let shuttingDown = false;
const testDialogs = { openPath: '', savePath: '' };

if (process.env.SHELLSCOPE_USER_DATA !== undefined) {
  const customUserData = process.env.SHELLSCOPE_USER_DATA;
  if (!path.isAbsolute(customUserData)) {
    console.error('[ShellScope] SHELLSCOPE_USER_DATA must be an absolute path');
    app.exit(1);
  } else {
    app.setPath('userData', path.resolve(customUserData));
  }
}

const singleInstanceLock = app.requestSingleInstanceLock();
if (!singleInstanceLock) app.quit();

function emit(event, payload) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.webContents.send('shellscope:event', event, payload);
}

function normalizeFilters(value) {
  if (value === undefined) return [];
  array(value, 'filters', { min: 0, max: 30 });
  return value.map((filter, index) => {
    object(filter, `filters[${index}]`, 16 * 1024);
    const name = text(filter.name || 'Files', `filters[${index}].name`, { min: 1, max: 100, allowEmpty: false });
    const extensions = array(filter.extensions || [], `filters[${index}].extensions`, { min: 0, max: 50 }).map((extension) => {
      const item = text(extension, 'file extension', { min: 1, max: 32, allowEmpty: false }).replace(/^\*\./, '').replace(/^\./, '');
      if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(item)) throw new AppError('File extension contains invalid characters', 'INVALID_ARGUMENT');
      return item;
    });
    return { name, extensions };
  });
}

function dialogParent() {
  if (!mainWindow || mainWindow.isDestroyed()) throw new AppError('Application window is not available', 'WINDOW_NOT_AVAILABLE');
  return mainWindow;
}

async function selectFile(filters) {
  const normalized = normalizeFilters(filters);
  if (process.env.SHELLSCOPE_TEST === '1' && testDialogs.openPath) {
    await paths.grant(testDialogs.openPath, 'file');
    return { canceled: false, filePaths: [testDialogs.openPath] };
  }
  const result = await dialog.showOpenDialog(dialogParent(), { title: '选择文件', properties: ['openFile'], filters: normalized });
  for (const file of result.filePaths) await paths.grant(file, 'file');
  return { canceled: result.canceled, filePaths: result.filePaths };
}

function safeDefaultName(value) {
  const name = text(value || 'shellscope-file', 'defaultName', { min: 1, max: 200, allowEmpty: false });
  if (name !== path.win32.basename(name) || /[<>:"/\\|?*\x00-\x1f]/.test(name) || /[. ]$/.test(name)) {
    throw new AppError('defaultName must be a filename without path separators', 'INVALID_ARGUMENT');
  }
  return name;
}

async function selectSave(defaultName, filters) {
  const name = safeDefaultName(defaultName);
  const normalized = normalizeFilters(filters);
  if (process.env.SHELLSCOPE_TEST === '1' && testDialogs.savePath) {
    await paths.grant(testDialogs.savePath, 'file');
    return testDialogs.savePath;
  }
  const result = await dialog.showSaveDialog(dialogParent(), { title: '保存文件', defaultPath: name, filters: normalized });
  if (!result.canceled && result.filePath) await paths.grant(result.filePath, 'file');
  return result.canceled ? null : result.filePath;
}

async function selectOpen(defaultName, filters) {
  const result = await dialog.showOpenDialog(dialogParent(), { title: '选择文件', properties: ['openFile'], filters: normalizeFilters(filters), defaultPath: defaultName ? safeDefaultName(defaultName) : undefined });
  if (result.canceled || !result.filePaths[0]) return null;
  await paths.grant(result.filePaths[0], 'file');
  return result.filePaths[0];
}

function trustedSender(event) {
  if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) return false;
  if (event.senderFrame !== mainWindow.webContents.mainFrame) return false;
  try {
    const current = new URL(event.sender.getURL());
    const expected = new URL(indexUrl);
    return current.protocol === expected.protocol && current.pathname === expected.pathname && current.search === expected.search;
  } catch {
    return false;
  }
}

async function applyMcpServer() {
  if (!mcpServer) return null;
  try {
    const status = await mcpServer.apply(store.get().settings.mcp?.server || {});
    if (status.error) console.error('[ShellScope] MCP server:', status.error);
    return status;
  } catch (error) {
    console.error('[ShellScope] MCP server failed:', safeError(error, store?.secretValues() || []).error);
    return mcpServer.status();
  }
}

async function aiChatRequest(messages, settings, options) {
  const rawOptions = options && typeof options === 'object' && !Array.isArray(options) ? options : {};
  const requestId = rawOptions.requestId === undefined
    ? `ai-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
    : text(rawOptions.requestId, 'requestId', { min: 1, max: 128, allowEmpty: false });
  if (aiRequests.has(requestId)) throw new AppError('Duplicate AI request id', 'INVALID_ARGUMENT');
  const controller = new AbortController();
  aiRequests.set(requestId, controller);
  try {
    let tools = [];
    let toolRunner;
    const warnings = [];
    if (rawOptions.useTools === true) {
      const current = store.get();
      const runners = new Map();
      if (current.settings.ai?.enableBuiltinTools !== false) {
        const builtin = createBuiltinTools({ store, sessions });
        tools = tools.concat(builtin.tools);
        for (const [name, runner] of builtin.runners) runners.set(name, runner);
      }
      const resolved = await mcpClients.resolveTools(current.settings.mcp?.servers || []);
      tools = tools.concat(resolved.openaiTools);
      for (const [name, runner] of resolved.runners) runners.set(name, runner);
      warnings.push(...resolved.warnings);
      toolRunner = async (name, args, meta) => {
        const runner = runners.get(name);
        if (!runner) throw new AppError(`Unknown tool: ${name}`, 'TOOL_NOT_FOUND');
        return runner(args, meta);
      };
    }
    const result = await aiChat(messages, settings, {
      tools,
      toolRunner,
      maxRounds: rawOptions.maxRounds,
      signal: controller.signal,
      onDelta: (delta) => emit('ai:delta', { requestId, delta }),
      onTool: (toolEvent) => emit('ai:tool', { requestId, ...toolEvent })
    });
    return { requestId, ...result, ...(warnings.length ? { warnings } : {}) };
  } catch (error) {
    if (controller.signal.aborted) throw new AppError('AI request stopped', 'AI_ABORTED');
    throw error;
  } finally {
    aiRequests.delete(requestId);
  }
}

function registerIpc() {
  const handlers = {
    getState: () => store.getState(),
    saveState: async (patch) => {
      const state = await store.saveState(patch);
      if (patch && patch.settings && patch.settings.mcp !== undefined) {
        if (patch.settings.mcp.servers !== undefined) await mcpClients.closeAll();
        await applyMcpServer();
      }
      return state;
    },
    vncConnect: (hostId) => vnc.connect(hostId),
    vncDisconnect: (sessionId) => vnc.disconnect(sessionId),
    selectFile: (filters) => selectFile(filters),
    saveFile: (defaultName) => selectSave(defaultName),
    exportJson: () => sync.exportJson(),
    importJson: (file) => sync.importJson(file),
    exportSync: (password, includeSecrets) => sync.exportSync(password, includeSecrets),
    importSync: (file, password) => sync.importSync(file, password),
    openPath: async (file) => {
      const local = await paths.existingFileOrDirectory(file);
      const error = await shell.openPath(local);
      if (error) throw new AppError(`Unable to open path: ${error}`, 'OPEN_PATH_FAILED');
      return { path: local, opened: true };
    },
    zipArchive: (inputPaths, out) => archives.zipArchive(inputPaths, out),
    extractArchive: (file, out) => archives.extractArchive(file, out),
    appGetVersion: () => app.getVersion(),
    sshConnect: (hostId, options) => sessions.sshConnect(hostId, options),
    sshWrite: (sessionId, data) => sessions.sshWrite(sessionId, data),
    sshResize: (sessionId, cols, rows) => sessions.sshResize(sessionId, cols, rows),
    sshDisconnect: (sessionId) => sessions.sshDisconnect(sessionId),
    sshExecute: (hostId, command, timeoutMs) => sessions.sshExecute(hostId, command, timeoutMs),
    sshCurrentPath: (sessionId) => sessions.sshCurrentPath(sessionId),
    sshResolveHostKey: (requestId, accept) => sessions.sshResolveHostKey(requestId, accept),
    sshForward: (sessionId, config) => sessions.sshForward(sessionId, config),
    sshUnforward: (forwardId) => sessions.sshUnforward(forwardId),
    sftpList: (sessionId, filePath) => sessions.sftpList(sessionId, filePath),
    sftpMkdir: (sessionId, filePath) => sessions.sftpMkdir(sessionId, filePath),
    sftpRemove: (sessionId, filePath, isDir) => sessions.sftpRemove(sessionId, filePath, isDir),
    sftpRename: (sessionId, oldPath, newPath) => sessions.sftpRename(sessionId, oldPath, newPath),
    sftpChmod: (sessionId, filePath, mode) => sessions.sftpChmod(sessionId, filePath, mode),
    sftpUpload: (sessionId, localPath, remotePath) => sessions.sftpUpload(sessionId, localPath, remotePath),
    sftpDownload: (sessionId, remotePath, localPath) => sessions.sftpDownload(sessionId, remotePath, localPath),
    sftpCancel: (transferId) => sessions.sftpCancel(transferId),
    monitorCollect: (sessionId) => sessions.monitorCollect(sessionId),
    monitorProcesses: (sessionId, options) => sessions.monitorProcesses(sessionId, options),
    monitorKill: (sessionId, pid) => sessions.monitorKill(sessionId, pid),
    sqlConnect: (connectionId) => sql.sqlConnect(connectionId),
    sqlExecute: (connectionId, query, options) => sql.sqlExecute(connectionId, query, options),
    sqlDisconnect: (connectionId) => sql.sqlDisconnect(connectionId),
    serialList: () => sessions.serialList(),
    serialConnect: (config) => sessions.serialConnect(config),
    serialWrite: (sessionId, data) => sessions.serialWrite(sessionId, data),
    serialDisconnect: (sessionId) => sessions.serialDisconnect(sessionId),
    telnetConnect: (config) => sessions.telnetConnect(config),
    telnetWrite: (sessionId, data) => sessions.telnetWrite(sessionId, data),
    telnetDisconnect: (sessionId) => sessions.telnetDisconnect(sessionId),
    rdpLaunch: (host) => sessions.rdpLaunch(host),
    aiChat: (messages, settings, options) => aiChatRequest(messages, settings, options),
    aiAbort: (requestId) => {
      const id = text(requestId, 'requestId', { min: 1, max: 128, allowEmpty: false });
      const controller = aiRequests.get(id);
      if (!controller) return { aborted: false };
      controller.abort();
      return { aborted: true };
    },
    mcpListTools: async (server) => ({ tools: await mcpClients.listTools(server) }),
    getMcpStatus: () => mcpServer.status(),
    sessionStartLog: (sessionId) => sessions.sessionStartLog(sessionId),
    sessionStopLog: (sessionId) => sessions.sessionStopLog(sessionId),
    getSessionHistory: () => sessions.getSessionHistory(),
    zmodemSend: (sessionId, localPath) => sessions.zmodemSend(sessionId, localPath),
    zmodemAccept: (sessionId, offerId, localPath) => sessions.zmodemAccept(sessionId, offerId, localPath),
    zmodemReject: (sessionId, offerId) => sessions.zmodemReject(sessionId, offerId),
    ...(process.env.SHELLSCOPE_TEST === '1' ? {
      testQuit: () => { app.quit(); return { quitting: true }; },
      testSetDialogs: (value) => {
        object(value, 'testDialogs', 16 * 1024);
        testDialogs.openPath = value.openPath ? absolutePath(value.openPath, 'testDialogs.openPath') : '';
        testDialogs.savePath = value.savePath ? absolutePath(value.savePath, 'testDialogs.savePath') : '';
        return { openPath: testDialogs.openPath, savePath: testDialogs.savePath };
      }
    } : {})
  };
  for (const [name, handler] of Object.entries(handlers)) {
    ipcMain.handle(`shellscope:${name}`, async (event, ...args) => {
      if (!trustedSender(event)) return { ok: false, error: 'IPC request rejected: untrusted sender', code: 'IPC_DENIED' };
      try {
        return { ok: true, data: await handler(...args) };
      } catch (error) {
        return safeError(error, store?.secretValues() || []);
      }
    });
  }
}

function hardenWebContents(webContents) {
  webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  webContents.on('will-navigate', (event, url) => { if (url !== indexUrl) event.preventDefault(); });
  webContents.on('will-redirect', (event) => event.preventDefault());
  webContents.on('will-attach-webview', (event) => event.preventDefault());
  webContents.session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  webContents.session.setPermissionCheckHandler(() => false);
  webContents.session.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (_details, callback) => callback({ cancel: true }));
  webContents.session.webRequest.onBeforeRequest({ urls: ['ws://*/*', 'wss://*/*'] }, (details, callback) => {
    try {
      const url = new URL(details.url);
      callback({ cancel: url.protocol !== 'ws:' || !['127.0.0.1', 'localhost'].includes(url.hostname) });
    } catch { callback({ cancel: true }); }
  });
  webContents.session.webRequest.onHeadersReceived((details, callback) => {
    if (details.url.startsWith('file:')) {
      callback({
        responseHeaders: {
          ...details.responseHeaders,
          'Content-Security-Policy': ["default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self' ws://127.0.0.1:* ws://localhost:*; media-src 'self'; object-src 'none'; frame-src 'none'; base-uri 'none'; form-action 'none'"]
        }
      });
    } else callback({});
  });
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1100,
    minHeight: 700,
    title: 'ShellScope',
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#0b0f1e', symbolColor: '#dfe5ff' },
    backgroundColor: '#070a15',
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      nodeIntegrationInSubFrames: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
      experimentalFeatures: false,
      webviewTag: false
    }
  });
  hardenWebContents(mainWindow.webContents);
  mainWindow.webContents.on('render-process-grasped', (_event, details) => {
    console.error('[ShellScope] Renderer process crashed:', JSON.stringify(details));
  });
  mainWindow.webContents.on('preload-error', (_event, file, error) => {
    console.error('[ShellScope] Preload failed:', file, error?.message || error);
  });
  mainWindow.once('ready-to-show', () => mainWindow?.show());
  mainWindow.on('close', (event) => {
    if (shuttingDown) return;
    event.preventDefault();
    mainWindow?.hide();
    if (tray) {
      tray.displayBalloon({
        iconType: 'info',
        title: 'ShellScope',
        content: '程序已收起到系统托盘并继续运行，点击托盘图标可重新打开，右键托盘图标可退出。'
      });
    }
  });
  mainWindow.on('closed', () => { mainWindow = null; });
  mainWindow.loadFile(indexPath).catch((error) => {
    console.error('[ShellScope] Renderer load failed:', safeError(error).error);
    dialog.showErrorBox('ShellScope renderer error', safeError(error).error);
  });
}

function showMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    if (sessions) createWindow();
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function createTray() {
  if (tray) return;
  const iconPath = path.join(__dirname, '..', 'assets', 'icon.ico');
  tray = new Tray(iconPath);
  tray.setToolTip('ShellScope');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: '显示主窗口', click: () => showMainWindow() },
    { type: 'separator' },
    { label: '退出 ShellScope', click: () => app.quit() }
  ]));
  tray.on('click', () => showMainWindow());
  tray.on('double-click', () => showMainWindow());
}

app.on('second-instance', () => {
  showMainWindow();
});

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0 && sessions) createWindow();
});

app.on('before-quit', (event) => {
  if (shuttingDown) return;
  event.preventDefault();
  shuttingDown = true;
  (async () => {
    for (const controller of aiRequests.values()) { try { controller.abort(); } catch { /* ignore */ } }
    aiRequests.clear();
    try { await mcpServer?.stop(); } catch (error) { console.error('[ShellScope]', safeError(error, store?.secretValues()).error); }
    try { await mcpClients?.closeAll(); } catch (error) { console.error('[ShellScope]', safeError(error, store?.secretValues()).error); }
    try { await sessions?.closeAll(); } catch (error) { console.error('[ShellScope]', safeError(error, store?.secretValues()).error); }
    try { await sql?.closeAll(); } catch (error) { console.error('[ShellScope]', safeError(error, store?.secretValues()).error); }
    vnc?.closeAll();
    tray?.destroy();
    tray = null;
    mainWindow?.destroy();
    app.quit();
  })().catch((error) => {
    console.error('[ShellScope]', safeError(error, store?.secretValues()).error);
    app.exit(1);
  });
});

app.whenReady().then(async () => {
  if (!singleInstanceLock) return;
  try {
    if (!fs.existsSync(indexPath)) throw new AppError(`Local renderer entry is missing: ${indexPath}`, 'RENDERER_MISSING');
    const userData = app.getPath('userData');
    fs.mkdirSync(userData, { recursive: true, mode: 0o700 });
    paths = new PathGuard({ userData });
    store = new Store({ userData, safeStorage });
    sessions = new SessionManager({ store, userData, paths, emit });
    sql = new SQLManager({ store, paths });
    sync = new SyncManager({ store, userData, selectSave, selectOpen, paths });
    archives = new ArchiveManager({ paths });
    vnc = new VNCManager({ store, emit });
    mcpClients = new MCPManager();
    mcpServer = new ShellScopeMcpServer({ store, sessions });
    registerIpc();
    createTray();
    createWindow();
    await applyMcpServer();
  } catch (error) {
    console.error('[ShellScope]', safeError(error).error);
    dialog.showErrorBox('ShellScope startup failed', safeError(error).error);
    app.exit(1);
  }
}).catch((error) => {
  console.error('[ShellScope]', safeError(error).error);
  app.exit(1);
});
