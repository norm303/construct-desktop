// Work mode screens, shared by the web page and the desktop app. Where the agent runs
// is up to the backend handed to setupWork():
//   desktop app: the agent in the app (files, commands and SSH on that computer)
//   web page:    the agent in the browser (files in one folder the user picks)
// A backend has: run(text) -> {error}?, stop(), approve(id, answer), reset(), onEvent(cb),
// folder() -> {label, title, root}, pickFolder() -> Promise<bool>, hint, placeholder,
// and optionally unavailable (a message shown instead of letting tasks start).

const TOOL_LABEL = {
  list_dir: "List folder", read_file: "Read file", search_files: "Search files", write_file: "Write file",
  edit_file: "Edit file", run_command: "Run command", list_hosts: "List hosts", ssh_run: "Run on host",
  ssh_read_file: "Read remote file", ssh_write_file: "Write remote file",
};
let WORK = null;          // the backend
let work = null;          // the current agent reply block
let labeled = false;      // model label shown once per task
// Saving: every Work session is kept on the Construct server (its screen as a log of events,
// plus the agent's own conversation so it can carry on), and listed in the sidebar.
let workId = null, workLog = [], replaying = false;

function setupWork(backend) {
  WORK = backend;
  $("#modeSwitch").hidden = false;
  $("#modeSwitch").onclick = e => { const b = e.target.closest("[data-mode]"); if (b) setMode(b.dataset.mode); };
  $("#workFolder").onclick = async () => { if (await WORK.pickFolder()) { showFolder(); workIntro(); } };
  subscribe(WORK);
}
function subscribe(b) { if (!b._subscribed) { b._subscribed = true; b.onEvent(ev => { if (WORK === b) onAgentEvent(ev); }); } }

// Switches where Work runs (this browser, or a desktop app by remote control) and starts a
// fresh view; a remote backend then replays that computer's session.
function useBackend(b) {
  if (WORK === b) return;
  if (WORK?.detach) WORK.detach();
  WORK = b; subscribe(b);
  work = null; workId = null; workLog = []; labeled = false;
  $("#workThread").innerHTML = ""; setBusy(false);
  if (state.mode === "work") setMode("work"); else showFolder();
  if (b.attach) b.attach();
}

function setMode(mode) {
  state.mode = mode;
  document.querySelectorAll("#modeSwitch button").forEach(b => b.classList.toggle("on", b.dataset.mode === mode));
  const w = mode === "work";
  $("#thread").hidden = w; $("#workThread").hidden = !w;
  $("#workFolder").hidden = !w || !!WORK.unavailable || !!WORK.remote; $(".model-picker").hidden = w;
  $("#useDocs").closest("label").hidden = w;
  $("#input").placeholder = w ? WORK.placeholder : "Message Construct… (paste or drop pictures too)";
  showFolder();
  if (w && !$("#workThread").children.length) workIntro();
  $(".side-label").textContent = w ? "Work sessions" : "Recents";
  w ? loadWorkList() : loadConversations().catch(() => {});
  $("#input").focus();
}

function showFolder() {
  if (typeof remoteShow === "function") remoteShow(state.mode === "work");
  const f = WORK.folder();
  $("#workFolder").textContent = "📁 " + (f.label || "Choose work folder");
  $("#workFolder").title = f.title || "Choose the folder Construct works in";
}

function workIntro() {
  if ($("#workThread").querySelector(".msg")) return;
  const note = WORK.unavailable ? `<div class="hint warn">${WORK.unavailable}</div>`
    : !WORK.folder().label ? `<div class="hint"><button class="btn primary" type="button" id="introPick">Choose a folder</button></div>` : "";
  $("#workThread").innerHTML = `<div class="empty work-empty">
    <div class="hello"><span class="mark big">${document.querySelector(".brand .mark").innerHTML}</span> Work mode</div>
    <div class="hint">${WORK.hint}</div>${note}</div>`;
  $("#introPick")?.addEventListener("click", () => $("#workFolder").click());
}

function newWork() {
  WORK.reset(); work = null; workId = null; workLog = [];
  $("#workThread").innerHTML = ""; workIntro(); loadWorkList(); $("#input").focus();
}

// ------------------------------------------------------------ saved sessions
async function loadWorkList() {
  if (state.mode !== "work") return;
  const list = await (await api("/api/work")).json().catch(() => []);
  $("#convList").innerHTML = list.length ? list.map(w =>
    `<a href="#" data-work="${w.id}" class="${w.id === workId ? "active" : ""}" title="${esc(w.folder ? "Folder: " + w.folder : "")}"><span>🛠 ${esc(w.title)}</span>
     <button class="del" data-delwork="${w.id}" title="Delete">✕</button></a>`).join("")
    : `<div class="muted" style="padding:6px 8px">Finished tasks show up here.</div>`;
}

let saveTimer = 0;
function saveWork(now) {
  clearTimeout(saveTimer);
  if (WORK.remote) return;          // the computer running the session saves it
  if (!workId || !workLog.length) return;
  saveTimer = setTimeout(async () => {
    const agent = await Promise.resolve(WORK.messages ? WORK.messages() : []).catch(() => []);
    const first = !(await api("/api/work/" + workId).then(r => r.ok).catch(() => false));
    await api("/api/work/" + workId, { method: "PUT", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ folder: WORK.folder().label || "", log: workLog, agent }) }).catch(() => {});
    loadWorkList();
    if (first) setTimeout(loadWorkList, 4000);    // the title comes a moment later
  }, now ? 0 : 1500);
}

