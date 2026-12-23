import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { exec } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { Server, utils } = require('ssh2');
const Zmodem = require('zmodem.js');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shellscope-fixture-'));
const keys = utils.generateKeyPairSync('ed25519');
fs.writeFileSync(path.join(root, 'welcome.txt'), 'ShellScope fixture SFTP ready\n');
fs.mkdirSync(path.join(root, 'logs'));
fs.mkdirSync(path.join(root, 'tmp'));
fs.writeFileSync(path.join(root, 'logs', 'sample.log'), 'line one\nline two\n');
fs.writeFileSync(path.join(root, 'zmodem-remote.txt'), 'zmodem remote payload\n');

const allowExec = new RegExp('^(echo( .*)?|pwd|uname( .*)?|hostname|uptime|cat /proc/loadavg|cat /proc/net/dev|nproc|free( .*)?|df( .*)?|command -v nvidia-smi|ps( .*)?|ls( .*)?|kill( .*)?)$');

function remotePath(value) {
  const normalized = path.posix.normalize(value || '/');
  if (!normalized.startsWith('/')) throw new Error('Path must be absolute');
  const target = path.resolve(root, `.${normalized}`);
  if (target !== root && !target.startsWith(`${root}${path.sep}`)) throw new Error('Path traversal rejected');
  return target;
}

function attrs(target) {
  const stat = fs.statSync(target);
  return {
    mode: stat.mode,
    uid: stat.uid,
    gid: stat.gid,
    size: stat.size,
    atime: stat.atime,
    mtime: stat.mtime,
  };
}

function runCommand(command, cwd, callback) {
  const clean = command.trim();
  if (clean === 'ps -eo pid=,ppid=,user=,pcpu=,pmem=,etime=,comm=,args=') {
    callback(Buffer.from('101 1 root 3.2 1.1 10:00 systemd /sbin/init\n202 1 tester 1.5 0.5 02:15 bash -i\n303 202 tester 0.8 0.2 00:45 nginx nginx worker\n'));
    return;
  }
  if (clean === 'uname -s 2>/dev/null || ver') {
    callback(Buffer.from('Linux\n'));
    return;
  }
  if (clean.includes('__SHELLSCOPE_META__') && clean.includes('__SHELLSCOPE_END__')) {
    const gpuFields = new Set(['index', 'name', 'utilization.gpu', 'memory.used', 'memory.total', 'temperature.gpu', 'power.draw', 'utilization.memory', 'fan.speed', 'gpu_uuid']);
    for (const match of clean.matchAll(/--query-gpu=(\S+)/g)) {
      const bad = match[1].split(',').find((field) => !gpuFields.has(field));
      if (bad) {
        callback(Buffer.from(`Field "${bad}" is not a valid field to query.\n`));
        return;
      }
    }
    callback(Buffer.from(`__SHELLSCOPE_META__\nLinux\nfixture-host\n12345.0 0.0\n6.1.0-fixture\nDebian Fixture\n__SHELLSCOPE_CPU__\n12.5\n4.9\n1.0\n4\n0.10 0.20 0.30 1/100 123\n__SHELLSCOPE_MEMORY__\n              total        used        free      shared  buff/cache   available\nMem:    8589934592  4294967296  2147483648          0  2147483648  4294967296\nSwap:   2147483648          0  2147483648\n__SHELLSCOPE_DISK__\nFilesystem     1024-blocks    Used Available Capacity Mounted on\n/dev/sda1        10737418240 5368709120 5368709120      50% /\n__SHELLSCOPE_NETWORK__\nInter-|   Receive                                                |  Transmit\n face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed\n  eth0: 1000      10    0    0    0     0          0         0   2000      20    0    0    0     0       0          0\n    lo: 100       2    0    0    0     0          0         0    100       2    0    0    0     0       0          0\n__SHELLSCOPE_GPU__\n0, Fixture GPU A, 25, 1024, 8192, 55\n1, Fixture GPU B, 60, 2048, 8192, 61\n__SHELLSCOPE_GPU_EXTRA__\npower,0,12.5\npower,1,150.25\nmemutil,0,30\nmemutil,1,55\nfan,0,40\nfan,1,55\nuuid,0,GPU-fixture-0\nuuid,1,GPU-fixture-1\n__SHELLSCOPE_GPU_PROCS__\nGPU-fixture-0, 1201, python train.py, 1024\nGPU-fixture-1, 1202, nginx worker, 512\n__SHELLSCOPE_GPU_INFO__\n01:00.0 VGA compatible controller: NVIDIA Corporation GA102 [GeForce RTX 3080] (rev a1)\n02:00.0 VGA compatible controller: NVIDIA Corporation GA102 [GeForce RTX 3080] (rev a1)\n__SHELLSCOPE_END__\n`));
    return;
  }
  if (!allowExec.test(clean)) {
    callback(Buffer.from(`fixture: command not allowed: ${clean}\n`));
    return;
  }
  exec(clean, { cwd, timeout: 5000, windowsHide: true, shell: process.platform === 'win32' ? 'C:\\Windows\\System32\\cmd.exe' : '/bin/sh' }, (error, stdout, stderr) => {
    callback(Buffer.from(`${stdout || ''}${stderr || ''}${error ? `exit=${error.code}\n` : ''}`));
  });
}

