const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("cuaOverlayBridge", {
  stop: () => ipcRenderer.send("cua:emergencyStop"),
  onStatus: (cb) => {
    const listener = (_e, payload) => cb(payload);
    ipcRenderer.on("cua:status", listener);
    return () => ipcRenderer.removeListener("cua:status", listener);
  },
  onPulse: (cb) => {
    const listener = (_e, payload) => cb(payload);
    ipcRenderer.on("cua:pulse", listener);
    return () => ipcRenderer.removeListener("cua:pulse", listener);
  },
});
