import ssh2 from 'ssh2';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';

export async function verifySsh({profile,send,evaluate,until,screenshot}) {
  const pair = ssh2.utils.generateKeyPairSync('ed25519');
  let deployed;
  const connections = new Set();
  const srv = new ssh2.Server({hostKeys:[pair.private]}, client=>{
    connections.add(client);
    client.on('error',()=>{});
    client.on('close',()=>connections.delete(client));
    client.on('authentication',ctx=>{
      if(ctx.username==='tester' && ctx.method==='password' && ctx.password==='test-password') return ctx.accept();
      if(ctx.method==='publickey' && deployed && ctx.key.data.equals(deployed.getPublicSSH()) &&
        (!ctx.signature || deployed.verify(ctx.blob,ctx.signature,ctx.hashAlgo)===true)) return ctx.accept();
      ctx.reject();
    });
    client.on('ready',()=>client.on('session',accept=>accept().on('exec',(run,deny,info)=>{
      const stream=run();
      const match=info.command.match(/ssh-ed25519 [A-Za-z0-9+/=]+/);
      if(match) deployed=ssh2.utils.parseKey(match[0]);
      else if(info.command==='whoami') stream.write('远程测试成功');
      else if(info.command==='wait') return;
      stream.exit(0);stream.end();
    })));
  });
  await new Promise(resolve=>srv.listen(0,'127.0.0.1',resolve));
  try {
    const port=srv.address().port;
    const hash=v=>createHash('sha256').update(v);
    const dir=path.join(profile,'ssh');
    await fs.mkdir(dir,{recursive:true});
    const filename='ssh-host-'+hash(JSON.stringify(['127.0.0.1',port])).digest('hex')+'.pin';
    await fs.writeFile(path.join(dir,filename),'SHA256:'+hash(ssh2.utils.parseKey(pair.private).getPublicSSH()).digest('base64').replace(/=+$/,''));
    await send('Emulation.setDeviceMetricsOverride',{width:760,height:720,deviceScaleFactor:1,mobile:false});
    const run=code=>evaluate('(()=>{const q=id=>document.getElementById(id);'+code+'})()');
    assert(await run("return !document.querySelector('[data-terminal-type=ssh]') && q('settings-overlay').contains(q('ssh-view'))"));
    const open = () => run("q('btn-open-settings').click();document.querySelector('[data-tab=ssh]').click();");
    await open();
    assert(await run("q('ssh-password').value='temporary';document.querySelector('[data-tab=general]').click();return !q('ssh-password').value"));
    assert(await run("document.querySelector('[data-tab=ssh]').click();q('ssh-password').value='temporary';q('btn-close-settings').click();return !q('ssh-password').value"));
    await open();
    await delay(450);
    assert(await run("return q('ssh-host').getBoundingClientRect().width>80 && q('ssh-view').scrollWidth<=q('ssh-view').clientWidth+1"));
    await screenshot('ssh-form');
    await run("q('ssh-host').value='127.0.0.1';q('ssh-user').value='tester';q('ssh-port').value="+port+";");
    for (const mode of ['password','deploy','key']) {
      await run("q('ssh-mode').value='"+mode+"';q('ssh-mode').onchange();if(q('ssh-password').required)q('ssh-password').value='test-password';q('ssh-connect').click();");
      await until(()=>run("if(!q('ssh-error').hidden)throw Error(q('ssh-error').textContent);return !q('ssh-console').hidden"));
      assert(await run("return !q('ssh-password').value && !JSON.stringify(localStorage).includes('test-password')"));
      await run("document.querySelector('[data-tab=general]').click();q('btn-close-settings').click()");
      await open();
      assert(await run("return !q('ssh-console').hidden && q('set-title').textContent==='远程连接'"));
      await run("q('ssh-command').value='whoami';q('ssh-exec').requestSubmit();");
      await until(()=>run("return q('ssh-output').textContent.includes('远程测试成功') && q('ssh-stop').disabled"));
      if(mode==='key'){
        await delay(300);
        await screenshot('ssh-console');
        await run("q('ssh-command').value='wait';q('ssh-exec').requestSubmit();q('ssh-stop').click();");
        await until(()=>run("return q('ssh-stop').disabled"));
      }
      await run("q('ssh-disconnect').click();");
      await delay(180);
    }
    assert(!(await fs.readFile(path.join(dir,'ssh-identity.enc'))).includes('PRIVATE KEY'));
    await send('Emulation.setDeviceMetricsOverride',{width:1280,height:800,deviceScaleFactor:1,mobile:false});
    await delay(350);
    await screenshot('ssh-key');
    await run("q('btn-close-settings').click()");
    await send('Emulation.clearDeviceMetricsOverride');
    console.log('PASS SSH password, deploy, encrypted key reconnect, output, stop, disconnect');
  } finally { for(const c of connections)c.end();srv.close(); }
}
