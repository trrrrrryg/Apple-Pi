import { BrowserWindow, Menu } from "electron";

export function registerWindowMenu(ipcMain, backgroundTray) {
  ipcMain.handle("window:openMenu", (event, menuName, position = {}) => {
    const targetWindow = BrowserWindow.fromWebContents(event.sender);
    if (!targetWindow) return;

    const sendMenuAction = (action) => targetWindow.webContents.send("window:menuAction", action);
    const templates = {
      file: [
        { label: "新建任务", click: () => sendMenuAction("new-task") },
        { type: "separator" },
        { label: backgroundTray?.enabled ? "收起到系统托盘" : "关闭窗口", role: "close" },
        ...(backgroundTray ? [{ label: "退出", click: () => backgroundTray.requestQuit() }] : []),
      ],
      edit: [
        { role: "undo" }, { role: "redo" }, { type: "separator" },
        { role: "cut" }, { role: "copy" }, { role: "paste" }, { role: "selectAll" },
      ],
      view: [
        { label: "重新加载", role: "reload" },
        { label: "强制重新加载", role: "forceReload" },
        { type: "separator" },
        { label: "切换全屏", role: "togglefullscreen" },
      ],
      window: [
        { role: "minimize" },
        {
          label: targetWindow.isMaximized() ? "还原窗口" : "最大化窗口",
          click: () => targetWindow.isMaximized() ? targetWindow.unmaximize() : targetWindow.maximize(),
        },
        { type: "separator" },
        { role: "close" },
      ],
    };
    const template = templates[menuName];
    if (!template) return;

    const x = Number.isFinite(position.x) ? Math.max(0, Math.round(position.x)) : 0;
    const y = Number.isFinite(position.y) ? Math.max(0, Math.round(position.y)) : 34;
    // Keep the invoking button highlighted until the native menu closes.
    return new Promise(resolve => {
      Menu.buildFromTemplate(template).popup({ window: targetWindow, x, y, callback: () => resolve() });
    });
  });
}
