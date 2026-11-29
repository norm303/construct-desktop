// Desktop-only features: Work mode (the agent), Settings, and update notices.
// Loaded before app.js; everything runs from setupDesktop(), which app.js calls when the
// page is inside the Construct desktop app.

const TOOL_LABEL = {
  list_dir: "List folder", read_file: "Read file", search_files: "Search files", write_file: "Write file",
  edit_file: "Edit file", run_command: "Run command", list_hosts: "List hosts", ssh_run: "Run on host",
  ssh_read_file: "Read remote file", ssh_write_file: "Write remote file",
};
let desk = null;          // public settings from the desktop side
let work = null;          // the current agent reply block
let labeled = false;      // model label shown once per task

async function setupDesktop() {
  desk = await DESK.getSettings();
  await applyConnection();
  document.body.classList.add("desktop");
  $(".disclaimer").textContent = "Models run on your Construct server. Work mode acts on this computer only with your approval.";
  $("#modeSwitch").hidden = false;
  $("#openSettings").hidden = false;
  $("#modeSwitch").onclick = e => { const b = e.target.closest("[data-mode]"); if (b) setMode(b.dataset.mode); };
  $("#workFolder").onclick = async () => {
    const f = await DESK.pickFolder();
    if (f) { desk = await DESK.saveSettings({ workFolder: f }); showFolder(); }
  };
  $("#openSettings").onclick = openSettings;
  DESK.agent.onEvent(onAgentEvent);
  DESK.updates.onStatus(onUpdate);
  const local = /^https?:\/\/(127\.0\.0\.1|localhost)(:|\/|$)/.test(desk.serverUrl || "");
  if (!desk.hasApiKey && !local) setTimeout(openSettings, 300);
}

async function applyConnection() {
  API_BASE = (desk.serverUrl || "").replace(/\/$/, "");
  API_KEY = await DESK.getApiKey();
}

function setMode(mode) {
  state.mode = mode;
  document.querySelectorAll("#modeSwitch button").forEach(b => b.classList.toggle("on", b.dataset.mode === mode));
  const w = mode === "work";
  $("#thread").hidden = w; $("#workThread").hidden = !w;
  $("#workFolder").hidden = !w; $(".model-picker").hidden = w;
  $("#useDocs").closest("label").hidden = w;
  $("#input").placeholder = w ? "Give Construct a task on this computer or your network…" : "Message Construct… (paste or drop pictures too)";
  showFolder();
  if (w && !$("#workThread").children.length) workIntro();
  $("#input").focus();
}

function showFolder() {
  $("#workFolder").textContent = "📁 " + (desk.workFolder || "Choose work folder");
  $("#workFolder").title = "Work folder: " + desk.workFolder + " (click to change)";
}

function workIntro() {
  $("#workThread").innerHTML = `<div class="empty work-empty">
    <div class="hello"><span class="mark big">◆</span> Work mode</div>
    <div class="hint">Construct can read and search files here freely. Running commands, changing files,
      and anything on another machine waits for your <b>Approve</b>.</div></div>`;
}

function newWork() { DESK.agent.reset(); work = null; workIntro(); $("#input").focus(); }

async function sendWork() {
  const text = $("#input").value.trim();
  if (!text) return;
  $("#workThread").querySelector(".work-empty")?.remove();
  $("#input").value = ""; $("#input").oninput();
  addUser(text, [], $("#workThread"));
  work = null; labeled = false;
  setBusy(true);
  const r = await DESK.agent.run(text);
  if (r?.error) { block().error(r.error); endWork(); }
}

// The current text block of the agent's reply; a new one starts after each tool.
function block() {
  if (!work) work = addAssistant($("#workThread"));
  return work;
}
function endWork() { if (work) work.finish(); work = null; setBusy(false); }

function onAgentEvent(ev) {
  switch (ev.type) {
    case "meta": if (!labeled) { labeled = true; block().meta({ route: ev.route, model: ev.model, reason: "" }); } break;
    case "thinking": block().think(ev.text); break;
    case "content": block().add(ev.text); break;
    case "tool": if (work) { work.finish(); work = null; } addToolCard(ev); break;
    case "tool_status": updateToolCard(ev); break;
    case "approval": showApproval(ev); break;
    case "done": endWork(); break;
    case "stopped": block().add("\n\n_Stopped._"); endWork(); break;
    case "error": block().error(ev.error); endWork(); break;
  }
  scrollDown();
}

