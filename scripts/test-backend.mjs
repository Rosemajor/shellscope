import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import zlib from 'node:zlib';
import { startFixtureSsh } from './fixture-ssh.mjs';
import { startFixtureVnc } from './fixture-vnc.mjs';

const require = createRequire(import.meta.url);
const { Store } = require('../electron/store.cjs');
const { PathGuard } = require('../electron/common.cjs');
const { SessionManager } = require('../electron/sessions.cjs');
const { SQLManager } = require('../electron/sql.cjs');
const { SyncManager } = require('../electron/sync.cjs');
const { ArchiveManager } = require('../electron/archives.cjs');
const { VNCManager } = require('../electron/vnc.cjs');
const { WebSocket } = require('ws');
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const project = path.resolve(__dirname, '..');
const artifacts = path.join(project, 'test-artifacts');
fs.mkdirSync(artifacts, { recursive: true });
const runDir = fs.mkdtempSync(path.join(artifacts, 'backend-run-'));
const userData = path.join(runDir, 'user-data');
fs.mkdirSync(userData, { recursive: true });
const safeStorage = {
  isEncryptionAvailable: () => true,
  encryptString: (value) => Buffer.from(value, 'utf8'),
  decryptString: (value) => value.toString('utf8'),
};
const store = new Store({ userData, safeStorage });
const paths = new PathGuard({ userData });
const events = [];
const sessions = new SessionManager({ store, userData, paths, emit: (event, payload) => events.push({ event, payload }) });
const sql = new SQLManager({ store, paths });
let fixture;
let vncFixture;
let vnc;
let sessionId;
const report = { startedAt: new Date().toISOString(), runDir, checks: [] };

