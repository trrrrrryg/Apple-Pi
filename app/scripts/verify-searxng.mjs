// 真实环境验证 SearXNG 服务管理：node scripts/verify-searxng.mjs [userDataDir] [--cycle]
// 不带 --cycle 只做状态检查；带 --cycle 会停止、重新启动、再停止并最终重新启动本地服务。
import path from 'node:path';
import os from 'node:os';
import { createSearxngService } from '../main/searxng-service.js';

const args = process.argv.slice(2);
const cycle = args.includes('--cycle');
const dataDir = args.find((arg) => !arg.startsWith('--')) || path.join(os.homedir(), 'AppData', 'Roaming', 'pi-desktop-agent-stable');

const service = createSearxngService({ dataDir });
const show = async (label) => {
  const status = await service.status();
  console.log(`${label}: running=${status.running} latency=${status.latencyMs ?? '-'}ms pid=${status.pid ?? '-'} engines=${status.enabledEngines ?? '-'} version=${status.version ?? '-'} managedByApp=${status.managedByApp} dirOk=${status.dirExists}/${status.configExists}/${status.pythonExists}`);
  return status;
};

console.log('settings:', await service.getSettings());
const before = await show('before');
if (cycle) {
  const stopped = await service.stop();
  console.log('stop():', stopped);
  await show('after stop');
  const started = await service.start();
  console.log('start(): ok=%s alreadyRunning=%s childPid=%s', started.ok, started.alreadyRunning, service._spawnedProcess()?.pid ?? '-');
  await show('after start');
  await service.dispose();
  await show('after dispose');
  if (!before.running) process.exit(0);
  await service.start();
  await show('final (left running)');
}
