import { app, dialog, safeStorage } from 'electron';
import path from 'node:path';
import { createSshService } from './ssh-service.js';

// Registered through localIpc, which restricts requests to our own main frame.
export function registerSsh(ipc, getWindow) {
  let current;
  let active = false;

  function dispose() {
    const old = current;
    current = null;
    active = false;
    old?.disconnect();
  }

  function service() {
    if (current) return current;
    const owner = getWindow();
    const valid = () => current === session && getWindow() === owner && !owner.isDestroyed();
    const session = createSshService({
      directory: path.join(app.getPath('userData'), 'ssh'),
      safeStorage,
      async confirmHost({ host, port, fingerprint }) {
        if (!valid()) return false;
        const choice = await dialog.showMessageBox(owner, {
          type: 'question',
          title: 'SSH 主机验证',
          message: '首次连接 ' + host + ':' + port,
          detail: '请向服务器管理员核对以下主机指纹。确认后会保存到本机。\n\n' + fingerprint,
          buttons: ['取消', '信任并连接'],
          defaultId: 0,
          cancelId: 0,
          noLink: true,
        });
        return valid() && choice.response === 1;
      },
      notify(event) {
        if (!valid()) return;
        if (event.type === 'closed') active = false;
        if (event.type === 'connected') active = true;
        owner.webContents.send('ssh:event', event);
      },
    });
    current = session;
    return session;
  }

  ipc.handle('ssh:publicKey', () => service().publicKey());
  ipc.handle('ssh:generate', () => service().generate());
  ipc.handle('ssh:status', () => service().status());
  ipc.handle('ssh:listServers', () => service().listServers());
  ipc.handle('ssh:deleteServer', (_, { serverId } = {}) => service().deleteServer(serverId));
  ipc.handle('ssh:connect', async (_, params) => {
    if (active) throw Error('请先断开当前 SSH 连接');
    const session = service();
    active = true;
    try {
      return await session.connect(params);
    } catch (error) {
      if (current === session) active = false;
      throw error;
    }
  });
  async function connectSaved(serverId) {
    const existing = current?.status?.();
    if (active && existing?.connected && existing.serverId === serverId) {
      return existing;
    }
    if (active) dispose();
    const session = service();
    active = true;
    try {
      return await session.connectSaved(serverId);
    } catch (error) {
      if (current === session) active = false;
      throw error;
    }
  }

  ipc.handle('ssh:connectSaved', (_, { serverId } = {}) => connectSaved(serverId));
  ipc.handle('ssh:run', (_, command) => service().run(command));
  ipc.handle('ssh:stop', () => current?.stop());
  ipc.handle('ssh:disconnect', () => dispose());
  return {
    dispose,
    active: () => active,
    isBusy: () => Boolean(current?.isBusy?.()),
    getService: () => service(),
    connectSaved,
    disconnect: () => dispose(),
  };
}
