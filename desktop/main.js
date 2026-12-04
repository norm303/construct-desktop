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
                   hosts: [], knownHosts: {}, secrets: {}, remoteControl: false, deviceId: "", deviceName: "" };
let settings = load();
if (!settings.deviceId) { settings.deviceId = require("crypto").randomBytes(8).toString("hex"); try { save(); } catch {} }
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
  remoteRestart();
});
app.on("window-all-closed", () => app.quit());

// ---------------------------------------------------------------- settings IPC
ipcMain.handle("settings:get", () => ({ ...publicSettings(), version: app.getVersion(), platform: process.platform,
                                       hostname: require("os").hostname().replace(/\.local$/, "") }));
ipcMain.handle("settings:apiKey", () => getSecret("apiKey"));
ipcMain.handle("settings:save", (_e, s) => {
  const allowed = ["serverUrl", "workFolder", "agentModel", "remoteControl", "deviceName"];
  for (const k of allowed) if (k in s) settings[k] = s[k];
  if (s.apiKey !== undefined) setSecret("apiKey", s.apiKey.trim());
  if (Array.isArray(s.hosts)) {
    settings.hosts = s.hosts.map(h => ({ name: String(h.name).trim(), host: String(h.host).trim(), port: +h.port || 22,
      username: String(h.username).trim(), keyPath: h.keyPath || "", notes: h.notes || "" })).filter(h => h.name && h.host);
    for (const h of s.hosts) if (h.password !== undefined) setSecret("ssh:" + h.name, h.password);
  }
  if (Array.isArray(s.forgetKnownHosts)) for (const id of s.forgetKnownHosts) delete settings.knownHosts[id];
  save();
  remoteRestart();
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
// Agent events go to the window and, with remote control on, to the phone through the server.
function send(ev) { win?.webContents.send("agent:event", ev); remoteQueue(ev); }

let restoreMessages = null;        // a saved Work session's agent conversation, used by the next run
function resetAgent() { agent?.stop(); agent = null; restoreMessages = null; }
function stopAgent() {
  agent?.stop();
  for (const [, p] of pendingApprovals) p("no");
  pendingApprovals.clear();
}
function approve(id, answer) {
  const p = pendingApprovals.get(id);
  if (p) { pendingApprovals.delete(id); p(["yes", "no", "all"].includes(answer) ? answer : "no"); }
}
ipcMain.handle("agent:reset", () => { resetAgent(); remoteReset([]); });
ipcMain.handle("agent:messages", () => agent?.messages || restoreMessages || []);
ipcMain.handle("agent:load", (_e, msgs) => { agent?.stop(); agent = null; restoreMessages = Array.isArray(msgs) && msgs.length ? msgs : null; });
ipcMain.handle("agent:stop", stopAgent);
ipcMain.handle("agent:approve", (_e, id, answer) => approve(id, answer));
// The window shows a saved session it opened; the phone gets the same view.
ipcMain.handle("remote:publish", (_e, log) => remoteReset(Array.isArray(log) ? log : []));
ipcMain.handle("agent:run", (_e, task) => runTask(task, "local"));

function runTask(task, from) {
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
  if (restoreMessages) { agent.messages = restoreMessages; restoreMessages = null; }
  // The window already shows what was typed there; a task from the phone is shown on both.
  const turn = { type: "user", text: task, from };
  if (from === "remote") win?.webContents.send("agent:event", turn);
  remoteQueue(turn);
  agent.run(task);   // events stream to the window; don't block the IPC call
  return { ok: true };
}

// ---------------------------------------------------------------- remote control
// With "Allow remote control" on, the app checks in with the Construct server and waits for
// commands from the phone (run a task, approve, stop, new session). Every action that needs
// approval still waits for an Approve, from the phone or here.
let remoteGen = 0, remoteOut = [], remoteTimer = null, remoteResetNext = false;
const remoteOn = () => !!settings.remoteControl;
function remoteHeaders() {
  const key = getSecret("apiKey");
  return { "Content-Type": "application/json", ...(key ? { Authorization: "Bearer " + key } : {}) };
}
const remoteUrl = p => settings.serverUrl.replace(/\/$/, "") + p;
function remoteInfo() {
  return { device: settings.deviceId, name: settings.deviceName || require("os").hostname().replace(/\.local$/, ""),
           platform: process.platform, folder: settings.workFolder, busy: !!agent?.abort, version: app.getVersion() };
}
function remoteQueue(ev) {
  if (!remoteOn()) return;
  remoteOut.push(ev);
  if (!remoteTimer) remoteTimer = setTimeout(remoteFlush, 250);
}
function remoteReset(log) {
  if (!remoteOn()) return;
  remoteOut = log.slice(); remoteResetNext = true;
  clearTimeout(remoteTimer); remoteTimer = setTimeout(remoteFlush, 50);
}
async function remoteFlush() {
  remoteTimer = null;
  if (!remoteOn() || (!remoteOut.length && !remoteResetNext)) return;
  const events = remoteOut.splice(0, 500), reset = remoteResetNext;
  remoteResetNext = false;
  try {
    const r = await fetch(remoteUrl("/api/remote/events"), { method: "POST", headers: remoteHeaders(),
      body: JSON.stringify({ device: settings.deviceId, events, reset, busy: !!agent?.abort }) });
    if (!r.ok) throw new Error(r.status);
  } catch {
    remoteOut = events.concat(remoteOut); remoteResetNext = remoteResetNext || reset;   // try again shortly
    remoteTimer = setTimeout(remoteFlush, 3000); return;
  }
  if (remoteOut.length) remoteTimer = setTimeout(remoteFlush, 50);
}
function remoteRestart() {
  const gen = ++remoteGen;
  if (!remoteOn()) return;
  win?.webContents.send("agent:event", { type: "remote_hello" });   // the window re-sends its session
  let lost = false;
  (async () => {
    while (gen === remoteGen) {
      // After the server was unreachable (restarted), send the session again; it retries until it lands.
      if (lost) { lost = false; win?.webContents.send("agent:event", { type: "remote_hello" }); }
      try {
        const r = await fetch(remoteUrl("/api/remote/poll"), { method: "POST", headers: remoteHeaders(),
          body: JSON.stringify(remoteInfo()), signal: AbortSignal.timeout(40000) });
        if (!r.ok) throw new Error(r.status);
        const { commands } = await r.json();
        if (gen !== remoteGen) return;
        for (const c of commands || []) remoteCommand(c);
      } catch { lost = true; await new Promise(ok => setTimeout(ok, 5000)); }
    }
  })();
}
function remoteCommand(c) {
  if (c.type === "run" && c.text) {
    const r = runTask(String(c.text), "remote");
    if (r?.error) send({ type: "error", error: r.error });
  } else if (c.type === "approve") approve(c.id, c.answer);
  else if (c.type === "stop") stopAgent();
  else if (c.type === "reset") {
    if (agent?.abort) return;
    resetAgent(); remoteReset([]);
    win?.webContents.send("agent:event", { type: "remote_new" });
  }
}

// ---------------------------------------------------------------- auto-updates
// Mac: download the release zip, unpack it next to the temp files, then on "Restart to update"
// a small script waits for this app to quit, replaces it, and opens the new one.
async function macUpdate(version, status) {
  const os = require("os"), { execFile } = require("child_process");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "construct-update-"));
  const zip = path.join(dir, "update.zip");
  const url = `https://github.com/norm303/construct-desktop/releases/download/v${version}/Construct-${version}-arm64.zip`;
  status({ state: "downloading", version });
  const r = await fetch(url);
  if (!r.ok) throw new Error(`download failed (${r.status})`);
  const total = +r.headers.get("content-length") || 0;
  const out = fs.createWriteStream(zip);
  let got = 0, last = -1;
  for await (const chunk of r.body) {
    out.write(chunk); got += chunk.length;
    const pct = total ? Math.round(got / total * 100) : null;
    if (pct !== last) { last = pct; status({ state: "downloading", version, percent: pct }); }
  }
  await new Promise(ok => out.end(ok));
  await new Promise((ok, fail) => execFile("/usr/bin/ditto", ["-x", "-k", zip, dir], e => e ? fail(e) : ok()));
  const fresh = path.join(dir, "Construct.app");
  if (!fs.existsSync(fresh)) throw new Error("the update zip has no Construct.app");
  status({ state: "ready", version });
  return fresh;
}

