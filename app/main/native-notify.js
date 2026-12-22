export function notifyTask(Notification, getWindow, payload) {
  if (!payload || typeof payload !== 'object' || !['taskId', 'title', 'body'].every(key => typeof payload[key] === 'string' && payload[key].trim() && payload[key].length <= (key === 'body' ? 2000 : 256))) return Promise.resolve(false);
  const win = getWindow();
  if (!win || win.isDestroyed() || (win.isVisible() && win.isFocused()) || !Notification.isSupported()) return Promise.resolve(false);
  return new Promise(resolve => {
    let settled = false;
    const finish = value => { if (!settled) { settled = true; clearTimeout(timer); resolve(value); } };
    const timer = setTimeout(() => finish(false), 3000);
    try {
      const notification = new Notification({ title: payload.title, body: payload.body, silent: true });
      notification.on('show', () => finish(true));
      notification.on('failed', () => finish(false));
      notification.on('click', () => {
        const target = getWindow();
        if (!target || target.isDestroyed()) return;
        if (target.isMinimized()) target.restore();
        target.show(); target.focus();
        if (!target.webContents.isDestroyed()) target.webContents.send('notification:task', payload.taskId);
      });
      notification.show();
    } catch { finish(false); }
  });
}