function logEvent(ev) {
  if (replaying) return;
  const last = workLog[workLog.length - 1];
  if (last && last.type === ev.type && (ev.type === "content" || ev.type === "thinking")) last.text += ev.text;
  else workLog.push({ ...ev });
}

async function openWork(id) {
  if (state.busy) return;
  if (WORK.remote) { alert(`Saved sessions open on the computer itself. Here you see what ${WORK.folder().name} has open now.`); return; }
  const r = await api("/api/work/" + id);
  if (!r.ok) return loadWorkList();
  const w = await r.json();
  await WORK.load?.(w.agent || []);
  workId = id; workLog = w.log || []; work = null;
  $("#workThread").innerHTML = "";
  replaying = true;
  try {
    for (const ev of workLog) {
      if (ev.type === "user") { addUser(ev.text, [], $("#workThread")); work = null; labeled = false; }
      else if (ev.type !== "approval") onAgentEvent(ev);
    }
    if (work) work.finish(); work = null;
    // Tools still waiting when the session was saved can't be approved any more.
    $("#workThread").querySelectorAll(".tool-state:not(.s-done):not(.s-failed):not(.s-denied)").forEach(st => { st.textContent = "Not finished"; st.className = "tool-state"; });
  } finally { replaying = false; setBusy(false); }
  if (w.folder && w.folder !== WORK.folder().label)
    $("#workThread").insertAdjacentHTML("beforeend", `<div class="hint muted" style="text-align:center">This session worked in “${esc(w.folder)}”. New steps use the folder chosen now: ${esc(WORK.folder().label || "none")}.</div>`);
  WORK.publish?.(workLog);           // a phone watching this computer sees the same session
  loadWorkList(); scrollDown(true);
}

document.getElementById("convList").addEventListener("click", async e => {   // work.js loads before app.js defines $
  const del = e.target.closest("[data-delwork]");
  if (del) {
    e.preventDefault(); e.stopPropagation();
    if (!confirm("Delete this Work session?")) return;
    await api("/api/work/" + del.dataset.delwork, { method: "DELETE" });
    if (workId === del.dataset.delwork) newWork(); else loadWorkList();
    return;
  }
  const a = e.target.closest("a[data-work]");
  if (a) { e.preventDefault(); e.stopPropagation(); openWork(a.dataset.work); }
}, true);

async function sendWork() {
  const text = $("#input").value.trim();
  if (!text || WORK.unavailable) return;
  $("#workThread").querySelector(".work-empty")?.remove();
  $("#input").value = ""; $("#input").oninput();
  if (WORK.remote) {                 // the computer echoes the task back, and both screens show it
    setBusy(true);
    const r = await WORK.run(text);
    if (r?.error) { setBusy(false); onAgentEvent({ type: "error", error: r.error }); }
    return;
  }
  addUser(text, [], $("#workThread"));
  work = null; labeled = false;
  if (!workId) workId = (crypto.randomUUID ? crypto.randomUUID() : String(Date.now() + Math.random())).replace(/-/g, "").slice(0, 12);
  workLog.push({ type: "user", text });
  saveWork(true);
  setBusy(true);
  const r = await WORK.run(text);
  if (r?.error) { onAgentEvent({ type: "error", error: r.error }); }
}

// The current text block of the agent's reply; a new one starts after each tool.
function block() {
  if (!work) work = addAssistant($("#workThread"));
  return work;
}
function endWork() { if (work) work.finish(); work = null; setBusy(false); }

function onAgentEvent(ev) {
  switch (ev.type) {               // remote control (see remote.js and the desktop app)
    case "remote_hello": WORK.publish?.(workLog); return;
    case "remote_new": newWork(); return;
    case "device": WORK.onDevice?.(ev); return;
    case "session":
      work = null; labeled = false; workLog = []; $("#workThread").innerHTML = ""; workIntro(); return;
    case "user":
      $("#workThread").querySelector(".work-empty")?.remove();
      addUser(ev.text, [], $("#workThread")); work = null; labeled = false;
      if (!WORK.remote && !workId) workId = (crypto.randomUUID ? crypto.randomUUID() : String(Date.now() + Math.random())).replace(/-/g, "").slice(0, 12);
      logEvent(ev);
      if (!replaying) { setBusy(true); saveWork(true); }
      scrollDown(); return;
  }
  logEvent(ev);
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
  if (!replaying) saveWork(["done", "stopped", "error"].includes(ev.type));
  scrollDown();
}

function rel(p) {
  const root = (WORK.folder().root || "").replace(/[\\/]+$/, "");
  return p && root && p.startsWith(root) ? (p.slice(root.length).replace(/^[\\/]/, "") || ".") : (p || ".");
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
  d.innerHTML = `<div class="tool-card" data-id="${esc(ev.id)}">
    <div class="tool-head"><span class="tool-name">${esc(TOOL_LABEL[ev.name] || ev.name)}</span>
      <code class="tool-arg">${esc(summarize(ev.name, ev.args || {}))}</code><span class="tool-state">…</span></div>
    <div class="approve" hidden></div>
    <details class="tool-out" hidden><summary>Output</summary><pre></pre></details></div>`;
  $("#workThread").append(d);
}

function card(id) { return $("#workThread").querySelector(`.tool-card[data-id="${CSS.escape(id)}"]`); }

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
    WORK.approve(ev.id, b.dataset.a);
  };
  c.closest(".msg").scrollIntoView({ block: "nearest" });
  box.querySelector("[data-a=yes]").focus();
}
