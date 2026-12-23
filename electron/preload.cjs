'use strict';

const { contextBridge, ipcRenderer } = require('electron');

const methodNames = [
  'getState',
  'saveState',
  'selectFile',
  'saveFile',
  'exportJson',
  'importJson',
  'exportSync',
  'importSync',
  'openPath',
  'zipArchive',
  'extractArchive',
  'appGetVersion',
  'sshConnect',
  'sshWrite',
  'sshResize',
  'sshDisconnect',
  'sshExecute',
  'sshCurrentPath',
  'sshResolveHostKey',
  'sshForward',
  'sshUnforward',
  'sftpList',
  'sftpMkdir',
  'sftpRemove',
  'sftpRename',
  'sftpChmod',
  'sftpUpload',
  'sftpDownload',
  'sftpCancel',
  'monitorCollect',
  'monitorProcesses',
  'monitorKill',
  'sqlConnect',
  'sqlExecute',
  'sqlDisconnect',
  'serialList',
  'serialConnect',
  'serialWrite',
  'serialDisconnect',
  'telnetConnect',
  'telnetWrite',
  'telnetDisconnect',
  'rdpLaunch',
  'vncConnect',
  'vncDisconnect',
  'aiChat',
  'aiAbort',
  'mcpListTools',
  'getMcpStatus',
  'sessionStartLog',
  'sessionStopLog',
  'getSessionHistory',
  'zmodemSend',
  'zmodemAccept',
  'zmodemReject'
];

if (process.env.SHELLSCOPE_TEST === '1') methodNames.push('testSetDialogs', 'testQuit');

const api = {};

for (const name of methodNames) {
  api[name] = (...args) => ipcRenderer.invoke(`shellscope:${name}`, ...args).catch((error) => ({
    ok: false,
    error: typeof error?.message === 'string' ? error.message.slice(0, 600) : 'IPC invocation failed'
  }));
}

api.onEvent = (callback) => {
  if (typeof callback !== 'function') throw new TypeError('onEvent callback must be a function');
  const listener = (_ipcEvent, event, payload) => callback(event, payload);
  ipcRenderer.on('shellscope:event', listener);
  return () => ipcRenderer.removeListener('shellscope:event', listener);
};

contextBridge.exposeInMainWorld('shellscope', Object.freeze(api));