function zmodemHeader(name, ...args) {
  return Buffer.from(Zmodem.Header.build(name, ...args).to_hex());
}

function startZmodemSend(stream, root, done) {
  const data = fs.readFileSync(path.join(root, 'zmodem-remote.txt'));
  stream.write(zmodemHeader('ZRQINIT', 0));
  const sentry = new Zmodem.Sentry({
    to_terminal: () => {},
    sender: (octets) => { if (!stream.destroyed) stream.write(Buffer.from(octets)); },
    on_retract: () => {},
    on_detect: (detection) => {
      const session = detection.confirm();
      session.send_offer({ name: 'remote.txt', size: data.length, mtime: Math.floor(Date.now() / 1000), mode: 0o644, files_remaining: 1, bytes_remaining: data.length }).then((transfer) => {
        if (!transfer) return session.close();
        transfer.send(data);
        return transfer.end().then(() => session.close());
      }).then(() => done()).catch(() => done());
    },
  });
  stream.on('data', (data) => sentry.consume(data));
}

function startZmodemReceive(stream, root, done) {
  const session = new Zmodem.Session.Receive();
  session.set_sender((octets) => { if (!stream.destroyed) stream.write(Buffer.from(octets)); });
  session.on('offer', (offer) => {
    const chunks = [];
    offer.accept({ on_input: (chunk) => chunks.push(Buffer.from(chunk)) }).then(() => {
      const name = path.posix.basename(String(offer.get_details().name || 'upload.bin').replace(/\\/g, '/'));
      fs.writeFileSync(path.join(root, name), Buffer.concat(chunks));
    }).catch(() => {});
  });
  session.on('session_end', done);
  session.start();
  stream.on('data', (data) => session.consume(Array.from(data)));
}

