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

function setupWork(backend) {
  WORK = backend;
  $("#modeSwitch").hidden = false;
  $("#modeSwitch").onclick = e => { const b = e.target.closest("[data-mode]"); if (b) setMode(b.dataset.mode); };
  $("#workFolder").onclick = async () => { if (await WORK.pickFolder()) { showFolder(); workIntro(); } };
  WORK.onEvent(onAgentEvent);
}

function setMode(mode) {
  state.mode = mode;
  document.querySelectorAll("#modeSwitch button").forEach(b => b.classList.toggle("on", b.dataset.mode === mode));
  const w = mode === "work";
  $("#thread").hidden = w; $("#workThread").hidden = !w;
  $("#workFolder").hidden = !w || !!WORK.unavailable; $(".model-picker").hidden = w;
  $("#useDocs").closest("label").hidden = w;
  $("#input").placeholder = w ? WORK.placeholder : "Message Construct… (paste or drop pictures too)";
  showFolder();
  if (w && !$("#workThread").children.length) workIntro();
  $("#input").focus();
}

function showFolder() {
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

function newWork() { WORK.reset(); work = null; $("#workThread").innerHTML = ""; workIntro(); $("#input").focus(); }

async function sendWork() {
  const text = $("#input").value.trim();
  if (!text || WORK.unavailable) return;
  $("#workThread").querySelector(".work-empty")?.remove();
  $("#input").value = ""; $("#input").oninput();
  addUser(text, [], $("#workThread"));
  work = null; labeled = false;
  setBusy(true);
  const r = await WORK.run(text);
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