function writeStoredZip(file, entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const data = Buffer.from(entry.data);
    const crc = zlib.crc32(data);
    const local = Buffer.alloc(30 + name.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    name.copy(local, 30);
    locals.push(local, data);
    const central = Buffer.alloc(46 + name.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(0x0314, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE((0o100644 << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    name.copy(central, 46);
    centrals.push(central);
    offset += local.length + data.length;
  }
  const centralBuffer = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralBuffer.length, 12);
  end.writeUInt32LE(offset, 16);
  fs.writeFileSync(file, Buffer.concat([...locals, centralBuffer, end]));
}

async function withTimeout(promise, label, timeout = 30000) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeout}ms`)), timeout);
      })
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function waitFor(predicate, timeout = 30000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = predicate();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('Timed out waiting for test event');
}

async function check(name, fn) {
  try {
    await withTimeout(fn(), name);
    report.checks.push({ name, ok: true });
    console.log(`PASS ${name}`);
  } catch (error) {
    report.checks.push({ name, ok: false, error: error.stack || String(error) });
    console.error(`FAIL ${name}: ${error.message}`);
  }
}

try {
  fixture = await startFixtureSsh();
  const host = {
    id: 'backend-ssh', name: 'Backend SSH', host: '127.0.0.1', port: fixture.port, protocol: 'SSH',
    username: 'tester', groupId: '', tags: [], remark: '', authType: 'password', password: 'fixture-pass',
    encoding: 'utf-8', trustHostKey: true,
  };
  await store.saveState({ hosts: [...store.getState().hosts, host] });

  await check('SSH 连接、PTY 与主机密钥', async () => {
    const result = await sessions.sshConnect(host.id, { cols: 100, rows: 30 });
    sessionId = result.sessionId;
    assert.ok(sessionId);
    assert.ok(events.some((item) => item.event === 'ssh:status' && item.payload.status === 'connected'));
    assert.ok(store.get().knownHosts['[127.0.0.1]:' + fixture.port]);
  });

  await check('SSH 独立命令执行', async () => {
    const result = await sessions.sshExecute(host.id, 'echo backend-ok', 5000);
    assert.equal(result.code, 0);
    assert.match(result.stdout, /backend-ok/);
  });

  await check('终端当前目录探针', async () => {
    sessions.sshWrite(sessionId, 'cd /tmp\r');
    assert.equal(await withTimeout(sessions.sshCurrentPath(sessionId), 'current path'), '/tmp');
    sessions.sshWrite(sessionId, 'cd /\r');
    assert.equal(await withTimeout(sessions.sshCurrentPath(sessionId), 'current path reset'), '/');
  });

  await check('SFTP 列表、上传、下载与删除', async () => {
    const listing = await withTimeout(sessions.sftpList(sessionId, '/'), 'SFTP list');
    assert.ok(listing.some((entry) => entry.name === 'welcome.txt'), JSON.stringify(listing));
    const local = path.join(runDir, 'upload.txt');
    const downloaded = path.join(runDir, 'download.txt');
    fs.writeFileSync(local, 'backend transfer\n');
    await paths.grant(local, 'file');
    await paths.grant(downloaded, 'file');
    await withTimeout(sessions.sftpUpload(sessionId, local, '/backend.txt'), 'SFTP upload');
    await withTimeout(sessions.sftpDownload(sessionId, '/backend.txt', downloaded), 'SFTP download');
    assert.equal(fs.readFileSync(downloaded, 'utf8'), 'backend transfer\n');
    await withTimeout(sessions.sftpRemove(sessionId, '/backend.txt', false), 'SFTP remove');
  });

  await check('SSH 监控解析', async () => {
    const metrics = await sessions.monitorCollect(sessionId);
    assert.equal(metrics.os, 'linux');
    assert.equal(metrics.hostname, 'fixture-host');
    assert.equal(metrics.cpu.usage, 12.5);
    assert.equal(metrics.cpu.user, 4.9);
    assert.equal(metrics.cpu.system, 1);
    assert.equal(metrics.cpu.cores, 4);
    assert.equal(metrics.uptime, 12345);
    assert.equal(metrics.distro, 'Debian Fixture');
    assert.equal(metrics.kernel, '6.1.0-fixture');
    assert.equal(metrics.memory.total, 8589934592);
    assert.equal(metrics.memory.available, 4294967296);
    assert.equal(metrics.memory.cached, 2147483648);
    assert.equal(metrics.disk.partitions[0].mount, '/');
    assert.ok(metrics.network.interfaces.some((item) => item.name === 'eth0'));
    assert.equal(metrics.gpu.devices.length, 2);
    assert.equal(metrics.gpu.available, true);
    assert.equal(metrics.gpu.devices[0].index, 0);
    assert.equal(metrics.gpu.devices[0].name, 'Fixture GPU A');
    assert.equal(metrics.gpu.devices[0].usage, 25);
    assert.equal(metrics.gpu.devices[0].memoryUsed, 1024 * 1024 * 1024);
    assert.equal(metrics.gpu.devices[0].memoryTotal, 8192 * 1024 * 1024);
    assert.equal(metrics.gpu.devices[0].temperature, 55);
    assert.equal(metrics.gpu.devices[0].power, 12.5);
    assert.equal(metrics.gpu.devices[0].memoryUsage, 30);
    assert.equal(metrics.gpu.devices[0].fanSpeed, 40);
    assert.equal(metrics.gpu.devices[1].name, 'Fixture GPU B');
    assert.equal(metrics.gpu.processes.length, 2);
    assert.equal(metrics.gpu.processes[0].pid, 1201);
    assert.equal(metrics.gpu.processes[0].gpuIndex, 0);
    assert.equal(metrics.gpu.processes[1].gpuIndex, 1);
    assert.equal(metrics.gpu.processes[0].name, 'python train.py');
    assert.equal(metrics.gpu.processes[0].memoryUsed, 1024 * 1024 * 1024);
    assert.equal(metrics.gpu.detected.length, 2);
    assert.match(metrics.gpu.detected[0], /RTX 3080/);
  });

  await check('SSH 进程列表解析', async () => {
    const processes = await sessions.monitorProcesses(sessionId);
    assert.equal(processes.length, 3);
    assert.equal(processes[0].pid, 101);
    const nginx = processes.find((item) => item.pid === 303);
    assert.equal(nginx.cpu, 0.8);
    assert.match(nginx.command, /nginx/);
  });

  await check('X11 请求与本地字节桥', async () => {
    let received = '';
    const server = net.createServer((socket) => {
      socket.write('x11-local');
      socket.on('data', (chunk) => { received += chunk.toString(); });
      socket.on('error', () => {});
    });
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(6200, '127.0.0.1', resolve); });
    try {
      const host = { id: 'backend-x11', name: 'Backend X11', host: '127.0.0.1', port: fixture.port, protocol: 'SSH', username: 'tester', groupId: '', tags: [], remark: '', authType: 'password', password: 'fixture-pass', encoding: 'utf-8', trustHostKey: true, x11: true, x11Screen: 200 };
      await store.saveState({ hosts: [...store.getState().hosts, host] });
      const result = await sessions.sshConnect(host.id, { x11: true, x11Screen: 200 });
      assert.deepEqual(result.x11, { screen: 200, port: 6200 });
      const deadline = Date.now() + 5000;
      while (!received.includes('x11-fixture') && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
      assert.ok(received.includes('x11-fixture'), `${received} ${JSON.stringify(fixture.x11Events)}`);
      await sessions.sshDisconnect(result.sessionId);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  await check('ZMODEM 真实 SSH 接收与发送', async () => {
    const download = path.join(runDir, 'zmodem-download.txt');
    await paths.grant(download, 'file');
    sessions.sshWrite(sessionId, 'zmodem-send\r');
    const offer = await waitFor(() => events.find((item) => item.event === 'zmodem:offer' && item.payload.name === 'remote.txt'));
    await sessions.zmodemAccept(sessionId, offer.payload.offerId, download);
    assert.equal(fs.readFileSync(download, 'utf8'), 'zmodem remote payload\n');

    const upload = path.join(runDir, 'zmodem-upload.txt');
    fs.writeFileSync(upload, 'zmodem local payload\n');
    await paths.grant(upload, 'file');
    sessions.sshWrite(sessionId, 'zmodem-receive\r');
    await new Promise((resolve) => setTimeout(resolve, 100));
    await sessions.zmodemSend(sessionId, upload);
    await waitFor(() => events.some((item) => item.event === 'zmodem:status' && item.payload.status === 'complete' && item.payload.name === 'zmodem-upload.txt'));
    assert.equal(fs.readFileSync(path.join(fixture.root, 'zmodem-upload.txt'), 'utf8'), 'zmodem local payload\n');
  });

  await check('VNC 回环代理、令牌与 RFB 握手', async () => {
    vncFixture = await startFixtureVnc();
    const host = { id: 'backend-vnc', name: 'Backend VNC', host: '127.0.0.1', port: vncFixture.port, protocol: 'VNC', username: '', groupId: '', tags: [], remark: '', authType: 'password', encoding: 'utf-8', trustHostKey: false };
    await store.saveState({ hosts: [...store.getState().hosts, host] });
    vnc = new VNCManager({ store, emit: () => {} });
    const result = await vnc.connect(host.id);
    assert.match(result.url, /^ws:\/\/127\.0\.0\.1:\d+\/\?token=[a-f0-9]{48}$/);
    const rejected = await new Promise((resolve) => {
      const client = new WebSocket(result.url.replace(/token=[a-f0-9]+/, 'token=invalid'));
      client.once('close', (code) => resolve(code === 1008));
      client.once('error', () => resolve(true));
    });
    assert.ok(rejected);
    const client = new WebSocket(result.url);
    const chunks = [];
    let wake;
    client.on('message', (data) => { chunks.push(Buffer.from(data)); wake?.(); });
    await new Promise((resolve, reject) => { client.once('open', resolve); client.once('error', reject); });
    const read = async (length) => {
      while (chunks.reduce((total, chunk) => total + chunk.length, 0) < length) {
        await new Promise((resolve) => { wake = resolve; });
      }
      wake = null;
      const combined = Buffer.concat(chunks);
      const output = combined.subarray(0, length);
      chunks.splice(0, chunks.length, combined.subarray(length));
      return output;
    };
    assert.equal((await read(12)).toString(), 'RFB 003.008\n');
    client.send('RFB 003.008\n');
    assert.deepEqual([...(await read(2))], [1, 1]);
    client.send(Buffer.from([1]));
    assert.equal((await read(4)).readUInt32BE(), 0);
    client.send(Buffer.from([1]));
    const serverInit = await read(24 + Buffer.byteLength('Fixture VNC Desktop'));
    assert.equal(serverInit.readUInt16BE(0), 320);
    assert.equal(serverInit.readUInt16BE(2), 180);
    assert.equal(serverInit.subarray(24).toString(), 'Fixture VNC Desktop');
    client.close();
    vnc.disconnect(result.sessionId);
  });

  await check('错误密码被拒绝', async () => {
    const bad = { ...host, id: 'backend-bad', name: 'Backend Bad', password: 'wrong-password' };
    await store.saveState({ hosts: [...store.getState().hosts, bad] });
    await assert.rejects(() => sessions.sshExecute(bad.id, 'echo nope', 5000));
  });

  await check('SQLite 创建、写入、查询与持久化', async () => {
    const dbPath = path.join(runDir, 'backend.sqlite');
    await paths.grant(dbPath, 'file');
    const connection = { id: 'backend-sqlite', name: 'Backend SQLite', type: 'sqlite', filePath: dbPath, port: 0 };
    await store.saveState({ sqlConnections: [...store.getState().sqlConnections, connection] });
    await sql.sqlConnect(connection.id);
    await sql.sqlExecute(connection.id, 'CREATE TABLE sample (id INTEGER PRIMARY KEY, value TEXT)');
    await sql.sqlExecute(connection.id, "INSERT INTO sample (value) VALUES ('sql-ok')");
    const result = await sql.sqlExecute(connection.id, 'SELECT value FROM sample');
    assert.equal(result.rows[0].value, 'sql-ok');
    await sql.sqlDisconnect(connection.id);
    assert.ok(fs.statSync(dbPath).size > 0);
  });

  await check('归档压缩、安全解包与路径穿越拦截', async () => {
    const source = path.join(runDir, 'archive-source');
    const extracted = path.join(runDir, 'archive-output');
    const archivePath = path.join(runDir, 'archive.zip');
    fs.mkdirSync(path.join(source, 'nested'), { recursive: true });
    fs.mkdirSync(extracted, { recursive: true });
    fs.writeFileSync(path.join(source, 'nested', 'sample.txt'), 'archive roundtrip\n');
    await paths.grant(source, 'dir');
    await paths.grant(extracted, 'dir');
    await paths.grant(archivePath, 'file');
    const archives = new ArchiveManager({ paths });
    const created = await archives.zipArchive([source], archivePath);
    assert.equal(created.files, 1);
    await paths.grant(archivePath, 'file');
    const result = await archives.extractArchive(archivePath, extracted);
    assert.equal(result.entries, created.entries);
    assert.equal(fs.readFileSync(path.join(extracted, 'archive-source', 'nested', 'sample.txt'), 'utf8'), 'archive roundtrip\n');

    const unsafePath = path.join(runDir, 'unsafe.zip');
    const unsafeOutput = path.join(runDir, 'unsafe-output');
    fs.mkdirSync(unsafeOutput, { recursive: true });
    await paths.grant(unsafeOutput, 'dir');
    writeStoredZip(unsafePath, [{ name: '../escaped.txt', data: 'must stay inside\n' }]);
    await paths.grant(unsafePath, 'file');
    await assert.rejects(() => archives.extractArchive(unsafePath, unsafeOutput));
    assert.ok(!fs.existsSync(path.join(runDir, 'escaped.txt')));
  });

  await check('加密同步往返与错误密码', async () => {
    const syncPath = path.join(runDir, 'backend.shellscope');
    await paths.grant(syncPath, 'file');
    const sync = new SyncManager({ store, userData, selectSave: async () => syncPath, selectOpen: async () => syncPath, paths });
    const exported = await sync.exportSync('correct horse battery staple', true);
    assert.equal(exported.includeSecrets, true);
    const raw = JSON.parse(fs.readFileSync(syncPath, 'utf8'));
    assert.ok(raw.ciphertext && raw.tag && raw.salt);
    assert.ok(!raw.ciphertext.includes('fixture-pass'));
    const imported = await sync.importSync(syncPath, 'correct horse battery staple');
    assert.equal(imported.imported, true);
    await assert.rejects(() => sync.importSync(syncPath, 'wrong-password'), /decrypt/i);
  });

  await check('秘密不明文落盘', async () => {
    const raw = fs.readFileSync(path.join(userData, 'state.json'), 'utf8');
    assert.ok(!raw.includes('fixture-pass'));
    const state = store.getState();
    assert.ok(state.hosts.find((item) => item.id === host.id).hasPassword);
    assert.ok(!JSON.stringify(state).includes('fixture-pass'));
  });
} catch (error) {
  report.fatal = error.stack || String(error);
  console.error(error);
} finally {
  await sessions.closeAll().catch(() => {});
  await sql.closeAll().catch(() => {});
  vnc?.closeAll();
  if (fixture) {
    await fixture.close().catch(() => {});
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
  if (vncFixture) await vncFixture.close().catch(() => {});
  report.finishedAt = new Date().toISOString();
  report.ok = !report.fatal && report.checks.every((item) => item.ok);
  fs.writeFileSync(path.join(runDir, 'report.json'), JSON.stringify(report, null, 2));
  console.log(`REPORT ${path.join(runDir, 'report.json')}`);
  if (!report.ok) process.exitCode = 1;
}