function rel(p) {
  const root = (desk.workFolder || "").replace(/[\\/]+$/, "");
  return p && root && p.startsWith(root) ? (p.slice(root.length).replace(/^[\\/]/, "") || ".") : (p || "");
}
function summarize(name, a) {
  if (name === "run_command") return a.command;
  if (name === "ssh_run") return `${a.host}: ${a.command}`;
  if (name.startsWith("ssh_")) return `${a.host}:${a.path}`;
  if (name === "search_files") return `"${a.query}" in ${rel(a.path)}`;
  return rel(a.path);
}

function addToolCard(ev) {
  const d = document.createElement("div");
  d.className = "msg tool";
  d.innerHTML = `<div class="tool-card" data-id="${ev.id}">
    <div class="tool-head"><span class="tool-name">${esc(TOOL_LABEL[ev.name] || ev.name)}</span>
      <code class="tool-arg">${esc(summarize(ev.name, ev.args))}</code><span class="tool-state">…</span></div>
    <div class="approve" hidden></div>
    <details class="tool-out" hidden><summary>Output</summary><pre></pre></details></div>`;
  $("#workThread").append(d);
}

function card(id) { return $("#workThread").querySelector(`.tool-card[data-id="${id}"]`); }

function updateToolCard(ev) {
  const c = card(ev.id); if (!c) return;
  const label = { waiting: "Waiting for you", running: "Running…", done: "Done", failed: "Failed", denied: "Denied" }[ev.status];
  const st = c.querySelector(".tool-state");
  st.textContent = label; st.className = "tool-state s-" + ev.status;
  if (ev.status !== "waiting") c.querySelector(".approve").hidden = true;
  if (ev.output) {
    const out = c.querySelector(".tool-out");
    out.hidden = false; out.querySelector("pre").textContent = ev.output;
    if (ev.status === "failed") out.open = true;
  }
}

function showApproval(ev) {
  const c = card(ev.id); if (!c) return;
  const box = c.querySelector(".approve");
  box.hidden = false;
  box.innerHTML = `<div class="reason">⚠ ${esc(ev.reason)}</div><pre>${esc(ev.preview)}</pre>
    <div class="approve-row"><button class="btn primary" data-a="yes">Approve</button>
    <button class="btn" data-a="no">Deny</button>
    <button class="btn ghost" data-a="all" title="Approve every remaining action in this task without asking">Approve all for this task</button></div>`;
  box.onclick = e => {
    const b = e.target.closest("[data-a]"); if (!b) return;
    box.querySelectorAll("button").forEach(x => x.disabled = true);
    DESK.agent.approve(ev.id, b.dataset.a);
  };
  c.closest(".msg").scrollIntoView({ block: "nearest" });
  box.querySelector("[data-a=yes]").focus();
}

// ---------------------------------------------------------------- settings
function hostRow(h = {}) {
  return `<tr class="host">
    <td><input data-k="name" value="${esc(h.name || "")}" placeholder="name"></td>
    <td><input data-k="username" value="${esc(h.username || "")}" placeholder="user"></td>
    <td><input data-k="host" value="${esc(h.host || "")}" placeholder="192.168.1.20"></td>
    <td><input data-k="port" value="${esc(h.port || 22)}" size="4"></td>
    <td><input data-k="keyPath" value="${esc(h.keyPath || "")}" placeholder="key file (optional)"><button class="btn ghost pick" type="button">…</button></td>
    <td><input data-k="password" type="password" placeholder="${h.hasPassword ? "saved" : "password (optional)"}"></td>
    <td><button class="icon-btn rm" type="button" title="Remove">✕</button></td></tr>`;
}

