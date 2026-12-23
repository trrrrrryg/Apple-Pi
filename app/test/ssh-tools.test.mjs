import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import ssh2 from 'ssh2';
import { createSshService } from '../main/ssh-service.js';
import {
  createSshTools,
  createSshContextPrompt,
  SSH_READ_ONLY_TOOL_NAMES,
  SSH_ACTION_TOOL_NAMES,
  SSH_INTENT_PATTERN,
} from '../main/ssh-tools.js';
import { installTurnControls } from '../main/turn-controls.js';

const { Server, utils } = ssh2;
const SFTP_STATUS = utils.sftp.STATUS_CODE;
const storage = {
  isEncryptionAvailable: () => true,
  encryptString: (s) => Buffer.from(s),
  decryptString: (b) => b.toString(),
};

async function createSshSftpFixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ssh-tools-test-'));
  const files = new Map(); // posix path -> Buffer
  const dirs = new Set(['/', '/home', '/home/tester']);
  const handles = new Map();
  let nextHandle = 1;
  let lastExecCommand = '';

  const normalizePosix = (p) => {
    const raw = String(p || '/');
    if (raw === '.') return '/home/tester';
    return path.posix.normalize(raw.startsWith('/') ? raw : `/home/tester/${raw}`);
  };

  const server = new Server({ hostKeys: [utils.generateKeyPairSync('ed25519').private] }, (client) => {
    client.on('error', () => {});
    client.on('authentication', (ctx) => {
      if (ctx.method === 'password' && ctx.username === 'tester' && ctx.password === 'secret-pass') {
        return ctx.accept();
      }
      ctx.reject();
    });
    client.on('ready', () => {
      client.on('session', (accept) => {
        const session = accept();
        session.on('exec', (acceptExec, _rejectExec, info) => {
          lastExecCommand = info.command;
          const stream = acceptExec();
          if (info.command.includes('__SLEEP__')) {
            const timer = setTimeout(() => {
              stream.write('late');
              stream.exit(0);
              stream.end();
            }, 5000);
            stream.on('close', () => clearTimeout(timer));
            return;
          }
          if (info.command.includes('__BIG__')) {
            stream.write('A'.repeat(4000));
            stream.stderr.write('E'.repeat(1000));
            stream.exit(0);
            stream.end();
            return;
          }
          stream.write(`CMD=${info.command}`);
          stream.stderr.write('warn-line');
          stream.exit(0);
          stream.end();
        });
        session.on('sftp', (acceptSftp) => {
          const sftp = acceptSftp();
          sftp.on('REALPATH', (reqid, reqPath) => {
            sftp.name(reqid, [{ filename: normalizePosix(reqPath), longname: '', attrs: {} }]);
          });
          sftp.on('STAT', (reqid, reqPath) => {
            const p = normalizePosix(reqPath);
            if (dirs.has(p)) {
              return sftp.attrs(reqid, { mode: 0o040755, size: 0, uid: 1000, gid: 1000, atime: 0, mtime: 0 });
            }
            if (files.has(p)) {
              return sftp.attrs(reqid, { mode: 0o100644, size: files.get(p).length, uid: 1000, gid: 1000, atime: 0, mtime: 0 });
            }
            sftp.status(reqid, SFTP_STATUS.NO_SUCH_FILE);
          });
          sftp.on('MKDIR', (reqid, reqPath) => {
            const p = normalizePosix(reqPath);
            dirs.add(p);
            sftp.status(reqid, SFTP_STATUS.OK);
          });
          sftp.on('OPEN', (reqid, reqPath, flags) => {
            const p = normalizePosix(reqPath);
            const isWrite = (flags & utils.sftp.OPEN_MODE.WRITE) !== 0;
            if (!isWrite && !files.has(p)) {
              return sftp.status(reqid, SFTP_STATUS.NO_SUCH_FILE);
            }
            if (isWrite) {
              files.set(p, Buffer.alloc(0));
            }
            const id = Buffer.from(String(nextHandle++));
            handles.set(id.toString('hex'), { path: p, write: isWrite });
            sftp.handle(reqid, id);
          });
          sftp.on('WRITE', (reqid, handle, offset, data) => {
            const entry = handles.get(handle.toString('hex'));
            if (!entry) return sftp.status(reqid, SFTP_STATUS.FAILURE);
            const prev = files.get(entry.path) || Buffer.alloc(0);
            const end = Math.max(prev.length, offset + data.length);
            const next = Buffer.alloc(end);
            prev.copy(next);
            data.copy(next, offset);
            files.set(entry.path, next);
            sftp.status(reqid, SFTP_STATUS.OK);
          });
          sftp.on('READ', (reqid, handle, offset, length) => {
            const entry = handles.get(handle.toString('hex'));
            if (!entry) return sftp.status(reqid, SFTP_STATUS.FAILURE);
            const buf = files.get(entry.path) || Buffer.alloc(0);
            if (offset >= buf.length) return sftp.status(reqid, SFTP_STATUS.EOF);
            sftp.data(reqid, buf.subarray(offset, offset + length));
          });
          sftp.on('CLOSE', (reqid, handle) => {
            handles.delete(handle.toString('hex'));
            sftp.status(reqid, SFTP_STATUS.OK);
          });
        });
      });
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const service = createSshService({
    directory: path.join(dir, 'ssh'),
    safeStorage: storage,
    confirmHost: async () => true,
  });
  const controller = {
    getService: () => service,
    connectSaved: (id) => service.connectSaved(id),
    disconnect: () => service.disconnect(),
    active: () => Boolean(service.status().connected),
  };

  t.after(async () => {
    service.disconnect();
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(dir, { recursive: true, force: true });
  });

  return {
    dir,
    port,
    service,
    controller,
    files,
    dirs,
    getLastExec: () => lastExecCommand,
  };
}

test('execCapture supports cwd, truncation, timeout and abort signal', async (t) => {
  const fx = await createSshSftpFixture(t);
  await assert.rejects(fx.service.execCapture('whoami'), /未连接/);

  await fx.service.connect({
    host: '127.0.0.1',
    port: fx.port,
    username: 'tester',
    password: 'secret-pass',
    mode: 'password',
    name: '测试节点',
  });

  assert.equal(fx.service.status().connected, true);
  assert.equal(fx.service.isBusy(), false);

  const ok = await fx.service.execCapture('ls -la', { cwd: "/srv/my'app" });
  assert.equal(ok.exitCode, 0);
  assert.equal(ok.timedOut, false);
  assert.ok(ok.stdout.includes("cd '/srv/my'\\''app' && ls -la"));
  assert.equal(ok.stderr, 'warn-line');
  assert.equal(fx.getLastExec(), "cd '/srv/my'\\''app' && ls -la");
  assert.equal(fx.service.isBusy(), false);

  const trunc = await fx.service.execCapture('__BIG__', { maxOutputBytes: 1024 });
  assert.equal(trunc.truncated, true);
  assert.ok(Buffer.byteLength(trunc.stdout, 'utf8') <= 1024);

  const timed = await fx.service.execCapture('__SLEEP__', { timeoutMs: 1000 });
  assert.equal(timed.timedOut, true);
  assert.equal(timed.signal, 'TIMEOUT');
  assert.equal(fx.service.isBusy(), false);

  const ac = new AbortController();
  const promise = fx.service.execCapture('__SLEEP__', { timeoutMs: 10000, signal: ac.signal });
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(fx.service.isBusy(), true);
  ac.abort();
  await assert.rejects(promise, /已取消/);
  assert.equal(fx.service.isBusy(), false);
});

test('SFTP read/write/upload/download work through ssh2 server', async (t) => {
  const fx = await createSshSftpFixture(t);
  await fx.service.connect({
    host: '127.0.0.1',
    port: fx.port,
    username: 'tester',
    password: 'secret-pass',
    mode: 'password',
  });

  const wrote = await fx.service.writeRemoteFile('~/app/config.json', '{"env":"prod"}');
  assert.equal(wrote.path, '/home/tester/app/config.json');
  assert.ok(wrote.bytes > 0);

  const read = await fx.service.readRemoteFile('~/app/config.json');
  assert.equal(read.path, '/home/tester/app/config.json');
  assert.equal(read.content, '{"env":"prod"}');
  assert.equal(read.truncated, false);

  const big = 'x'.repeat(3000);
  await fx.service.writeRemoteFile('/home/tester/big.log', big);
  const readTrunc = await fx.service.readRemoteFile('/home/tester/big.log', { maxBytes: 1024 });
  assert.equal(readTrunc.truncated, true);
  assert.equal(readTrunc.content.length, 1024);

  // Local directory upload skips node_modules and .git
  const localDir = path.join(fx.dir, 'deploy-src');
  await fs.mkdir(path.join(localDir, 'node_modules', 'pkg'), { recursive: true });
  await fs.mkdir(path.join(localDir, '.git'), { recursive: true });
  await fs.mkdir(path.join(localDir, 'src'), { recursive: true });
  await fs.writeFile(path.join(localDir, 'index.js'), 'console.log(1);');
  await fs.writeFile(path.join(localDir, 'src', 'app.js'), 'export default 42;');
  await fs.writeFile(path.join(localDir, 'node_modules', 'pkg', 'skip.js'), 'skip');
  await fs.writeFile(path.join(localDir, '.git', 'HEAD'), 'ref');

  const uploaded = await fx.service.uploadPath(localDir, '/srv/site');
  assert.equal(uploaded.type, 'directory');
  assert.equal(uploaded.filesUploaded, 2);
  assert.equal(uploaded.skippedCount, 2);
  assert.equal(fx.files.get('/srv/site/index.js').toString(), 'console.log(1);');
  assert.equal(fx.files.get('/srv/site/src/app.js').toString(), 'export default 42;');
  assert.equal(fx.files.has('/srv/site/node_modules/pkg/skip.js'), false);

  const dlTarget = path.join(fx.dir, 'downloads', 'config.json');
  const dl = await fx.service.downloadFile('~/app/config.json', dlTarget);
  assert.equal(dl.bytes, Buffer.byteLength('{"env":"prod"}'));
  assert.equal(await fs.readFile(dlTarget, 'utf8'), '{"env":"prod"}');
});

test('ssh-tools expose safe status, saved connect, exec, file ops and prompt context', async (t) => {
  const fx = await createSshSftpFixture(t);
  await fx.service.connect({
    host: '127.0.0.1',
    port: fx.port,
    username: 'tester',
    password: 'secret-pass',
    mode: 'password',
    name: '线上生产服',
  });
  fx.service.disconnect();

  const workspace = path.join(fx.dir, 'workspace');
  await fs.mkdir(workspace, { recursive: true });
  await fs.writeFile(path.join(workspace, 'hello.txt'), 'hello remote');

  const tools = Object.fromEntries(
    createSshTools({ getSshController: () => fx.controller, getCwd: () => workspace }).map((tool) => [tool.name, tool]),
  );

  // Saved server disconnected: status never leaks password
  const status1 = JSON.parse((await tools.ssh_status.execute('1', {})).content[0].text);
  assert.equal(status1.connected, false);
  assert.equal(status1.savedServers.length, 1);
  assert.equal('password' in status1.savedServers[0], false);
  assert.ok(!JSON.stringify(status1).includes('secret-pass'));

  assert.match(createSshContextPrompt(status1, 1), /已保存 1 台 SSH 服务器/);
  assert.equal(SSH_INTENT_PATTERN.test('帮我查一下远程服务器日志'), true);
  assert.equal(SSH_INTENT_PATTERN.test('写一个二分查找'), false);

  // Auto-select single saved server
  const connRes = JSON.parse((await tools.ssh_connect.execute('2', {})).content[0].text);
  assert.equal(connRes.connected, true);
  assert.equal(connRes.activeServer.name, '线上生产服');

  const liveStatus = fx.service.status();
  assert.match(createSshContextPrompt(liveStatus, 1), /线上生产服/);
  assert.match(createSshContextPrompt(liveStatus, 1), /ssh_exec/);

  const execRes = await tools.ssh_exec.execute('3', { command: 'docker ps', cwd: '/opt/app' });
  assert.ok(execRes.content[0].text.includes('目标服务器: tester@127.0.0.1'));
  assert.ok(execRes.content[0].text.includes('exitCode=0'));
  assert.ok(execRes.content[0].text.includes('docker ps'));

  await tools.ssh_write_file.execute('4', { remotePath: '/etc/demo.conf', content: 'port=8080' });
  const readRes = await tools.ssh_read_file.execute('5', { remotePath: '/etc/demo.conf' });
  assert.ok(readRes.content[0].text.includes('port=8080'));

  const upRes = JSON.parse((await tools.ssh_transfer.execute('6', {
    direction: 'upload',
    localPath: 'hello.txt',
    remotePath: '/tmp/hello.txt',
  })).content[0].text);
  assert.equal(upRes.filesUploaded, 1);
  assert.equal(fx.files.get('/tmp/hello.txt').toString(), 'hello remote');

  assert.equal(SSH_READ_ONLY_TOOL_NAMES.has('ssh_status'), true);
  assert.equal(SSH_READ_ONLY_TOOL_NAMES.has('ssh_connect'), true);
  assert.equal(SSH_READ_ONLY_TOOL_NAMES.has('ssh_disconnect'), true);
  assert.equal(SSH_READ_ONLY_TOOL_NAMES.has('ssh_read_file'), true);
  assert.equal(SSH_ACTION_TOOL_NAMES.has('ssh_exec'), true);
  assert.equal(SSH_ACTION_TOOL_NAMES.has('ssh_write_file'), true);
  assert.equal(SSH_ACTION_TOOL_NAMES.has('ssh_transfer'), true);

  // Disconnect and confirm prompt lists saved server safely without password
  const discRes = JSON.parse((await tools.ssh_disconnect.execute('7', {})).content[0].text);
  assert.equal(discRes.connected, false);
  const promptText = createSshContextPrompt(fx.service.status(), status1.savedServers);
  assert.match(promptText, /线上生产服/);
  assert.match(promptText, /自动连接/);
  assert.ok(!promptText.includes('secret-pass'));

  // Calling ssh_exec while disconnected auto-connects the sole saved server
  const autoExecRes = await tools.ssh_exec.execute('8', { command: 'uptime' });
  assert.ok(autoExecRes.content[0].text.includes('exitCode=0'));
  assert.ok(autoExecRes.content[0].text.includes('uptime'));
  assert.equal(fx.service.status().connected, true);

  // Disconnect and verify ssh_read_file also auto-connects
  await tools.ssh_disconnect.execute('9', {});
  assert.equal(fx.service.status().connected, false);
  const autoRead = await tools.ssh_read_file.execute('10', { remotePath: '/etc/demo.conf', server: '线上生产服' });
  assert.ok(autoRead.content[0].text.includes('port=8080'));
  assert.equal(fx.service.status().connected, true);
});

test('turn-controls blocks ssh_exec when forbidCommands is enabled', async () => {
  const sshExecTool = {
    name: 'ssh_exec',
    execute: async () => ({ content: [{ type: 'text', text: 'ran' }] }),
  };
  const session = {
    agent: {
      state: { tools: [sshExecTool] },
      transformContext: async (m) => m,
      beforeToolCall: async () => undefined,
    },
  };
  const runtime = { forbidCommands: true, cwd: process.cwd(), abortRequested: false };
  installTurnControls(session, runtime);
  const gate = await session.agent.beforeToolCall({ toolCall: { name: 'ssh_exec' } });
  assert.equal(gate?.block, true);
  await assert.rejects(sshExecTool.execute('call-1', { command: 'rm -rf /' }), /禁止执行命令/);
});