export function startFixtureSsh() {
  const x11Events = [];
  const server = new Server({ hostKeys: [keys.private] }, (client) => {
    let authenticated = false;
    client.on('authentication', (ctx) => {
      if (ctx.method === 'password' && ctx.username === 'tester' && ctx.password === 'fixture-pass') {
        authenticated = true;
        return ctx.accept();
      }
      if (ctx.method === 'publickey' && authenticated) return ctx.accept();
      ctx.reject(['password']);
    });
    client.on('ready', () => {
      client.on('session', (accept) => {
        const session = accept();
        session.on('pty', (acceptPty) => acceptPty?.());
        session.on('window-change', (acceptWindow) => acceptWindow?.());
        session.on('x11', (accept, reject, info) => {
          x11Events.push({ type: 'request', info });
          try {
            accept?.();
            client.x11('127.0.0.1', 12345, (error, channel) => {
              if (error) { x11Events.push({ type: 'error', message: error.message }); reject?.(error); return; }
              x11Events.push({ type: 'channel' });
              channel.write('x11-fixture');
              channel.end();
            });
          } catch (error) { x11Events.push({ type: 'exception', message: error.message }); reject?.(); }
        });
        session.on('shell', (acceptShell) => {
          const stream = acceptShell();
          stream.write('Fixture Linux 6.1.0 x86_64\r\nlogin: tester\r\nfixture$ ');
          let buffer = '';
          let shellPath = '/';
          let zmodemActive = false;
          const zmodemDone = () => {
            zmodemActive = false;
            buffer = '';
            if (!stream.destroyed) stream.write('fixture$ ');
          };
          stream.on('data', (data) => {
            if (zmodemActive) return;
            let interrupted = false;
            for (const character of data.toString('utf8')) {
              if (character === '\x03') { buffer = ''; interrupted = true; continue; }
              if (character === '\x15') { buffer = ''; continue; }
              if (character === '\x7f' || character === '\b') { buffer = Array.from(buffer).slice(0, -1).join(''); continue; }
              if (character === '\x1b') continue;
              buffer += character;
            }
            let separator;
            while ((separator = buffer.search(/[\r\n]/)) >= 0) {
              const command = buffer.slice(0, separator);
              const delimiter = buffer[separator];
              let consumed = separator + 1;
              if (delimiter === '\r' && buffer[consumed] === '\n') consumed += 1;
              buffer = buffer.slice(consumed);
              if (!command) continue;
              if (command === 'zmodem-send') {
                zmodemActive = true;
                startZmodemSend(stream, root, zmodemDone);
                return;
              }
              if (command === 'zmodem-receive') {
                zmodemActive = true;
                startZmodemReceive(stream, root, zmodemDone);
                return;
              }
              if (command === 'cd' || command.startsWith('cd ')) {
                const target = command.slice(2).trim() || '~';
                shellPath = target === '~' ? '/' : path.posix.resolve(shellPath, target);
                stream.write('fixture$ ');
                continue;
              }
              const pwdProbe = command.match(/^printf '\\n(__SHELLSCOPE_PWD_[a-f0-9]+__)%s\\n' "\$PWD"$/);
              if (pwdProbe) {
                stream.write(`\n${pwdProbe[1]}${shellPath}\nfixture$ `);
                continue;
              }
              if (command === 'exit') {
                stream.end('logout\r\n');
                stream.exit(0);
                return;
              }
              runCommand(command, root, (output) => {
                stream.write(output);
                stream.write('fixture$ ');
              });
            }
            if (interrupted && !buffer.trim() && !stream.destroyed) stream.write('^C\r\nfixture$ ');
          });
        });
        session.on('exec', (acceptExec, _reject, info) => {
          const stream = acceptExec();
          runCommand(info.command, root, (output) => {
            stream.write(output);
            stream.exit(0);
            stream.end();
          });
        });
        session.on('sftp', (acceptSftp) => {
          const sftp = acceptSftp();
          const debug = process.env.SHELLSCOPE_FIXTURE_DEBUG === '1';
          const trace = (...args) => { if (debug) console.log('[fixture-sftp]', ...args); };
          sftp.on('error', (error) => trace('error', error.message));
          sftp.on('close', () => trace('close'));
          const handles = new Map();
          const dirHandles = new Map();
          let nextHandle = 1;
          sftp.on('OPEN', (reqid, filename, flags, attrsValue) => {
            trace('OPEN', filename, flags, attrsValue);
            try {
              const read = Boolean(flags & 0x1);
              const write = Boolean(flags & 0x2);
              const append = Boolean(flags & 0x4);
              const create = Boolean(flags & 0x8);
              const truncate = Boolean(flags & 0x10);
              const exclusive = Boolean(flags & 0x20);
              const mode = typeof attrsValue === 'number' ? attrsValue : attrsValue?.mode ?? 0o666;
              const openFlags = append ? 'a' : write ? (create ? (truncate ? 'w' : 'a') : 'r+') : read ? 'r' : 'r+';
              const fd = fs.openSync(remotePath(filename), openFlags, mode);
              const handle = nextHandle++;
              handles.set(handle, fd);
              sftp.handle(reqid, Buffer.from(handle.toString()));
            } catch (error) {
              sftp.status(reqid, exclusive ? 4 : 2, error.message);
            }
          });
          sftp.on('CLOSE', (reqid, handle) => {
            trace('CLOSE', handle.toString());
            const id = Number(handle.toString());
            const fd = handles.get(id);
            if (fd !== undefined) fs.closeSync(fd);
            handles.delete(id);
            dirHandles.delete(id);
            sftp.status(reqid, 0);
          });
          sftp.on('READ', (reqid, handle, offset, length) => {
            trace('READ', handle.toString(), offset, length);
            const fd = handles.get(Number(handle.toString()));
            if (fd === undefined) return sftp.status(reqid, 4, 'bad handle');
            const buffer = Buffer.alloc(length);
            const read = fs.readSync(fd, buffer, 0, length, offset);
            if (read === 0) return sftp.status(reqid, 1, 'EOF');
            sftp.data(reqid, buffer.subarray(0, read));
          });
          sftp.on('WRITE', (reqid, handle, offset, data) => {
            trace('WRITE', handle.toString(), offset, data.length);
            const fd = handles.get(Number(handle.toString()));
            if (fd === undefined) return sftp.status(reqid, 4, 'bad handle');
            fs.writeSync(fd, data, 0, data.length, offset);
            sftp.status(reqid, 0);
          });
          sftp.on('FSTAT', (reqid, handle) => {
            const fd = handles.get(Number(handle.toString()));
            try { sftp.attrs(reqid, attrs(fs.realpathSync(`/proc/self/fd/${fd}`))); }
            catch { sftp.attrs(reqid, attrs(remotePath('/welcome.txt'))); }
          });
          sftp.on('FSETSTAT', (reqid, handle, attrsValue) => {
            trace('FSETSTAT', handle.toString(), attrsValue.mode);
            const fd = handles.get(Number(handle.toString()));
            try {
              if (fd !== undefined && attrsValue.mode !== undefined) fs.fchmodSync(fd, attrsValue.mode);
              sftp.status(reqid, 0);
            } catch (error) { sftp.status(reqid, 3, error.message); }
          });
          sftp.on('SETSTAT', (reqid, filename, attrsValue) => {
            try {
              if (attrsValue.mode !== undefined) fs.chmodSync(remotePath(filename), attrsValue.mode);
              sftp.status(reqid, 0);
            } catch (error) { sftp.status(reqid, 3, error.message); }
          });
          sftp.on('STAT', (reqid, filename) => {
            try { sftp.attrs(reqid, attrs(remotePath(filename))); }
            catch { sftp.status(reqid, 2, 'not found'); }
          });
          sftp.on('LSTAT', (reqid, filename) => sftp.emit('STAT', reqid, filename));
          sftp.on('OPENDIR', (reqid, dirname) => {
            try {
              const target = remotePath(dirname);
              if (!fs.statSync(target).isDirectory()) throw new Error('not a directory');
              const handle = nextHandle++;
              dirHandles.set(handle, { path: target, offset: 0 });
              sftp.handle(reqid, Buffer.from(handle.toString()));
            } catch {
              sftp.status(reqid, 2, 'not found');
            }
          });
          sftp.on('READDIR', (reqid, handle) => {
            const state = dirHandles.get(Number(handle.toString()));
            if (!state) return sftp.status(reqid, 4, 'bad handle');
            const names = fs.readdirSync(state.path);
            const page = names.slice(state.offset, state.offset + 64);
            state.offset += page.length;
            if (!page.length) return sftp.status(reqid, 1, 'EOF');
            const entries = page.map((name) => {
              const full = path.join(state.path, name);
              const stat = fs.statSync(full);
              const prefix = stat.isDirectory() ? 'd' : '-';
              return { filename: name, longname: `${prefix}rw-r--r-- 1 user group ${String(stat.size).padStart(10)} ${name}`, attrs: attrs(full) };
            });
            sftp.name(reqid, entries);
          });
          sftp.on('MKDIR', (reqid, dirname) => {
            try { fs.mkdirSync(remotePath(dirname)); sftp.status(reqid, 0); }
            catch (error) { sftp.status(reqid, 3, error.message); }
          });
          sftp.on('RMDIR', (reqid, dirname) => {
            try { fs.rmdirSync(remotePath(dirname)); sftp.status(reqid, 0); }
            catch (error) { sftp.status(reqid, 3, error.message); }
          });
          sftp.on('REMOVE', (reqid, filename) => {
            try { fs.unlinkSync(remotePath(filename)); sftp.status(reqid, 0); }
            catch (error) { sftp.status(reqid, 3, error.message); }
          });
          sftp.on('UNLINK', (reqid, filename) => sftp.emit('REMOVE', reqid, filename));
          sftp.on('RENAME', (reqid, oldPath, newPath) => {
            try { fs.renameSync(remotePath(oldPath), remotePath(newPath)); sftp.status(reqid, 0); }
            catch (error) { sftp.status(reqid, 3, error.message); }
          });
          sftp.on('CHMOD', (reqid, filename, mode) => {
            try { fs.chmodSync(remotePath(filename), mode); sftp.status(reqid, 0); }
            catch (error) { sftp.status(reqid, 3, error.message); }
          });
          sftp.on('REALPATH', (reqid, filename) => {
            try {
              const target = remotePath(filename);
              const relative = path.relative(root, target).split(path.sep).join('/');
              sftp.name(reqid, relative ? `/${relative}` : '/');
            } catch {
              sftp.status(reqid, 2, 'not found');
            }
          });
        });
      });
    });
    client.on('error', () => {});
    client.on('end', () => {});
  });
  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => resolve({
      server,
      root,
      port: server.address().port,
      hostKey: keys.public,
      x11Events,
      close: () => new Promise((done) => server.close(done)),
    }));
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const fixture = await startFixtureSsh();
  console.log(JSON.stringify({ port: fixture.port, root: fixture.root, hostKey: fixture.hostKey }));
}