function openSettings() {
  const routes = state.status ? Object.entries(state.status.routes).filter(([, v]) => !v.vision) : [];
  const known = Object.keys(desk.knownHosts || {});
  $("#settingsBody").innerHTML = `
    <h3>Construct server</h3>
    <p class="muted">The Mac running Construct. Its access key is in <code>data/api_key</code> on the Mac.</p>
    <label class="field">Address <input id="sUrl" value="${esc(desk.serverUrl)}"></label>
    <label class="field">Access key <input id="sKey" type="password" placeholder="${desk.hasApiKey ? "saved — type to replace" : "paste the key"}"></label>
    <h3>Work agent</h3>
    <label class="field">Model <select id="sModel">${routes.map(([k, v]) =>
      `<option value="${k}" ${(desk.agentModel || state.status?.agent_model) === k ? "selected" : ""}>${ROUTE_LABEL[k] || k} — ${esc(v.name)}</option>`).join("")
      || `<option value="">(connect first)</option>`}</select></label>
    <label class="field">Work folder <span class="row"><input id="sFolder" value="${esc(desk.workFolder)}"><button class="btn ghost" id="sPickFolder" type="button">Browse…</button></span></label>
    <h3>SSH hosts</h3>
    <p class="muted">Machines the agent may reach. Leave key and password empty to use the SSH agent. Passwords are encrypted by the system keychain.</p>
    <table class="hosts"><tbody>${desk.hosts.map(hostRow).join("")}</tbody></table>
    <button class="btn ghost" id="sAddHost" type="button">＋ Add host</button>
    ${known.length ? `<h3>Remembered host keys</h3><ul class="list">${known.map(k =>
      `<li><span class="name">${esc(k)}</span><button class="btn ghost" data-forget="${esc(k)}" type="button">Forget</button></li>`).join("")}</ul>` : ""}
    <div class="dlg-foot"><span class="muted">Construct ${esc(desk.version)}</span><span class="spacer"></span>
      <button class="btn" data-close type="button">Cancel</button><button class="btn primary" id="sSave" type="button">Save</button></div>`;
  const dlg = $("#settingsDlg"), body = $("#settingsBody");
  const forget = [];
  body.querySelector("[data-close]").onclick = () => dlg.close();
  $("#sPickFolder").onclick = async () => { const f = await DESK.pickFolder(); if (f) $("#sFolder").value = f; };
  $("#sAddHost").onclick = () => body.querySelector(".hosts tbody").insertAdjacentHTML("beforeend", hostRow());
  body.onclick = async e => {
    if (e.target.closest(".rm")) e.target.closest("tr").remove();
    if (e.target.closest(".pick")) { const f = await DESK.pickFile(); if (f) e.target.closest("td").querySelector("input").value = f; }
    const fg = e.target.closest("[data-forget]");
    if (fg) { forget.push(fg.dataset.forget); fg.closest("li").remove(); }
  };
  $("#sSave").onclick = async () => {
    const hosts = [...body.querySelectorAll("tr.host")].map(tr => {
      const h = {}; tr.querySelectorAll("input").forEach(i => h[i.dataset.k] = i.value);
      if (!h.password) delete h.password;
      return h;
    });
    const s = { serverUrl: $("#sUrl").value.trim(), workFolder: $("#sFolder").value.trim(),
                agentModel: $("#sModel").value, hosts, forgetKnownHosts: forget };
    if ($("#sKey").value) s.apiKey = $("#sKey").value;
    desk = await DESK.saveSettings(s);
    await applyConnection();
    DESK.agent.reset();
    dlg.close(); showFolder(); loadStatus(); loadDocs(); loadConversations().catch(() => {});
  };
  dlg.showModal();
}

// ---------------------------------------------------------------- updates
function onUpdate(s) {
  const bar = $("#updateBar");
  if (s.state === "ready") {
    bar.hidden = false;
    bar.innerHTML = `Construct ${esc(s.version)} is ready. <button class="btn primary" type="button">Restart to update</button>`;
    bar.querySelector("button").onclick = () => DESK.updates.install();
  } else if (s.state === "downloading") {
    bar.hidden = false; bar.textContent = `Downloading update${s.version ? " " + s.version : ""}${s.percent != null ? ` (${s.percent}%)` : ""}…`;
  } else if (s.state === "error") {
    bar.hidden = true; console.warn("Update check failed:", s.error);
  }
}
