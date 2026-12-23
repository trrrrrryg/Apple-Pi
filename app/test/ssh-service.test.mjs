import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import ssh2 from 'ssh2';
const { Server, utils } = ssh2;
import { createSshService } from '../main/ssh-service.js';

const storage = { isEncryptionAvailable: () => true, encryptString: s => Buffer.from(s), decryptString: b => b.toString() };
const execFileAsync = promisify(execFile);
async function fixture(t, { shell, acceptedKeyUser = 'tester' } = {}) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'ssh-service-'));
  let deployed = null, deploymentCount = 0;
  const server = new Server({ hostKeys: [utils.generateKeyPairSync('ed25519').private] }, (client) => {
    client.on('error', () => {});
    client.on('authentication', ctx => {
      if (ctx.method === 'password') return ctx.username === 'tester' && ctx.password === 'secret' ? ctx.accept() : ctx.reject();
      if (ctx.method === 'publickey' && ctx.username === acceptedKeyUser && deployed && ctx.key.data.equals(deployed)) {
        if (!ctx.signature || utils.parseKey(`ssh-ed25519 ${ctx.key.data.toString('base64')}`).verify(ctx.blob, ctx.signature, ctx.hashAlgo) === true) return ctx.accept();
      }
      ctx.reject();
    });
    client.on('ready', () => client.on('session', accept => {
      const session = accept();
      session.on('exec', async (acceptExec, rejectExec, info) => {
        const stream = acceptExec();
        if (info.command.includes('authorized_keys')) {
          deploymentCount++;
          const match = info.command.match(/ssh-ed25519 ([A-Za-z0-9+/=]+)/);
          if (!match) { stream.exit(1); stream.end(); return; }
          if (shell) {
            try {
              await execFileAsync(shell, ['-c', info.command], { env: { ...process.env, HOME: directory.replace(/\\/g, '/') } });
            } catch (error) { stream.stderr.write(String(error)); stream.exit(1); stream.end(); return; }
          }
          deployed = Buffer.from(match[1], 'base64');
          stream.exit(0); stream.end();
        } else {
          stream.write('hello'); stream.stderr.write('warning'); stream.exit(7); stream.end();
        }
      });
    }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const events = [], confirmations = [];
  const make = (overrides = {}) => createSshService({ directory, safeStorage: storage, confirmHost: async info => { confirmations.push(info); return true; }, notify: event => events.push(event), ...overrides });
  const services = [];
  const service = (overrides) => { const s = make(overrides); services.push(s); return s; };
  t.after(async () => { for (const s of services) s.disconnect(); await new Promise(resolve => server.close(resolve)); await fs.rm(directory, { recursive: true, force: true }); });
  return { directory, port, events, confirmations, service, deployments: () => deploymentCount };
}

test('password, deployment and key connection use persistent identity and host pin', async t => {
  const f = await fixture(t), s = f.service();
  assert.equal(await s.publicKey(), '');
  const [key, again] = await Promise.all([s.generate(), s.generate()]);
  assert.match(key, /^ssh-ed25519 /); assert.equal(key, again);
  const options = { host: '127.0.0.1', port: f.port, username: 'tester' };
  assert.deepEqual(await s.connect({ ...options, mode: 'password', password: 'secret' }), options);
  assert.deepEqual(await s.run('example'), { code: 7, signal: null });
  assert.ok(f.events.some(e => e.type === 'output' && e.stream === 'stdout' && e.data === 'hello'));
  assert.ok(f.events.some(e => e.type === 'output' && e.stream === 'stderr' && e.data === 'warning'));
  s.disconnect();
  await s.connect({ ...options, mode: 'deploy', password: 'secret' });
  assert.equal(f.deployments(), 1); s.disconnect();
  await s.connect({ ...options, mode: 'key' }); s.disconnect();
  assert.equal(f.confirmations.length, 1);
  assert.equal(await f.service().publicKey(), key);
});

test('deployment preserves an unterminated existing key and is idempotent in an isolated HOME', async t => {
  const shell = process.platform === 'win32' ? 'C:/Program Files/Git/bin/bash.exe' : '/bin/sh';
  try { await fs.access(shell); } catch { return t.skip(`POSIX shell unavailable: ${shell}`); }
  const f = await fixture(t, { shell }), s = f.service();
  const home = f.directory.replace(/\\/g, '/');
  assert.notEqual(path.resolve(f.directory), path.resolve(os.homedir()));
  assert.equal(path.dirname(path.resolve(f.directory)), path.resolve(os.tmpdir()));
  const probeCommand = process.platform === 'win32' ? 'cygpath -m "$HOME"' : 'printf "%s" "$HOME"';
  const probe = await execFileAsync(shell, ['-c', probeCommand], { env: { ...process.env, HOME: home } });
  assert.equal(path.resolve(probe.stdout.trim()), path.resolve(f.directory));
  const sshDir = path.join(f.directory, '.ssh'), authorized = path.join(sshDir, 'authorized_keys');
  await fs.mkdir(sshDir);
  const existing = 'ssh-ed25519 existing-key-without-newline';
  await fs.writeFile(authorized, existing);
  const key = await s.generate();
  const options = { host: '127.0.0.1', port: f.port, username: 'tester', mode: 'deploy', password: 'secret' };
  await s.connect(options); s.disconnect();
  const first = await fs.readFile(authorized, 'utf8');
  assert.equal(first, `${existing}\n${key}\n`);
  await s.connect(options); s.disconnect();
  assert.equal(await fs.readFile(authorized, 'utf8'), first);
  assert.equal(f.deployments(), 2);
});

test('rejects invalid parameters, bad credentials and changed or rejected host keys', async t => {
  const f = await fixture(t), s = f.service();
  const options = { host: '127.0.0.1', port: f.port, username: 'tester', mode: 'password', password: 'wrong' };
  await assert.rejects(s.connect({ ...options, port: 0 }), /参数无效/);
  await assert.rejects(s.run('id'), /尚未连接/);
  await assert.rejects(s.connect(options), /连接失败/);
  const pin = (await fs.readdir(f.directory)).find(name => name.endsWith('.pin'));
  await fs.writeFile(path.join(f.directory, pin), 'SHA256:changed');
  await assert.rejects(s.connect({ ...options, password: 'secret' }), /连接失败/);
  assert.equal(f.confirmations.length, 1);
  await fs.unlink(path.join(f.directory, pin));
  const denied = f.service({ confirmHost: async () => false });
  await assert.rejects(denied.connect({ ...options, password: 'secret' }), /连接失败/);
  assert.equal((await fs.readdir(f.directory)).some(name => name.endsWith('.pin')), false);
});

test('unavailable secure storage and cancellation during host confirmation fail safely', async t => {
  const f = await fixture(t);
  const unavailable = f.service({ safeStorage: { isEncryptionAvailable: () => false } });
  await assert.rejects(unavailable.generate(), /安全存储不可用/);
  let confirm, requested;
  const waiting = new Promise(resolve => { requested = resolve; });
  const s = f.service({ confirmHost: () => new Promise(resolve => { confirm = resolve; requested(); }) });
  const connecting = s.connect({ host: '127.0.0.1', port: f.port, username: 'tester', mode: 'password', password: 'secret' });
  await waiting;
  await assert.rejects(s.connect({}), /已有 SSH/);
  s.disconnect(); confirm(true);
  await assert.rejects(connecting, /取消/);
  assert.equal((await fs.readdir(f.directory)).some(name => name.endsWith('.pin')), false);
});

test('saves encrypted password server, reconnects via connectSaved, and omits password from public list', async t => {
  const cryptoStorage = {
    isEncryptionAvailable: () => true,
    encryptString: s => Buffer.from(Buffer.from(s, 'utf8').toString('base64')),
    decryptString: b => Buffer.from(b.toString('utf8'), 'base64').toString('utf8'),
  };
  const f = await fixture(t);
  const s = f.service({ safeStorage: cryptoStorage });
  await s.connect({ host: '127.0.0.1', port: f.port, username: 'tester', mode: 'password', password: 'secret', name: '测试主机' });

  const encFile = await fs.readFile(path.join(f.directory, 'ssh-servers.enc'));
  assert.equal(encFile.includes('secret'), false);

  const listWhileConnected = await s.listServers();
  assert.equal(listWhileConnected.length, 1);
  assert.equal(listWhileConnected[0].name, '测试主机');
  assert.equal(listWhileConnected[0].mode, 'password');
  assert.equal(listWhileConnected[0].hasPassword, true);
  assert.equal(listWhileConnected[0].connected, true);
  assert.equal('password' in listWhileConnected[0], false);

  s.disconnect();
  const listAfterDisconnect = await s.listServers();
  assert.equal(listAfterDisconnect[0].connected, false);

  const reconnected = await s.connectSaved(listWhileConnected[0].id);
  assert.equal(reconnected.connected, true);
  assert.equal(reconnected.username, 'tester');
  assert.deepEqual(await s.run('whoami'), { code: 7, signal: null });
  s.disconnect();

  const afterDelete = await s.deleteServer(listWhileConnected[0].id);
  assert.deepEqual(afterDelete, []);
});

test('key mode auto-probes username without user field, supports user@host, and saves server', async t => {
  const f = await fixture(t, { acceptedKeyUser: 'ubuntu' });
  const s = f.service();
  await s.generate();
  // Deploy key first via password on tester so server stores our key
  const deployConn = await fixture(t, { acceptedKeyUser: 'ubuntu' });
  const ds = deployConn.service();
  await ds.generate();
  await ds.connect({ host: '127.0.0.1', port: deployConn.port, username: 'tester', mode: 'deploy', password: 'secret' }).catch(() => {});
  ds.disconnect();

  // Direct key login test with user@host syntax (after deploying via password helper on same fixture)
  const f2 = await fixture(t, { acceptedKeyUser: 'ubuntu' });
  const s2 = f2.service();
  await s2.generate();
  // Trigger deploy path ignoring final reconnect failure because tester!=ubuntu
  await assert.rejects(
    s2.connect({ host: '127.0.0.1', port: f2.port, username: 'tester', mode: 'deploy', password: 'secret', save: false }),
    /连接失败/,
  );

  // Now connect via key with NO username — should auto-probe root (fail) -> ubuntu (succeed) and save ubuntu
  const res = await s2.connect({ host: '127.0.0.1', port: f2.port, mode: 'key', name: '云主机密钥' });
  assert.deepEqual(res, { host: '127.0.0.1', port: f2.port, username: 'ubuntu' });
  const saved = await s2.listServers();
  assert.equal(saved.length, 1);
  assert.equal(saved[0].mode, 'key');
  assert.equal(saved[0].username, 'ubuntu');
  assert.equal(saved[0].connected, true);
  s2.disconnect();

  // Reconnect using user@host format with empty username
  const res2 = await s2.connect({ host: 'ubuntu@127.0.0.1', port: f2.port, mode: 'key' });
  assert.deepEqual(res2, { host: '127.0.0.1', port: f2.port, username: 'ubuntu' });
  s2.disconnect();
  const re = await s2.connectSaved(saved[0].id);
  assert.equal(re.connected, true);
  assert.equal(re.username, 'ubuntu');
  s2.disconnect();
});


