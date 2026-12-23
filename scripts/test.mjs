import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import http from 'node:http';
import { chromium } from 'playwright-core';
import { startFixtureSsh } from './fixture-ssh.mjs';
import { startFixtureVnc } from './fixture-vnc.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const project = path.resolve(__dirname, '..');
const artifacts = path.join(project, 'test-artifacts');
fs.mkdirSync(artifacts, { recursive: true });
const runDir = fs.mkdtempSync(path.join(artifacts, 'run-'));
const userData = path.join(runDir, 'user-data');
const report = { startedAt: new Date().toISOString(), runDir, checks: [], consoleErrors: [], pageErrors: [], mainLogs: [] };
let app;
let fixture;
let vncFixture;
let browser;
let child;

async function record(name, fn, timeout = 30000) {
  let timer;
  try {
    await Promise.race([
      Promise.resolve().then(fn),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${name} timed out after ${timeout}ms`)), timeout); })
    ]);
    report.checks.push({ name, ok: true });
    console.log(`PASS ${name}`);
  } catch (error) {
    const step = report.activeStep ? `\nStep: ${report.activeStep}` : '';
    report.checks.push({ name, ok: false, error: (error.stack || String(error)) + step });
    console.error(`FAIL ${name}: ${error.message}${step}`);
  } finally {
    clearTimeout(timer);
    report.activeStep = '';
  }
}

async function stopApp() {
  const closingBrowser = browser;
  const closingApp = app;
  const stoppingChild = child;
  browser = null;
  app = null;
  if (closingApp && !closingApp.isClosed()) {
    await closingApp.evaluate(() => window.shellscope?.testQuit?.()).catch(() => {});
  }
  if (stoppingChild?.pid && stoppingChild.exitCode === null && stoppingChild.signalCode === null) {
    let timer;
    try {
      await Promise.race([
        new Promise((resolve) => stoppingChild.once('exit', resolve)),
        new Promise((resolve) => { timer = setTimeout(resolve, 5000); }),
      ]);
    } finally { clearTimeout(timer); }
    if (stoppingChild.exitCode === null && stoppingChild.signalCode === null) {
      await new Promise((resolve) => {
        const killer = spawn('taskkill', ['/PID', String(stoppingChild.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
        killer.on('error', () => { stoppingChild.kill(); resolve(); });
        killer.on('exit', () => resolve());
      });
    }
  }
  if (closingBrowser) {
    let timer;
    try {
      await Promise.race([
        closingBrowser.close().catch(() => {}),
        new Promise((resolve) => { timer = setTimeout(resolve, 1500); }),
      ]);
    } finally { clearTimeout(timer); }
  }
  child = null;
}

async function launch() {
  const port = 41000 + Math.floor(Math.random() * 1000);
  const packagedExecutable = process.env.SHELLSCOPE_TEST_EXECUTABLE || '';
  const executable = packagedExecutable || path.join(project, 'node_modules', 'electron', 'dist', 'electron.exe');
  const appArgument = packagedExecutable ? '' : '.';
  const command = `"${executable}" ${appArgument} --inspect=0 --remote-debugging-port=${port} --remote-allow-origins=* --disable-gpu --enable-logging`;
  child = spawn(command, [], {
    cwd: project,
    shell: true,
    env: { ...process.env, SHELLSCOPE_TEST: '1', SHELLSCOPE_USER_DATA: userData },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let devtoolsPort = 0;
  let logBuffer = '';
  const onLog = (chunk) => {
    const text = chunk.toString();
    report.mainLogs.push(text);
    logBuffer += text;
    if (!devtoolsPort) {
      const match = logBuffer.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//);
      if (match) devtoolsPort = Number(match[1]);
    }
  };
  child.stdout.on('data', onLog);
  child.stderr.on('data', onLog);
  const portDeadline = Date.now() + 25000;
  while (!devtoolsPort && Date.now() < portDeadline) await new Promise((resolve) => setTimeout(resolve, 100));
  if (!devtoolsPort) throw new Error(`Electron 未输出 DevTools 监听端口。\n${report.mainLogs.join('')}`);
  const endpoint = await new Promise((resolve, reject) => {
    const deadline = Date.now() + 20000;
    function retry() {
      if (Date.now() >= deadline) reject(new Error(`Electron DevTools endpoint unavailable. Logs:\n${report.mainLogs.join('')}`));
      else setTimeout(probe, 150);
    }
    function probe() {
      const request = http.get({ host: '127.0.0.1', port: devtoolsPort, path: '/json/version', agent: false, headers: { Connection: 'close' } }, (response) => {
        let body = '';
        response.on('data', (chunk) => { body += chunk; });
        response.on('end', () => {
          try { resolve(JSON.parse(body).webSocketDebuggerUrl); } catch { retry(); }
        });
      });
      request.setTimeout(1500, () => request.destroy(new Error('probe timeout')));
      request.on('error', retry);
    }
    probe();
  });
  let lastError;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      browser = await chromium.connectOverCDP(endpoint, { timeout: 30000 });
      break;
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
  if (!browser) throw lastError;
  const context = browser.contexts()[0];
  const page = context.pages()[0] || await context.waitForEvent('page');
  app = page;
  page.setDefaultTimeout(20000);
  page.setDefaultNavigationTimeout(20000);
  const viewport = (process.env.SHELLSCOPE_TEST_VIEWPORT || '').match(/^(\d+)x(\d+)$/);
  if (viewport) await page.setViewportSize({ width: Number(viewport[1]), height: Number(viewport[2]) });
  page.on('console', (message) => {
    if (message.type() === 'error') report.consoleErrors.push(message.text());
    if (message.type() === 'warning' && /websocket|csp|vnc|security|connect/i.test(message.text())) console.log('BROWSER_WARNING', message.text());
  });
  page.on('pageerror', (error) => report.pageErrors.push(error.stack || String(error)));
  await page.waitForLoadState('domcontentloaded');
  try {
    await page.getByTestId('nav-hosts').waitFor({ timeout: 15000 });
  } catch (error) {
    await page.screenshot({ path: path.join(runDir, `startup-failure-${Date.now()}.png`) }).catch(() => {});
    report.startupHtml = await page.content().catch(() => '');
    throw error;
  }
  return page;
}

async function invoke(page, method, ...args) {
  return page.evaluate(async ({ method, args }) => {
    const response = await window.shellscope[method](...args);
    if (!response?.ok) throw new Error(response?.error || `${method} failed`);
    return response.data;
  }, { method, args });
}

async function mockDialogs(page, { openPath = '', savePath = '' } = {}) {
  await invoke(page, 'testSetDialogs', { openPath, savePath });
  if (openPath) await invoke(page, 'selectFile', [{ name: 'All files', extensions: [] }]);
  if (savePath) await invoke(page, 'saveFile', path.basename(savePath));
}

async function addHost(page, host) {
  await page.getByTestId('add-host').click();
  await page.getByTestId('host-modal').waitFor();
  if (host.protocol && host.protocol !== 'SSH') await page.getByTestId('host-modal').locator('[data-host-protocol]').selectOption(host.protocol);
  await page.getByTestId('host-name').fill(host.name);
  await page.getByTestId('host-address').fill(host.host);
  const port = page.getByTestId('host-port');
  if (await port.count()) await port.fill(String(host.port));
  const username = page.getByTestId('host-username');
  if (await username.count()) await username.fill(host.username);
  const password = page.getByTestId('host-password');
  if (await password.count()) await password.fill(host.password);
  await page.getByTestId('host-save').click();
  try {
    await page.getByTestId('host-modal').waitFor({ state: 'hidden', timeout: 15000 });
  } catch (error) {
    await page.screenshot({ path: path.join(runDir, 'host-save-failure.png') }).catch(() => {});
    report.hostSaveDiagnostic = {
      modalText: await page.getByTestId('host-modal').innerText().catch(() => ''),
      toasts: await page.locator('.toast-message').allTextContents().catch(() => []),
      state: await invoke(page, 'getState').catch(() => null),
    };
    throw error;
  }
}

async function main() {
  fixture = await startFixtureSsh();
  vncFixture = await startFixtureVnc();
  report.fixture = { port: fixture.port, root: fixture.root };
  report.vncFixture = { port: vncFixture.port };
  let page = await launch();

  await record('应用启动与主导航', async () => {
    assert.equal(await page.title(), 'ShellScope');
    for (const id of ['nav-hosts', 'nav-terminal', 'nav-commands', 'nav-sql', 'nav-notes', 'nav-ai', 'nav-settings']) {
      await page.getByTestId(id).waitFor();
    }
    assert.equal(await page.locator('#topbar').evaluate((element) => getComputedStyle(element).webkitAppRegion), 'drag');
    const topbarButton = page.locator('#topbar button').first();
    if (await topbarButton.count()) assert.equal(await topbarButton.evaluate((element) => getComputedStyle(element).webkitAppRegion), 'no-drag');
    assert.equal(await page.locator('#secondary').evaluate((element) => getComputedStyle(element).visibility), 'hidden');
    await page.getByTestId('context-toggle').click();
    await page.waitForFunction(() => getComputedStyle(document.querySelector('#secondary')).visibility === 'visible');
    await page.getByTestId('context-toggle').click();
    await page.waitForFunction(() => getComputedStyle(document.querySelector('#secondary')).visibility === 'hidden');
    await page.screenshot({ path: path.join(runDir, 'hosts.png') });
  });

  await record('初始状态与秘密脱敏', async () => {
    const state = await invoke(page, 'getState');
    assert.ok(state.hosts.length >= 8);
    assert.ok(state.groups.length >= 1);
    assert.ok(state.tags.length >= 5);
    assert.ok(!JSON.stringify(state).includes('fixture-pass'));
    assert.ok(state.hosts.every((host) => !Object.hasOwn(host, 'password') && !Object.hasOwn(host, 'privateKey')));
  });

  const host = { name: 'Regression SSH', host: '127.0.0.1', port: fixture.port, username: 'tester', password: 'fixture-pass' };
  await record('新增主机表单', async () => addHost(page, host));

  await record('搜索与隐私模式', async () => {
    await page.getByTestId('host-search').fill('Regression');
    await page.getByTestId('host-card').filter({ hasText: 'Regression SSH' }).waitFor();
    await page.getByTestId('host-search').fill('');
    const privacy = page.locator('[data-action="toggle-privacy"]');
    if (await privacy.count()) {
      await privacy.click();
      const cardText = await page.getByTestId('host-card').filter({ hasText: 'Regression SSH' }).innerText();
      assert.ok(!cardText.includes('127.0.0.1'));
      await privacy.click();
    }
  });

  let sessionId;
  let mcpPort = 0;
  await record('SSH 主机密钥确认与终端连接', async () => {
    await page.evaluate(() => {
      window.__replicaSshOutput = '';
      window.__replicaSessionId = '';
      window.__replicaZmodemStatuses = [];
      window.__replicaUnsubscribe = window.shellscope.onEvent((event, payload) => {
        if (event === 'ssh:data') window.__replicaSshOutput += atob(payload.dataBase64);
        if (event === 'ssh:status' && payload.status === 'connected') window.__replicaSessionId = payload.sessionId;
        if (event === 'zmodem:status') window.__replicaZmodemStatuses.push(payload);
      });
    });
    await page.getByTestId('host-card').filter({ hasText: 'Regression SSH' }).getByTestId('quick-connect').click();
    const hostKeyDialog = page.getByRole('dialog', { name: '确认 SSH 主机密钥' });
    await hostKeyDialog.waitFor({ timeout: 30000 });
    await hostKeyDialog.getByRole('button', { name: '信任并连接' }).click();
    await hostKeyDialog.waitFor({ state: 'hidden' });
    await page.getByTestId('terminal-view').waitFor({ timeout: 30000 });
    await page.waitForFunction(() => window.__replicaSessionId && window.__replicaSshOutput.includes('fixture$'), null, { timeout: 30000 });
    await page.locator('.xterm-screen').filter({ hasText: 'Fixture Linux' }).waitFor({ timeout: 10000 });
    sessionId = await page.evaluate(() => window.__replicaSessionId);
    assert.ok(sessionId);
    await page.screenshot({ path: path.join(runDir, 'terminal.png') });
  });

  await record('终端真实命令回显', async () => {
    await page.locator('.xterm-screen').click();
    await page.keyboard.type('echo replica-ok');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => window.__replicaSshOutput.includes('replica-ok'), null, { timeout: 10000 });
    await page.locator('.xterm-screen').filter({ hasText: 'replica-ok' }).waitFor({ timeout: 10000 });
  });

  await record('SFTP 列表、授权边界与文件往返', async () => {
    const listing = await invoke(page, 'sftpList', sessionId, '/');
    assert.ok(listing.some((entry) => entry.name === 'welcome.txt'));
    const localFile = path.join(runDir, 'upload.txt');
    fs.writeFileSync(localFile, 'replica upload\n');
    await assert.rejects(() => invoke(page, 'sftpUpload', sessionId, localFile, '/denied.txt'), /grant|PATH_DENIED|access/i);
    await mockDialogs(page, { openPath: localFile, savePath: path.join(runDir, 'download.txt') });
    await invoke(page, 'sftpUpload', sessionId, localFile, '/uploaded.txt');
    const downloaded = path.join(runDir, 'download.txt');
    await invoke(page, 'sftpDownload', sessionId, '/uploaded.txt', downloaded);
    assert.equal(fs.readFileSync(downloaded, 'utf8'), 'replica upload\n');
    await invoke(page, 'sftpRemove', sessionId, '/uploaded.txt', false);
  });

  await record('命令建议去重与 Tab 补全', async () => {
    await page.locator('.xterm-screen').click();
    await page.keyboard.type('docker');
    await page.locator('.terminal-suggestions').waitFor();
    const dockerSuggestions = page.locator('.terminal-suggestion-copy strong');
    assert.ok(await dockerSuggestions.filter({ hasText: /^docker ps -a$/ }).count() === 1);
    assert.ok(await dockerSuggestions.count() >= 8);
    const initialActive = await page.locator('.terminal-suggestion.active strong').innerText();
    await page.keyboard.press('ArrowDown');
    assert.notEqual(await page.locator('.terminal-suggestion.active strong').innerText(), initialActive);
    await page.keyboard.press('ArrowUp');
    assert.equal(await page.locator('.terminal-suggestion.active strong').innerText(), initialActive);
    await page.screenshot({ path: path.join(runDir, 'command-suggestions.png') });
    await page.keyboard.press('Escape');
    await page.locator('.terminal-suggestions').waitFor({ state: 'hidden' });
    await page.keyboard.press('Control+c');
    await page.keyboard.type('ec');
    await page.locator('.terminal-suggestion-copy strong').filter({ hasText: /^echo$/ }).waitFor();
    await page.keyboard.press('Tab');
    await page.keyboard.type(' completion-ok');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => window.__replicaSshOutput.includes('completion-ok'), null, { timeout: 10000 });
  });

  await record('文件管理上传下载、选中与目录跟随', async () => {
    const step = (name) => { report.activeStep = name; };
    const closePanel = async () => {
      const openPanel = page.getByTestId('sftp-panel');
      if (await openPanel.count()) await openPanel.getByRole('button', { name: '关闭', exact: true }).last().click().catch(() => {});
    };
    try {
      step('准备上传下载文件');
      const upload = path.join(runDir, 'sftp-panel-upload.txt');
      const download = path.join(runDir, 'sftp-panel-download.txt');
      fs.writeFileSync(upload, 'sftp panel roundtrip\n');
      await mockDialogs(page, { openPath: upload, savePath: download });
      step('打开根目录文件面板');
      await page.getByTestId('terminal-statusbar').getByRole('button', { name: '文件', exact: true }).click();
      const panel = page.getByTestId('sftp-panel');
      await panel.waitFor();
      await panel.locator('.sftp-name').filter({ hasText: 'welcome.txt' }).waitFor();
      step('上传文件并刷新统计');
      await panel.getByTestId('sftp-upload').click();
      await panel.locator('.sftp-name').filter({ hasText: 'sftp-panel-upload.txt' }).waitFor();
      await page.waitForFunction(() => document.querySelector('[data-terminal-files]')?.textContent === '3', null, { timeout: 10000 });
      step('选中并下载文件');
      await panel.locator('.sftp-name').filter({ hasText: 'sftp-panel-upload.txt' }).click();
      await panel.getByRole('button', { name: '下载选中' }).click();
      await page.getByText('文件下载完成。', { exact: true }).waitFor({ timeout: 10000 });
      assert.equal(fs.readFileSync(download, 'utf8'), 'sftp panel roundtrip\n');
      step('刷新并关闭文件面板');
      await panel.getByTestId('sftp-refresh').click();
      await panel.locator('.sftp-name').filter({ hasText: 'sftp-panel-upload.txt' }).waitFor();
      await panel.getByRole('button', { name: '关闭', exact: true }).last().click();
      await panel.waitFor({ state: 'hidden' });

      step('切换终端目录到 logs');
      await page.locator('.xterm-helper-textarea').focus();
      await page.keyboard.type('cd /logs');
      await page.keyboard.press('Enter');
      await page.waitForFunction(() => document.querySelector('[data-terminal-path]')?.textContent === '/logs', null, { timeout: 10000 });
      step('验证文件面板跟随 logs');
      await page.getByTestId('terminal-statusbar').getByRole('button', { name: '文件', exact: true }).click();
      const followed = page.getByTestId('sftp-panel');
      await followed.locator('.sftp-name').filter({ hasText: 'sample.log' }).waitFor();
      assert.ok((await followed.locator('[data-sftp-breadcrumb]').innerText()).includes('logs'));
      await page.screenshot({ path: path.join(runDir, 'sftp-panel.png') });

      step('验证面板打开时实时跟随 tmp');
      await page.locator('.xterm-helper-textarea').focus();
      await page.keyboard.type('cd /tmp');
      await page.keyboard.press('Enter');
      await followed.locator('.sftp-crumb.active').filter({ hasText: /^tmp$/ }).waitFor({ timeout: 10000 });
      step('验证历史后退与前进');
      await followed.getByRole('button', { name: '后退', exact: true }).click();
      await followed.locator('.sftp-name').filter({ hasText: 'sample.log' }).waitFor();
      await followed.getByRole('button', { name: '前进', exact: true }).click();
      await followed.locator('.sftp-crumb.active').filter({ hasText: /^tmp$/ }).waitFor();
    } finally {
      step('关闭文件面板');
      await closePanel();
      report.activeStep = '';
    }
  }, 60000);

  await record('SSH 监控采集与原版工具区结构', async () => {
    const step = (name) => { report.activeStep = name; };
    step('采集监控指标');
    const metrics = await invoke(page, 'monitorCollect', sessionId);
    assert.ok(metrics.cpu);
    assert.ok(metrics.memory);
    assert.ok(metrics.disk);
    assert.ok(metrics.network);
    step('检查综合布局');
    const panel = page.getByTestId('monitor-panel');
    await panel.waitFor();
    const panelBox = await panel.boundingBox();
    const tabsBox = await page.locator('.terminal-tabs').boundingBox();
    assert.ok(panelBox && tabsBox);
    assert.ok(Math.abs(panelBox.y - tabsBox.y) < 2);
    await panel.locator('.monitor-view-tab').filter({ hasText: '工具' }).waitFor();
    await panel.locator('.monitor-ai-tab').filter({ hasText: 'AI' }).waitFor();
    const tabLabels = await panel.locator('.monitor-tab').allInnerTexts();
    assert.deepEqual(tabLabels.map((text) => text.trim()), ['综合', 'CPU', 'GPU', 'MEM', 'DISK', 'NET']);
    await panel.locator('.monitor-tab-collapse').waitFor();
    await panel.locator('.tool-summary-grid').waitFor();
    assert.equal(await panel.locator('.tool-summary-grid .metric-card').count(), 4);
    assert.equal(await panel.locator('.tool-resource-card').count(), 0);
    await panel.locator('.tool-uptime strong').filter({ hasText: '3h 25m' }).waitFor();
    assert.ok(await panel.locator('.trend-chart svg').count() >= 1);
    assert.equal(await panel.locator('.trend-chart-labels span').count(), 7);
    assert.ok(await panel.locator('.partition-row').count() >= 1);
    assert.ok(await panel.locator('.interface-row').count() >= 2);
    step('验证监控暂停、恢复与快照');
    await panel.locator('.monitor-panel-head').hover();
    await panel.locator('[data-monitor-pause]').click();
    await panel.locator('[data-monitor-updated]').filter({ hasText: '已暂停' }).waitFor();
    await panel.locator('[data-monitor-pause]').click();
    await panel.locator('[data-monitor-updated]').filter({ hasText: /^更新 / }).waitFor();
    await panel.locator('[data-action="refresh-monitor"]').click();
    await page.evaluate(() => {
      window.__monitorSnapshot = '';
      const clipboard = navigator.clipboard || {};
      clipboard.writeText = async (text) => { window.__monitorSnapshot = text; };
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: clipboard });
    });
    await page.getByTestId('terminal-toolbar').locator('[data-action="terminal-tools-menu"]').click();
    await page.locator('.context-menu .menu-item').filter({ hasText: '复制监控快照' }).click();
    await page.waitForFunction(() => window.__monitorSnapshot.includes('"cpu"'));
    const snapshot = JSON.parse(await page.evaluate(() => window.__monitorSnapshot));
    assert.equal(snapshot.host.name, 'Regression SSH');
    assert.ok(snapshot.cpu.usage >= 0);
    step('逐项检查监控页签');
    for (const [id, label] of [['cpu', '处理器'], ['memory', '内存'], ['disk', '磁盘'], ['network', '网络']]) {
      report.activeStep = `监控页签 ${id}`;
      await panel.locator(`.monitor-tab[data-id="${id}"]`).click();
      await panel.locator('.monitor-section-title').filter({ hasText: label }).first().waitFor();
      if (id === 'cpu') {
        await panel.locator('.monitor-table tbody tr').first().waitFor();
        assert.match(await panel.locator('.monitor-table tbody').innerText(), /nginx/);
      }
      if (id === 'network') assert.ok(await panel.locator('.interface-row').count() >= 2);
    }
    report.activeStep = '监控页签 gpu';
    await panel.locator('.monitor-tab[data-id="gpu"]').click();
    await panel.locator('.monitor-tab.active[data-id="gpu"]').waitFor();
    await panel.locator('.gpu-card').first().waitFor();
    assert.equal(await panel.locator('.gpu-card').count(), 2);
    {
      const firstCard = panel.locator('.gpu-card').first();
      assert.equal(await firstCard.locator('.gpu-tile').count(), 4);
      assert.equal(await firstCard.locator('.gpu-vram-track').count(), 1);
      const gpuText = await firstCard.innerText();
      assert.match(gpuText, /Fixture GPU A/);
      assert.match(gpuText, /NVIDIA GPU #gpu0/);
      assert.match(gpuText, /25%\s*GPU Utilization/);
      assert.match(gpuText, /GPU 温度\s*55\.0°C/);
      assert.match(gpuText, /风扇转速\s*40%/);
      assert.match(gpuText, /功耗 \(POWER\)\s*13W/);
      assert.match(gpuText, /显存使用\s*30%/);
      assert.match(gpuText, /VRAM MEMORY/);
      assert.match(gpuText, /1\.0 GB\s*\/\s*8\.0 GB/);
      const secondText = await panel.locator('.gpu-card').nth(1).innerText();
      assert.match(secondText, /Fixture GPU B/);
      assert.match(secondText, /60%\s*GPU Utilization/);
      assert.match(secondText, /150W/);
      assert.match(secondText, /2\.0 GB\s*\/\s*8\.0 GB/);
      const gpuProcs = await panel.locator('.tool-section').innerText();
      assert.match(gpuProcs, /python train\.py/);
      assert.match(gpuProcs, /GPU\s+PID\s+进程\s+显存/);
    }
    step('返回综合页并截图');
    await panel.locator('.monitor-tab[data-id="overview"]').click();
    await panel.locator('.tool-summary-grid .metric-card').first().waitFor();
    await page.screenshot({ path: path.join(runDir, 'monitor-panel.png') });
    step('验证 AI 入口并返回终端');
    await panel.locator('.monitor-panel-head').hover();
    await panel.locator('.monitor-ai-inner').click();
    await page.getByText('配置你的 AI 助手', { exact: true }).waitFor();
    await page.getByTestId('nav-terminal').click();
    await panel.waitFor();
  }, 45000);

  await record('ZMODEM 接收弹窗、授权保存与发送入口', async () => {
    const download = path.join(runDir, 'zmodem-ui-download.txt');
    await mockDialogs(page, { savePath: download });
    await page.locator('.xterm-screen').click();
    await page.keyboard.type('zmodem-send');
    await page.keyboard.press('Enter');
    const receiveDialog = page.getByRole('dialog', { name: '收到 ZMODEM 文件' });
    await receiveDialog.waitFor({ timeout: 15000 });
    await receiveDialog.getByRole('button', { name: '接收并保存' }).click();
    await page.waitForFunction(() => window.__replicaZmodemStatuses.some((item) => item.status === 'complete' && item.name === 'remote.txt'), null, { timeout: 15000 });
    assert.equal(fs.readFileSync(download, 'utf8'), 'zmodem remote payload\n');
    await page.waitForFunction(() => window.__replicaZmodemStatuses.at(-1)?.status === 'idle', null, { timeout: 10000 });

    const upload = path.join(runDir, 'zmodem-ui-upload.txt');
    fs.writeFileSync(upload, 'zmodem ui payload\n');
    await mockDialogs(page, { openPath: upload });
    await page.locator('.xterm-screen').click();
    await page.keyboard.type('zmodem-receive');
    await page.keyboard.press('Enter');
    await page.waitForTimeout(150);
    await page.getByTestId('terminal-toolbar').getByRole('button', { name: /工具/ }).click();
    await page.locator('.context-menu').getByRole('button', { name: 'ZMODEM 发送文件' }).click();
    await page.waitForFunction(() => window.__replicaZmodemStatuses.some((item) => item.status === 'complete' && item.name === 'zmodem-ui-upload.txt'), null, { timeout: 20000 });
    const uploaded = path.join(fixture.root, 'zmodem-ui-upload.txt');
    const deadline = Date.now() + 3000;
    while (!fs.existsSync(uploaded) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.ok(fs.existsSync(uploaded), JSON.stringify({
      statuses: await page.evaluate(() => window.__replicaZmodemStatuses),
      files: fs.readdirSync(fixture.root),
    }));
    assert.equal(fs.readFileSync(uploaded, 'utf8'), 'zmodem ui payload\n');
  }, 45000);

  await record('错误密码与断线清理', async () => {
    const state = await invoke(page, 'getState');
    const base = state.hosts.find((item) => item.name === 'Regression SSH');
    const bad = { ...base, id: crypto.randomUUID(), name: 'Wrong Password', password: 'wrong-password' };
    await invoke(page, 'saveState', { hosts: [...state.hosts, bad] });
    await assert.rejects(() => invoke(page, 'sshExecute', bad.id, 'echo should-not-run', 5000));
    await invoke(page, 'sshDisconnect', sessionId);
  });

  await record('VNC 内嵌桌面、帧更新与键鼠输入', async () => {
    await page.getByTestId('nav-hosts').click();
    const vncHost = { name: 'Regression VNC', host: '127.0.0.1', port: vncFixture.port, protocol: 'VNC', username: '', password: '' };
    await addHost(page, vncHost);
    const savedVncHost = (await invoke(page, 'getState')).hosts.find((item) => item.name === 'Regression VNC');
    assert.equal(savedVncHost.port, vncFixture.port);
    try {
    await page.evaluate(() => {
      window.__replicaVncStatus = '';
      window.__replicaVncEvents = [];
      window.__replicaVncUnsubscribe = window.shellscope.onEvent((event, payload) => {
        if (event === 'vnc:status') {
          window.__replicaVncStatus = payload.status;
          window.__replicaVncEvents.push(payload);
        }
      });
    });
    await page.getByTestId('host-card').filter({ hasText: 'Regression VNC' }).getByTestId('quick-connect').click();
    await page.getByTestId('vnc-view').waitFor({ timeout: 30000 });
    const canvas = page.getByTestId('vnc-view').locator('canvas');
    await canvas.waitFor({ timeout: 30000 });
    await page.waitForFunction(() => window.__replicaVncStatus === 'connected', null, { timeout: 30000 });
    await page.getByText('Fixture VNC Desktop', { exact: true }).waitFor({ timeout: 30000 });
    await canvas.click({ position: { x: 40, y: 30 } });
    await page.keyboard.type('A');
    await page.waitForFunction(() => window.__replicaVncStatus === 'connected', null, { timeout: 5000 });
    await page.waitForTimeout(500);
    assert.ok(vncFixture.events.some((event) => event.type === 'framebuffer-request'));
    assert.ok(vncFixture.events.some((event) => event.type === 'pointer'));
    assert.ok(vncFixture.events.some((event) => event.type === 'key'));
    await page.screenshot({ path: path.join(runDir, 'vnc.png') });
    await page.locator('.terminal-tab.active .terminal-tab-close').click();
    await page.getByTestId('vnc-view').waitFor({ state: 'hidden', timeout: 10000 });
    await page.evaluate(() => window.__replicaVncUnsubscribe?.());
    } catch (error) {
      const probe = await invoke(page, 'vncConnect', savedVncHost.id).catch(() => null);
      const probeResult = probe ? await page.evaluate(async (url) => await new Promise((resolve) => {
        const socket = new WebSocket(url);
        const timer = setTimeout(() => { socket.close(); resolve({ error: 'timeout' }); }, 3000);
        socket.onopen = () => { clearTimeout(timer); socket.close(); resolve({ open: true }); };
        socket.onclose = (event) => { clearTimeout(timer); resolve({ open: false, code: event.code, reason: event.reason }); };
        socket.onerror = () => { clearTimeout(timer); resolve({ open: false, error: 'websocket error' }); };
      }), probe.url).catch((probeError) => ({ error: probeError.message })) : null;
      if (probe) await invoke(page, 'vncDisconnect', probe.sessionId).catch(() => {});
      report.vncEvents = await page.evaluate(() => window.__replicaVncEvents).catch(() => []);
      report.vncProbe = probeResult;
      await page.screenshot({ path: path.join(runDir, 'vnc-failure.png') }).catch(() => {});
      await page.locator('.terminal-tab.active .terminal-tab-close').click().catch(() => {});
      throw error;
    }
  }, 90000);

  await record('笔记与指令持久化', async () => {
    const note = { id: crypto.randomUUID(), title: '回归笔记', content: 'persist-after-restart', groupId: '', updatedAt: new Date().toISOString(), pinned: true };
    const command = { id: crypto.randomUUID(), name: '回归指令', command: 'echo command-ok', groupId: '', description: 'test' };
    const state = await invoke(page, 'getState');
    await invoke(page, 'saveState', { notes: [...state.notes, note], commands: [...state.commands, command] });
    await page.getByTestId('nav-notes').click();
    await page.getByText('回归笔记', { exact: true }).waitFor();
    await page.getByTestId('nav-commands').click();
    await page.getByText('回归指令', { exact: true }).waitFor();
  });

  await record('SQLite 表单、查询与结果渲染', async () => {
    const dbPath = path.join(runDir, 'fixture.sqlite');
    await mockDialogs(page, { openPath: dbPath });
    await page.getByTestId('nav-sql').click();
    await page.getByRole('button', { name: /新建连接/ }).first().click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('连接名称').fill('Regression SQLite');
    await dialog.getByRole('button', { name: '选择', exact: true }).click();
    assert.equal(await dialog.getByLabel('数据库文件路径').inputValue(), dbPath);
    await dialog.getByRole('button', { name: '创建连接', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });
    await page.getByRole('button', { name: '连接', exact: true }).click();
    await page.getByRole('button', { name: '断开', exact: true }).waitFor();
    const state = await invoke(page, 'getState');
    const connection = state.sqlConnections.find((item) => item.name === 'Regression SQLite');
    assert.ok(connection);
    await invoke(page, 'sqlExecute', connection.id, 'CREATE TABLE regression (id INTEGER PRIMARY KEY, value TEXT)');
    await invoke(page, 'sqlExecute', connection.id, "INSERT INTO regression (value) VALUES ('sql-ok')");
    await page.locator('.sql-editor').fill('SELECT value FROM regression');
    await page.getByRole('button', { name: '执行 SQL', exact: true }).click();
    await page.getByText('sql-ok', { exact: true }).waitFor();
    await invoke(page, 'sqlDisconnect', connection.id);
  });

  await record('AI 与设置页面可用', async () => {
    await page.getByTestId('nav-ai').click();
    await page.getByText('配置你的 AI 助手', { exact: true }).waitFor();
    await page.getByTestId('nav-settings').click();
    await page.getByText('外观与默认行为', { exact: true }).waitFor();
    await page.getByTestId('context-toggle').click();
    await page.waitForFunction(() => getComputedStyle(document.querySelector('#secondary')).visibility === 'visible');
    await page.locator('#secondary').getByRole('button', { name: '终端', exact: true }).click();
    await page.getByText('终端显示', { exact: true }).waitFor();
    await page.locator('#secondary').getByRole('button', { name: '同步', exact: true }).click();
    await page.getByText('本地备份与加密同步', { exact: true }).waitFor();
  });

  await record('MCP 客户端与服务端配置', async () => {
    await page.getByTestId('nav-ai').click();
    await page.getByText('配置你的 AI 助手', { exact: true }).waitFor();
    await page.locator('#topbar [data-action="mcp-settings"]').click();
    const modal = page.getByRole('dialog', { name: 'MCP 服务器与工具' });
    await modal.waitFor();
    await modal.locator('[data-modal-action="add-mcp-server"]').click();
    const editModal = page.getByRole('dialog', { name: '添加 MCP 服务器' });
    await editModal.waitFor();
    await editModal.locator('#mcp-name').fill('Fixture MCP');
    await editModal.locator('#mcp-command').fill(process.execPath);
    await editModal.locator('#mcp-args').fill(path.join(project, 'scripts', 'fixture-mcp-stdio.mjs'));
    await editModal.locator('.modal-footer [data-modal-action="save"]').click();
    const reopened = page.getByRole('dialog', { name: 'MCP 服务器与工具' });
    await reopened.waitFor();
    const row = reopened.locator('.mcp-server-row').filter({ hasText: 'Fixture MCP' });
    await row.waitFor();
    await row.locator('[data-modal-action="test-mcp-server"]').click();
    await page.locator('.toast-message').filter({ hasText: '发现 2 个工具' }).waitFor({ timeout: 30000 });

    mcpPort = 47200 + Math.floor(Math.random() * 400);
    await reopened.locator('#mcp-server-enabled').check();
    await reopened.locator('#mcp-server-port').fill(String(mcpPort));
    await reopened.locator('#mcp-server-token').fill('ui-test-token');
    await reopened.locator('.modal-footer [data-modal-action="save"]').click();
    const runningModal = page.getByRole('dialog', { name: 'MCP 服务器与工具' });
    await runningModal.locator('.mcp-section-head .badge').filter({ hasText: `运行中 · http://127.0.0.1:${mcpPort}/mcp` }).waitFor({ timeout: 15000 });
    const status = await invoke(page, 'getMcpStatus');
    assert.equal(status.running, true);
    assert.equal(status.port, mcpPort);
    assert.deepEqual(status.tools, ['list_hosts', 'get_host', 'list_notes', 'list_commands']);
    await runningModal.locator('#mcp-server-enabled').uncheck();
    await runningModal.locator('.modal-footer [data-modal-action="save"]').click();
    const stoppedModal = page.getByRole('dialog', { name: 'MCP 服务器与工具' });
    await stoppedModal.locator('.mcp-section-head .badge').filter({ hasText: '未启用' }).waitFor({ timeout: 15000 });
    const stoppedStatus = await invoke(page, 'getMcpStatus');
    assert.equal(stoppedStatus.running, false);
    await page.keyboard.press('Escape');
    await page.getByRole('dialog', { name: 'MCP 服务器与工具' }).waitFor({ state: 'hidden' });
    await page.screenshot({ path: path.join(runDir, 'ai-page.png') });
  }, 60000);

  await record('AI 流式回复、内置工具与 MCP 工具调用', async () => {
    const requests = [];
    const mock = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (chunk) => { raw += chunk; });
      req.on('end', () => {
        const payload = JSON.parse(raw);
        requests.push(payload);
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' });
        const send = (value) => res.write(`data: ${JSON.stringify(value)}\n\n`);
        const toolMessages = payload.messages.filter((message) => message.role === 'tool');
        if (toolMessages.length === 0) {
          send({ choices: [{ delta: { role: 'assistant', content: '我来查询。' } }] });
          send({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_ui_hosts', type: 'function', function: { name: 'shellscope_list_hosts', arguments: '{}' } }] } }] });
          send({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] });
        } else if (toolMessages.length === 1) {
          send({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_ui_mcp', type: 'function', function: { name: 'mcp_0_echo', arguments: '{"text":"ui-mcp"}' } }] } }] });
          send({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] });
        } else {
          send({ choices: [{ delta: { content: '已通过内置工具' } }] });
          send({ choices: [{ delta: { content: '读取主机列表，并通过 MCP 返回 ui-mcp。' } }] });
          send({ choices: [{ delta: {}, finish_reason: 'stop' }] });
        }
        res.write('data: [DONE]\n\n');
        res.end();
      });
    });
    await new Promise((resolve, reject) => { mock.once('error', reject); mock.listen(0, '127.0.0.1', resolve); });
    const aiPort = mock.address().port;
    try {
      await page.locator('#topbar [data-action="ai-settings"]').click();
      const settingsModal = page.getByRole('dialog', { name: 'AI 接口设置' });
      await settingsModal.waitFor();
      await settingsModal.locator('#ai-model').fill('ui-mock-model');
      await settingsModal.locator('#ai-base-url').fill(`http://127.0.0.1:${aiPort}/v1`);
      await settingsModal.locator('.modal-footer [data-modal-action="save"]').click();
      await settingsModal.waitFor({ state: 'hidden' });
      const state = await invoke(page, 'getState');
      assert.equal(state.settings.ai.model, 'ui-mock-model');
      assert.equal(state.settings.ai.enableBuiltinTools, true);
      assert.ok(!Object.hasOwn(state.settings.ai, 'apiKey'));

      await page.evaluate(() => {
        window.__aiEvents = [];
        window.__aiUnsubscribe = window.shellscope.onEvent((event, payload) => {
          if (event === 'ai:delta' || event === 'ai:tool') window.__aiEvents.push({ event, payload });
        });
      });
      await page.locator('[data-change="ai-tools"]').check();
      await page.locator('[data-ai-input]').fill('列出当前主机并通过 MCP 回显');
      await page.locator('[data-action="ai-send"]').click();
      await page.locator('.chat-message.assistant .chat-bubble').filter({ hasText: '已通过内置工具读取主机列表，并通过 MCP 返回 ui-mcp。' }).waitFor({ timeout: 30000 });
      const toolNames = await page.locator('.chat-message.assistant .chat-tool-name').allInnerTexts();
      assert.deepEqual(toolNames, ['shellscope_list_hosts', 'mcp_0_echo']);
      assert.equal(requests.length, 3);
      assert.equal(requests[0].stream, true);
      const toolNamesSent = requests[0].tools.map((tool) => tool.function.name);
      assert.ok(toolNamesSent.includes('shellscope_list_hosts'));
      assert.ok(toolNamesSent.includes('mcp_0_echo'));
      assert.equal(requests[1].messages.at(-1).role, 'tool');
      assert.match(requests[1].messages.at(-1).content, /Regression SSH/);
      assert.equal(requests[2].messages.at(-1).content, 'echo:ui-mcp');
      const events = await page.evaluate(() => { window.__aiUnsubscribe?.(); return window.__aiEvents; });
      const deltas = events.filter((item) => item.event === 'ai:delta').map((item) => item.payload.delta).join('');
      assert.match(deltas, /我来查询。/);
      assert.match(deltas, /并通过 MCP 返回 ui-mcp。/);
      const toolEvents = events.filter((item) => item.event === 'ai:tool');
      assert.equal(toolEvents.filter((item) => item.payload.phase === 'start').length, 2);
      assert.equal(toolEvents.filter((item) => item.payload.phase === 'end' && item.payload.error === false).length, 2);
      const assistantText = await page.locator('.chat-message.assistant .chat-bubble').innerText();
      assert.match(assistantText, /我来查询。/);
      assert.match(assistantText, /已通过内置工具读取主机列表/);
      await page.locator('.chat-tool-details').last().locator('summary').click();
      await page.locator('.chat-tool-pre').filter({ hasText: 'echo:ui-mcp' }).waitFor();
      await page.screenshot({ path: path.join(runDir, 'ai-mcp-chat.png') });
    } finally {
      mock.closeAllConnections?.();
      await new Promise((resolve) => mock.close(resolve));
    }
  }, 60000);

  await record('重启后状态恢复', async () => {
    await stopApp();
    page = await launch();
    const state = await invoke(page, 'getState');
    assert.ok(state.hosts.some((item) => item.name === 'Regression SSH'));
    assert.ok(state.notes.some((item) => item.title === '回归笔记'));
    assert.ok(state.commands.some((item) => item.name === '回归指令'));
    assert.ok(state.sqlConnections.some((item) => item.name === 'Regression SQLite'));
    assert.ok(state.hosts.some((item) => item.name === 'Regression VNC'));
    assert.ok(state.hosts.find((item) => item.name === 'Regression SSH').hasPassword);
    assert.equal(state.settings.ai.model, 'ui-mock-model');
    assert.equal(state.settings.ai.enableBuiltinTools, true);
    assert.ok(state.settings.mcp.servers.some((item) => item.name === 'Fixture MCP' && item.enabled));
    assert.equal(state.settings.mcp.server.enabled, false);
    assert.equal(state.settings.mcp.server.port, mcpPort);
    assert.equal(state.settings.mcp.server.token, 'ui-test-token');
  });

  report.finishedAt = new Date().toISOString();
  report.ok = report.checks.every((check) => check.ok) && report.pageErrors.length === 0 && report.consoleErrors.length === 0;
}

try {
  await main();
} catch (error) {
  report.fatal = error.stack || String(error);
  report.ok = false;
  console.error(error);
} finally {
  await stopApp().catch(() => {});
  if (fixture) {
    await fixture.close().catch(() => {});
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
  if (vncFixture) await vncFixture.close().catch(() => {});
  fs.writeFileSync(path.join(runDir, 'report.json'), JSON.stringify(report, null, 2));
  console.log(`REPORT ${path.join(runDir, 'report.json')}`);
  if (!report.ok) process.exitCode = 1;
}
