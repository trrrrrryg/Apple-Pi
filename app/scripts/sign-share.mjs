import { createHash, generateKeyPairSync, sign, createPublicKey } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { createReadStream, existsSync } from 'node:fs';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { signedMessage } from '../main/github-update.js';

// The signing identity stays outside the repository, protected by Windows CurrentUser DPAPI.
const keyDir = path.join(process.env.LOCALAPPDATA, 'ApplePi-Release');
const privatePath = path.join(keyDir,'stable.dpapi');
const publicPath = path.join(import.meta.dirname,'stable-public.txt');
function protect(bytes, operation) {
  const ps = path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');
  const script = "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security; " +
    "$data=[Convert]::FromBase64String([Console]::In.ReadToEnd()); " +
    "[Console]::Write([Convert]::ToBase64String([Security.Cryptography.ProtectedData]::" +
    operation + "($data,$null,'CurrentUser')))";
  const result = spawnSync(ps,['-NoProfile','-NonInteractive','-Command',script],
    {input:bytes.toString('base64'), windowsHide:true});
  if (result.status || !result.stdout?.length) throw Error('无法访问 Windows 发布密钥');
  return Buffer.from(result.stdout.toString().trim(),'base64');
}
const file = process.argv[2];
if (file === '--init') {
  if (existsSync(publicPath) || existsSync(privatePath)) throw Error('已有签名身份，禁止覆盖');
  await mkdir(keyDir,{recursive:true});
  const pair = generateKeyPairSync('ed25519');
  const secret = pair.privateKey.export({format:'der',type:'pkcs8'});
  await writeFile(privatePath,protect(secret,'Protect'),{flag:'wx'});
  secret.fill(0);
  await writeFile(publicPath,pair.publicKey.export({format:'pem',type:'spki'}),{flag:'wx'});
} else {
  const secret = protect(await readFile(privatePath),'Unprotect');
  const key = {key:secret,format:'der',type:'pkcs8'};
  try {
    const pub = createPublicKey(key).export({format:'pem',type:'spki'});
    if (pub.trim() !== (await readFile(publicPath,'utf8')).replaceAll('\r','').trim()) throw Error('发布公钥不匹配');
    if (file !== '--check') {
      const name = path.basename(file);
      if (!/^ApplePi-Full-\d+\.\d+\.\d+-win-x64\.exe$/.test(name)) throw Error('正式版文件名无效');
      const hash = createHash('sha256');
      let size = 0;
      for await (const chunk of createReadStream(file)) { hash.update(chunk); size += chunk.length; }
      const signature = sign(null,signedMessage(name,size,hash.digest('hex')),key);
      await writeFile(file+'.sig',signature.toString('base64')+'\n');
      console.log('已生成更新签名',name+'.sig');
    }
  } finally { secret.fill(0); }
}
