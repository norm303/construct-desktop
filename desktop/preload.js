// The only bridge between the window and the desktop side.
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("constructDesktop", {
  getSettings: () => ipcRenderer.invoke("settings:get"),
  getApiKey: () => ipcRenderer.invoke("settings:apiKey"),
  saveSettings: s => ipcRenderer.invoke("settings:save", s),
  pickFolder: () => ipcRenderer.invoke("dialog:folder"),
  pickFile: () => ipcRenderer.invoke("dialog:file"),
  agent: {
    run: task => ipcRenderer.invoke("agent:run", task),
    stop: () => ipcRenderer.invoke("agent:stop"),
    reset: () => ipcRenderer.invoke("agent:reset"),
    messages: () => ipcRenderer.invoke("agent:messages"),
    load: msgs => ipcRenderer.invoke("agent:load", msgs),
    approve: (id, answer) => ipcRenderer.invoke("agent:approve", id, answer),
    onEvent: cb => ipcRenderer.on("agent:event", (_e, ev) => cb(ev)),
  },
  remote: { publish: log => ipcRenderer.invoke("remote:publish", log) },
  updates: {
    onStatus: cb => ipcRenderer.on("update:status", (_e, s) => cb(s)),
    install: () => ipcRenderer.invoke("update:install"),
    check: () => ipcRenderer.invoke("update:check"),
  },
});
