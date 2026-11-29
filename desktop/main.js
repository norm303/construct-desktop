// Construct desktop: a window onto the Construct server (models on the Mac), plus a work
// agent that acts on this computer and the network, and automatic updates.
const { app, BrowserWindow, ipcMain, dialog, safeStorage, shell, Menu } = require("electron");
const path = require("path");
const fs = require("fs");
const { Agent } = require("./agent");
const { Tools } = require("./tools");

if (!app.requestSingleInstanceLock()) app.quit();

const SETTINGS = () => path.join(app.getPath("userData"), "settings.json");
// On the Mac that runs the Construct server, talk to it directly; elsewhere, over the network.
const DEFAULTS = { serverUrl: process.platform === "darwin" ? "http://127.0.0.1:8800" : "http://norms-macbook-air.tail0fd6df.ts.net:8800", workFolder: app.getPath("documents"), agentModel: "",
                   hosts: [], knownHosts: {}, secrets: {} };
let settings = load();
let win = null, agent = null;
const pendingApprovals = new Map();

function load() {
  try { return { ...DEFAULTS, ...JSON.parse(fs.readFileSync(SETTINGS(), "utf8")) }; }
  catch { return { ...DEFAULTS }; }
}
function save() {
  fs.mkdirSync(path.dirname(SETTINGS()), { recursive: true });
  fs.writeFileSync(SETTINGS(), JSON.stringify(settings, null, 2));
}
// Secrets (access key, SSH passwords) are encrypted with the OS keychain / DPAPI.
function setSecret(name, value) {
  if (!value) { delete settings.secrets[name]; return; }
  settings.secrets[name] = safeStorage.isEncryptionAvailable()
    ? "enc:" + safeStorage.encryptString(value).toString("base64") : "raw:" + value;
}
function getSecret(name) {
  const v = settings.secrets[name];
  if (!v) return null;
  if (v.startsWith("enc:")) { try { return safeStorage.decryptString(Buffer.from(v.slice(4), "base64")); } catch { return null; } }
  return v.slice(4);
}
// What the window may see: never the secrets themselves, only whether they are set.
function publicSettings() {
  const { secrets, ...rest } = settings;
  return { ...rest, hasApiKey: !!secrets.apiKey,
           hosts: settings.hosts.map(h => ({ ...h, hasPassword: !!secrets["ssh:" + h.name] })) };
}

function createWindow() {
  win = new BrowserWindow({
    width: 1200, height: 820, minWidth: 760, minHeight: 520, title: "Construct",
    backgroundColor: "#262624", autoHideMenuBar: true,
    webPreferences: { preload: path.join(__dirname, "preload.js"), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  win.loadFile(path.join(__dirname, "ui", "index.html"));
  // Links open in the normal browser, never inside the app.
  win.webContents.setWindowOpenHandler(({ url }) => { if (/^https?:/.test(url)) shell.openExternal(url); return { action: "deny" }; });
  win.webContents.on("will-navigate", (e, url) => { if (!url.startsWith("file:")) { e.preventDefault(); shell.openExternal(url); } });
}

app.on("second-instance", () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });
app.whenReady().then(() => {
  Menu.setApplicationMenu(null);
  createWindow();
  setupUpdates();
});
app.on("window-all-closed", () => app.quit());

// ---------------------------------------------------------------- settings IPC
ipcMain.handle("settings:get", () => ({ ...publicSettings(), version: app.getVersion(), platform: process.platform }));
ipcMain.handle("settings:apiKey", () => getSecret("apiKey"));
ipcMain.handle("settings:save", (_e, s) => {
  const allowed = ["serverUrl", "workFolder", "agentModel"];
  for (const k of allowed) if (k in s) settings[k] = s[k];
  if (s.apiKey !== undefined) setSecret("apiKey", s.apiKey.trim());
  if (Array.isArray(s.hosts)) {
    settings.hosts = s.hosts.map(h => ({ name: String(h.name).trim(), host: String(h.host).trim(), port: +h.port || 22,
      username: String(h.username).trim(), keyPath: h.keyPath || "", notes: h.notes || "" })).filter(h => h.name && h.host);
    for (const h of s.hosts) if (h.password !== undefined) setSecret("ssh:" + h.name, h.password);
  }
  if (Array.isArray(s.forgetKnownHosts)) for (const id of s.forgetKnownHosts) delete settings.knownHosts[id];
  save();
  return publicSettings();
});
ipcMain.handle("dialog:folder", async () => {
  const r = await dialog.showOpenDialog(win, { properties: ["openDirectory"], defaultPath: settings.workFolder });
  return r.canceled ? null : r.filePaths[0];
});
ipcMain.handle("dialog:file", async () => {
  const r = await dialog.showOpenDialog(win, { properties: ["openFile", "showHiddenFiles"] });
  return r.canceled ? null : r.filePaths[0];
});

// ---------------------------------------------------------------- agent IPC
function send(ev) { win?.webContents.send("agent:event", ev); }

ipcMain.handle("agent:reset", () => { agent?.stop(); agent = null; });
ipcMain.handle("agent:stop", () => {
  agent?.stop();
  for (const [, p] of pendingApprovals) p("no");
  pendingApprovals.clear();
});
ipcMain.handle("agent:approve", (_e, id, answer) => {
  const p = pendingApprovals.get(id);
  if (p) { pendingApprovals.delete(id); p(["yes", "no", "all"].includes(answer) ? answer : "no"); }
});
ipcMain.handle("agent:run", async (_e, task) => {
  if (agent?.abort) return { error: "The agent is already working." };
  const apiKey = getSecret("apiKey") || "";
  const local = /^https?:\/\/(127\.0\.0\.1|localhost)(:|\/|$)/.test(settings.serverUrl);
  if (!apiKey && !local) return { error: "Add the Construct access key in Settings first." };
  const tools = new Tools({
    workFolder: settings.workFolder, hosts: settings.hosts, knownHosts: settings.knownHosts,
    saveKnownHost: (id, fp) => { settings.knownHosts[id] = fp; save(); },
    secret: getSecret,
  });
  if (!agent) agent = new Agent({ server: settings.serverUrl, apiKey, model: settings.agentModel || "general", tools, emit: send,
    askApproval: (req, signal) => new Promise(resolve => {
      pendingApprovals.set(req.id, resolve);
      signal?.addEventListener("abort", () => { pendingApprovals.delete(req.id); resolve("no"); });
      send({ type: "approval", ...req });
    }) });
  else { agent.tools = tools; agent.model = settings.agentModel || "general"; }
  agent.run(task);   // events stream to the window; don't block the IPC call
  return { ok: true };
});

// ---------------------------------------------------------------- auto-updates
function setupUpdates() {
  if (!app.isPackaged) return;     // only installed builds update
  const { autoUpdater } = require("electron-updater");
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;
  const status = s => win?.webContents.send("update:status", s);
  autoUpdater.on("update-available", i => status({ state: "downloading", version: i.version }));
  autoUpdater.on("download-progress", p => status({ state: "downloading", percent: Math.round(p.percent) }));
  autoUpdater.on("update-downloaded", i => status({ state: "ready", version: i.version }));
  autoUpdater.on("error", e => status({ state: "error", error: String(e.message || e).slice(0, 200) }));
  const check = () => autoUpdater.checkForUpdates().catch(() => {});
  setTimeout(check, 5000);
  setInterval(check, 4 * 60 * 60 * 1000);
  ipcMain.handle("update:install", () => autoUpdater.quitAndInstall());
  ipcMain.handle("update:check", check);
}
