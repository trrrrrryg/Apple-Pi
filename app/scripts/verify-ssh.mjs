import ssh2 from 'ssh2';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export async function verifySsh({ profile, send, evaluate, until, screenshot }) {
  const pair = ssh2.utils.generateKeyPairSync('ed25519');
  let deployed;
  const connections = new Set();
  const srv = new ssh2.Server({ hostKeys: [pair.private] }, (client) => {
    connections.add(client);
    client.on('error', () => {});
    client.on('close', () => connections.delete(client));
    client.on('authentication', (ctx) => {
      if (ctx.username === 'tester' && ctx.method === 'password' && ctx.password === 'test-password') return ctx.accept();
      if (ctx.method === 'publickey' && ctx.username === 'ubuntu' && deployed && ctx.key.data.equals(deployed.getPublicSSH())
        && (!ctx.signature || deployed.verify(ctx.blob, ctx.signature, ctx.hashAlgo) === true)) {
        return ctx.accept();
      }
      ctx.reject();
    });
    client.on('ready', () => client.on('session', (accept) => accept().on('exec', (run, _deny, info) => {
      const stream = run();
      if (info.command === 'whoami') stream.write('远程测试成功');
      else if (info.command === 'wait') return;
      stream.exit(0);
      stream.end();
    })));
  });

  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  try {
    const port = srv.address().port;
    const hash = (v) => createHash('sha256').update(v);
    const dir = path.join(profile, 'ssh');
    await fs.mkdir(dir, { recursive: true });
    const filename = 'ssh-host-' + hash(JSON.stringify(['127.0.0.1', port])).digest('hex') + '.pin';
    await fs.writeFile(
      path.join(dir, filename),
      'SHA256:' + hash(ssh2.utils.parseKey(pair.private).getPublicSSH()).digest('base64').replace(/=+$/, ''),
    );

    await send('Emulation.setDeviceMetricsOverride', { width: 760, height: 720, deviceScaleFactor: 1, mobile: false });
    const run = (code) => evaluate('(()=>{const q=id=>document.getElementById(id);' + code + '})()');
    const open = () => run("q('btn-open-settings').click();document.querySelector('[data-tab=ssh]').click();");

    assert(await run("return !document.querySelector('[data-terminal-type=ssh]') && q('settings-overlay').contains(q('ssh-view'))"));
    await open();

    // 确认顶部存在两个目录按钮
    assert(await run("return q('ssh-tab-connect').textContent.trim()==='远程连接' && q('ssh-tab-servers').textContent.includes('已保存服务器')"));

    // 切标签或关闭设置应清空未提交密码
    assert(await run("q('ssh-password').value='temporary';document.querySelector('[data-tab=general]').click();return !q('ssh-password').value"));
    assert(await run("document.querySelector('[data-tab=ssh]').click();q('ssh-password').value='temporary';q('btn-close-settings').click();return !q('ssh-password').value"));
    await open();
    await delay(300);
    assert(await run("return q('ssh-host').getBoundingClientRect().width>80 && q('ssh-view').scrollWidth<=q('ssh-view').clientWidth+1"));
    await screenshot('ssh-form');

    // 1. 密码登录并自动加密保存
    await run(`q('ssh-name').value='密码测试服';q('ssh-host').value='127.0.0.1';q('ssh-port').value=${port};q('ssh-mode').value='password';q('ssh-mode').onchange();q('ssh-user').value='tester';q('ssh-password').value='test-password';q('ssh-connect').click();`);
    await until(() => run("if(!q('ssh-error').hidden)throw Error(q('ssh-error').textContent);return !q('ssh-console').hidden"));
    assert(await run("return !q('ssh-password').value && !JSON.stringify(localStorage).includes('test-password')"));
    const encData = await fs.readFile(path.join(dir, 'ssh-servers.enc'));
    assert.equal(encData.includes('test-password'), false);

    // 切换至“已保存服务器”查看已连接状态
    await run("q('ssh-tab-servers').click()");
    await until(() => run("return q('ssh-server-list').textContent.includes('密码测试服') && q('ssh-server-list').textContent.includes('已连接')"));
    await screenshot('ssh-servers-connected');

    // 在已保存服务器中点击断开，状态变为未连接，再点击连接直接免密重连
    await run("q('ssh-server-list').querySelector('.ssh-server-card button:not(.ssh-btn-primary)').click()");
    await until(() => run("return q('ssh-server-list').textContent.includes('未连接')"));
    await run("q('ssh-server-list').querySelector('.ssh-server-card .ssh-btn-primary').click()");
    await until(() => run("if(!q('ssh-servers-error').hidden)throw Error(q('ssh-servers-error').textContent);return !q('ssh-console').hidden"));
    await run("q('ssh-command').value='whoami';q('ssh-exec').requestSubmit();");
    await until(() => run("return q('ssh-output').textContent.includes('远程测试成功') && q('ssh-stop').disabled"));
    await run("q('ssh-disconnect').click();");
    await delay(180);

    // 2. 切换密钥登录：用户名和密码输入框应自动隐藏
    await run("q('ssh-mode').value='key';q('ssh-mode').onchange();");
    assert(await run("return q('ssh-user-row').hidden && q('ssh-password-row').hidden && !q('ssh-identity').hidden && q('ssh-connect').disabled"));
    await run("q('ssh-copy').click()");
    await until(() => run("return q('ssh-key').value.startsWith('ssh-ed25519 ') && !q('ssh-connect').disabled"));
    const pubKey = await run("return q('ssh-key').value.trim()");
    deployed = ssh2.utils.parseKey(pubKey);
    await run(`q('ssh-name').value='密钥测试服';q('ssh-host').value='127.0.0.1';q('ssh-port').value=${port};q('ssh-connect').click();`);
    await until(() => run("if(!q('ssh-error').hidden)throw Error(q('ssh-error').textContent);return !q('ssh-console').hidden"));
    await run("q('ssh-command').value='whoami';q('ssh-exec').requestSubmit();");
    await until(() => run("return q('ssh-output').textContent.includes('远程测试成功') && q('ssh-stop').disabled"));
    await delay(250);
    await screenshot('ssh-console');

    // 验证密钥服务器也已出现在“已保存服务器”中且显示 ubuntu@127.0.0.1 & 已连接
    await run("q('ssh-tab-servers').click()");
    await until(() => run("return q('ssh-server-list').textContent.includes('密钥测试服') && q('ssh-server-list').textContent.includes('ubuntu@127.0.0.1') && q('ssh-server-list').textContent.includes('密钥登录')"));
    assert(!(await fs.readFile(path.join(dir, 'ssh-identity.enc'))).includes('PRIVATE KEY'));

    await run("q('ssh-server-list').querySelector('.ssh-btn-danger').click()");
    await delay(150);
    assert.equal(await run("return q('ssh-server-list').querySelectorAll('.ssh-server-card').length"), 1);

    await run("q('ssh-tab-connect').click();q('ssh-disconnect').click();");
    await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
    await delay(250);
    await screenshot('ssh-key');
    await run("q('btn-close-settings').click()");
    await send('Emulation.clearDeviceMetricsOverride');
    console.log('PASS SSH password save/reconnect, key-only probe/save, saved servers panel, delete');
  } finally {
    for (const c of connections) c.end();
    srv.close();
  }
}