function macInstall(fresh) {
  const { spawn } = require("child_process");
  const current = path.resolve(process.execPath, "../../..");     // …/Construct.app
  if (!current.endsWith(".app")) return;
  const script = `while kill -0 ${process.pid} 2>/dev/null; do sleep 0.3; done
rm -rf "$1" && /usr/bin/ditto "$2" "$1" && /usr/bin/xattr -dr com.apple.quarantine "$1" 2>/dev/null
/usr/bin/open "$1"`;
  spawn("/bin/sh", ["-c", script, "sh", current, fresh], { detached: true, stdio: "ignore" }).unref();
  app.quit();
}

function setupUpdates() {
  if (!app.isPackaged) return;     // only installed builds update
  const { autoUpdater } = require("electron-updater");
  // The Mac app is ad-hoc signed, and macOS's updater (Squirrel) refuses apps without an Apple
  // developer signature. On the Mac, electron-updater only finds the new version; the zip is
  // downloaded and swapped in by macUpdate() below.
  const mac = process.platform === "darwin";
  autoUpdater.autoDownload = !mac;
  autoUpdater.autoInstallOnAppQuit = !mac;
  const status = s => win?.webContents.send("update:status", s);
  let macReady = null, macVersion = null;
  if (mac) autoUpdater.on("update-available", i => {
    if (macVersion === i.version) return;          // already fetched (or fetching) this one
    macVersion = i.version;
    macUpdate(i.version, status).then(r => { macReady = r; }).catch(e => {
      macVersion = null; status({ state: "error", error: String(e.message || e).slice(0, 200) });
    });
  });
  if (!mac) autoUpdater.on("update-available", i => status({ state: "downloading", version: i.version }));
  autoUpdater.on("download-progress", p => status({ state: "downloading", percent: Math.round(p.percent) }));
  autoUpdater.on("update-downloaded", i => status({ state: "ready", version: i.version }));
  autoUpdater.on("error", e => status({ state: "error", error: String(e.message || e).slice(0, 200) }));
  const check = () => autoUpdater.checkForUpdates().catch(() => {});
  setTimeout(check, 5000);
  setInterval(check, 4 * 60 * 60 * 1000);
  ipcMain.handle("update:install", () => mac ? macReady && macInstall(macReady) : autoUpdater.quitAndInstall());
  ipcMain.handle("update:check", check);
}
