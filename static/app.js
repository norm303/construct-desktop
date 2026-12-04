const $ = s => document.querySelector(s);
const esc = s => String(s).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const ROUTE_LABEL = { fast: "Fast", general: "General", code: "Code", reasoning: "Reasoning", large: "Large", "large-alt": "Large 2", bonsai: "Bonsai 27B", vision: "Vision", "code-14b": "Code 14B", deepseek: "DeepSeek R1", hermes: "Hermes 4", "qwen3-8b": "Qwen 3 8B", llama3: "Llama 3", phi: "Phi-3", tiny: "TinyLlama", codellama: "Code Llama", medical: "MedGemma 2", custom: "Custom" };

const state = { conv: null, status: null, busy: false, abort: null, images: [], mode: "chat" };

// In the desktop app the server is on another machine and needs the access key;
// in the Mac's own browser both are empty and calls go to the same origin.
const DESK = window.constructDesktop;
// Over Tailscale's https address the browser needs the key too; it is asked for once and
// kept in this browser.
let API_BASE = "", API_KEY = DESK ? null : localStorage.constructKey || null;
async function api(path, opts = {}) {
  const headers = new Headers(opts.headers || {});
  if (API_KEY) headers.set("Authorization", "Bearer " + API_KEY);
  const r = await fetch(API_BASE + path, { ...opts, headers });
  if (r.status === 401 && !DESK) askKey();
  return r;
}
function askKey() {
  const dlg = $("#keyDlg");
  if (dlg.open) return;
  $("#keyWrong").hidden = !API_KEY;
  dlg.showModal();
  $("#keyForm").onsubmit = e => {
    e.preventDefault();
    const k = $("#keyInput").value.trim();
    if (k) { localStorage.constructKey = k; location.reload(); }
  };
}

// ------------------------------------------------------------ status + models
async function loadStatus() {
  try { state.status = await (await api("/api/status")).json(); } catch { state.status = null; }
  const s = state.status, dot = $("#statusDot");
  dot.className = "dot " + (s && s.ollama ? "ok" : "bad");
  dot.title = s && s.ollama ? "Ollama is running" : "Ollama is not reachable";
  $("#loaded").textContent = s && s.running.length
    ? "Loaded: " + s.running.map(m => m.name).join(", ") : (s && s.ollama ? "" : "Ollama offline");
  const sel = $("#modelSelect"), cur = sel.value || localStorage.model || "auto";
  sel.innerHTML = `<option value="auto">✦ Auto — picks per message</option>`;
  const opt = (k, v) => `<option value="${k}" ${v.installed ? "" : "disabled"}>${ROUTE_LABEL[k] || k} — ${esc(v.name)}${v.installed ? "" : " (not installed)"}</option>`;
  if (s) {
    const routes = Object.entries(s.routes);
    const groups = [["", ([, v]) => v.auto !== false],
                    ["Pick by hand", ([, v]) => v.auto === false && !v.exclusive],
                    ["Large — loads alone, slower", ([, v]) => v.exclusive]];
    for (const [label, test] of groups) {
      const html = routes.filter(test).map(([k, v]) => opt(k, v)).join("");
      if (html) sel.innerHTML += label ? `<optgroup label="${label}">${html}</optgroup>` : html;
    }
  }
  const extra = s ? s.installed.filter(m => !Object.values(s.routes).some(r => r.name === m.name || r.name + ":latest" === m.name) && m.name.split(":")[0] !== s.embed_model.name) : [];
  if (extra.length) sel.innerHTML += `<optgroup label="Other installed">${extra.map(m => `<option value="${esc(m.name)}">${esc(m.name)}</option>`).join("")}</optgroup>`;
  sel.value = [...sel.options].some(o => o.value === cur && !o.disabled) ? cur : "auto";
}
$("#modelSelect").onchange = e => localStorage.model = e.target.value;

function renderModels() {
  const s = state.status;
  if (!s) return $("#modelsBody").innerHTML = `<p class="bad">Can't reach the Construct server.</p>`;
  const gb = b => b ? (b / 1e9).toFixed(1) + " GB" : "";
  let h = s.ollama ? `<p class="muted">Ollama is running. Routes and models are set in <code>config.json</code>.</p>`
    : `<p class="bad">Ollama isn't running. Start everything with <code>./start.sh</code>.</p>`;
  h += `<table class="mtable"><tr><th>Route</th><th>Model</th><th>Used for</th><th></th></tr>`;
  for (const [k, v] of Object.entries(s.routes))
    h += `<tr><td>${ROUTE_LABEL[k] || k}</td><td><code>${esc(v.name)}</code></td><td class="muted">${esc(v.description)}</td>
      <td class="${v.installed ? "ok" : "bad"}">${v.installed ? "✓" : "missing"}</td></tr>`;
  h += `<tr><td>Embeddings</td><td><code>${esc(s.embed_model.name)}</code></td><td class="muted">Document search</td>
    <td class="${s.embed_model.installed ? "ok" : "bad"}">${s.embed_model.installed ? "✓" : "missing"}</td></tr></table>`;
  h += `<h3 style="font:500 15px var(--sans);margin:16px 0 4px">In memory now</h3>`;
  h += s.running.length ? `<ul class="list">${s.running.map(m => `<li><span class="name">${esc(m.name)}</span><span class="muted">${gb(m.vram)}</span></li>`).join("")}</ul>`
    : `<p class="muted">No models loaded. The first message to each model takes a few seconds to load it.</p>`;
  $("#modelsBody").innerHTML = h;
}

// ------------------------------------------------------------ conversations
async function loadConversations() {
  if (state.mode === "work") return loadWorkList();
  const list = await (await api("/api/conversations")).json();
  $("#convList").innerHTML = list.map(c =>
    `<a href="#${c.id}" data-id="${c.id}" class="${c.id === state.conv ? "active" : ""}"><span>${esc(c.title)}</span>
     <button class="del" data-del="${c.id}" title="Delete">✕</button></a>`).join("");
}
$("#convList").onclick = async e => {
  if (state.mode === "work") return;
  const del = e.target.closest("[data-del]");
  if (del) {
    e.preventDefault();
    if (!confirm("Delete this chat?")) return;
    await api("/api/conversations/" + del.dataset.del, { method: "DELETE" });
    if (state.conv === del.dataset.del) newChat();
    return loadConversations();
  }
  const a = e.target.closest("a[data-id]");
  if (a) { e.preventDefault(); openConversation(a.dataset.id); }
};

async function openConversation(id) {
  const r = await api("/api/conversations/" + id);
  if (!r.ok) return newChat();
  const c = await r.json();
  state.conv = id; location.hash = id;
  clearThread();
  for (const m of c.messages) {
    if (m.role === "user") addUser(m.content, (m.meta && m.meta.images) || []);
    else { const v = addAssistant(); v.meta(m.meta); if (m.meta.thinking) v.think(m.meta.thinking); v.set(m.content); v.finish(m.meta.stats); }
  }
  loadConversations();
  scrollDown(true);
}

function newChat() {
  stopSpeaking();
  state.conv = null; history.replaceState(null, "", "/");
  clearThread(); $("#empty").hidden = false; loadConversations(); $("#input").focus();
}
$("#newChat").onclick = () => state.mode === "work" ? newWork() : newChat();

// ------------------------------------------------------------ thread rendering
function clearThread() { $("#thread").querySelectorAll(".msg").forEach(n => n.remove()); }
function scrollDown(force) {
  const t = state.mode === "work" ? $("#workThread") : $("#thread");
  if (force || t.scrollHeight - t.scrollTop - t.clientHeight < 160) t.scrollTop = t.scrollHeight;
}
function addUser(text, images = [], container = $("#thread")) {
  $("#empty").hidden = true;
  const d = document.createElement("div");
  const src = i => i.startsWith("data:") ? i : "data:image/jpeg;base64," + i;
  d.className = "msg user";
  d.innerHTML = (images.length ? `<div class="imgs">${images.map(i => `<img src="${src(i)}" alt="">`).join("")}</div>` : "")
    + `<div class="bubble">${esc(text)}</div>`;
  container.append(d); scrollDown(true);
}
function addAssistant(container = $("#thread")) {
  $("#empty").hidden = true;
  const d = document.createElement("div");
  d.className = "msg assistant";
  d.innerHTML = `<div class="route"></div><details class="think" hidden><summary>Thinking…</summary><div></div></details>
    <div class="status" hidden></div><div class="body cursor"></div><div class="sources"></div><div class="web-sources"></div>
    <div class="acts" hidden><button type="button" class="act act-speak">🔊 Read aloud</button><button type="button" class="act act-copy">Copy</button></div>
    <div class="stats"></div>`;
  container.append(d);
  let text = "", thinking = "", raf = 0, web = [];
  const body = d.querySelector(".body");
  // [1], [2]… in a reply become links to the web pages they cite (not inside code).
  const cite = html => !web.length ? html : html.split(/(<pre>[\s\S]*?<\/pre>)/).map(part => part.startsWith("<pre>") ? part
    : part.replace(/\[(\d{1,2})\]/g, (m, n) => web[n - 1] ? `<a class="cite" href="${esc(web[n - 1].url)}" target="_blank" rel="noopener" title="${esc(web[n - 1].title)}">${n}</a>` : m)).join("");
  const paint = () => { raf = 0; body.innerHTML = cite(renderMarkdown(text)); scrollDown(); };
  d.speakText = () => text;
  return {
    meta(m) {
      if (!m || !m.route) return;
      d.querySelector(".route").innerHTML = `<span class="chip r-${m.route}">${ROUTE_LABEL[m.route] || m.route}</span>
        <span>${esc(m.model)}</span>${m.reason && m.reason !== "chosen" ? `<span>· ${esc(m.reason)}</span>` : ""}`;
      if (m.web && m.web.length) {
        web = m.web;
        d.querySelector(".web-sources").innerHTML = `<div class="ws-label">🌐 Sources</div>` + web.map((w, i) => {
          let host = ""; try { host = new URL(w.url).hostname.replace(/^www\./, ""); } catch {}
          return `<a href="${esc(w.url)}" target="_blank" rel="noopener"><b>${i + 1}</b> ${esc(w.title || host)} <span>${esc(host)}</span></a>`;
        }).join("");
      } else if (m.searched) d.querySelector(".web-sources").innerHTML = `<div class="ws-label">🌐 ${m.offline
        ? "No internet connection, so no web search. This answer is from the model alone."
        : "The web search found nothing usable."}</div>`;
      const src = m.sources || [];
      if (src.length) d.querySelector(".sources").innerHTML = "Sources: " +
        [...new Set(src.map(s => s.doc || s))].map(n => `<span>${esc(n)}</span>`).join("");
    },
    think(t) {
      thinking += t;
      const det = d.querySelector(".think"); det.hidden = false;
      det.querySelector("div").textContent = thinking;
    },
    status(t) { const s = d.querySelector(".status"); s.hidden = !t; s.textContent = t || ""; },
    memory(saved) {
      d.querySelector(".stats").insertAdjacentHTML("afterend", `<div class="mem-note" title="${esc(saved.join("\n"))}">🧠 Remembered: ${esc(saved.join("; "))}
        <button type="button" class="linkish" data-prefs>Manage</button></div>`);
    },
    add(t) { if (!text) this.status(""); text += t; if (!raf) raf = requestAnimationFrame(paint); },
    set(t) { text = t; paint(); },
    finish(st, live) {
      body.classList.remove("cursor"); paint(); this.status("");
      if (text.trim()) d.querySelector(".acts").hidden = false;
      if (live && text.trim() && localStorage.autoRead === "1" && VOICE.available) speak(text, d.querySelector(".act-speak"));
      if (thinking) d.querySelector(".think summary").textContent = "Thought process";
      if (st && st.tokens) d.querySelector(".stats").textContent =
        `${st.tokens} tokens · ${st.tok_per_s ?? "?"} tok/s · ${st.seconds}s`;
    },
    error(e) { body.classList.remove("cursor"); body.insertAdjacentHTML("beforeend", `<p class="error">⚠ ${esc(e)}</p>`); },
  };
}
$("#thread").onclick = e => {
  const sp = e.target.closest(".act-speak");
  if (sp) return sp.classList.contains("on") ? stopSpeaking() : speak(sp.closest(".msg").speakText(), sp);
  const cp = e.target.closest(".act-copy");
  if (cp) { navigator.clipboard.writeText(cp.closest(".msg").speakText()); cp.textContent = "Copied"; setTimeout(() => cp.textContent = "Copy", 1200); return; }
  if (e.target.closest("[data-prefs]")) return openPrefs();
  const b = e.target.closest(".copy");
  if (!b) return;
  navigator.clipboard.writeText(b.parentElement.querySelector("code").textContent);
  b.textContent = "Copied"; setTimeout(() => b.textContent = "Copy", 1200);
};

// ------------------------------------------------------------ sending
const input = $("#input");
input.oninput = () => { input.style.height = "auto"; input.style.height = input.scrollHeight + "px"; };
input.onkeydown = e => { if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); $("#composer").requestSubmit(); } };
$("#composer").onsubmit = e => {
  e.preventDefault();
  if (state.mode === "work") return state.busy ? WORK.stop() : sendWork();
  state.busy ? state.abort?.abort() : send();
};

function setBusy(b) {
  state.busy = b;
  const s = $("#send"); s.classList.toggle("stop", b); s.textContent = b ? "■" : "↑";
  s.title = b ? "Stop" : "Send (Enter)";
}

async function send() {
  const images = state.images.slice();
  const text = input.value.trim() || (images.length ? "What's in this picture?" : "");
  if (!text) return;
  input.value = ""; input.oninput(); state.images = []; renderTray();
  addUser(text, images);
  const view = addAssistant();
  setBusy(true);
  state.abort = new AbortController();
  try {
    const r = await api("/api/chat", {
      method: "POST", headers: { "Content-Type": "application/json" }, signal: state.abort.signal,
      body: JSON.stringify({ conv_id: state.conv, message: text, images, model: $("#modelSelect").value, use_docs: $("#useDocs").checked, web: $("#useWeb").checked, brain: $("#useBrain").checked && !$("#useBrain").closest("label").hidden }),
    });
    if (!r.ok) throw new Error(await r.text());
    const reader = r.body.getReader(), dec = new TextDecoder();
    let buf = "", finished = false;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let k;
      while ((k = buf.indexOf("\n\n")) >= 0) {
        const line = buf.slice(0, k); buf = buf.slice(k + 2);
        if (!line.startsWith("data: ")) continue;
        const ev = JSON.parse(line.slice(6));
        if (ev.type === "meta") {
          const isNew = !state.conv; state.conv = ev.conv_id; history.replaceState(null, "", "#" + ev.conv_id);
          view.meta(ev); if (isNew) loadConversations();
        } else if (ev.type === "status") view.status(ev.text);
        else if (ev.type === "memory") view.memory(ev.saved);
        else if (ev.type === "thinking") view.think(ev.text);
        else if (ev.type === "content") view.add(ev.text);
        else if (ev.type === "done") { view.finish(ev.stats, true); finished = true; setBusy(false); loadStatus(); }
        else if (ev.type === "title") loadConversations();
        else if (ev.type === "error") { view.error(ev.error); finished = true; }
      }
    }
    if (!finished) view.finish();
  } catch (e) {
    if (e.name === "AbortError") view.finish(); else view.error(e.message);
  } finally { setBusy(false); }
}

// ------------------------------------------------------------ documents
async function loadDocs() {
  const docs = await (await api("/api/docs")).json();
  $("#docCount").textContent = docs.length || "";
  $("#docList").innerHTML = docs.length ? docs.map(d =>
    `<li><span class="name">📄 ${esc(d.name)}</span><span class="muted">${d.chunks} chunks</span>
     <button class="icon-btn" data-deldoc="${d.id}" title="Remove">✕</button></li>`).join("")
    : `<li class="muted">No documents yet.</li>`;
}
async function uploadFiles(files) {
  $("#docsDlg").open || $("#docsDlg").showModal();
  for (const f of files) {
    const li = document.createElement("li");
    li.innerHTML = `<span class="name">⏳ ${esc(f.name)}</span><span class="muted">embedding…</span>`;
    $("#docList").prepend(li);
    const fd = new FormData(); fd.append("file", f);
    const r = await api("/api/docs", { method: "POST", body: fd });
    if (!r.ok) { li.innerHTML = `<span class="name bad">${esc(f.name)}: ${esc((await r.json().catch(() => ({}))).detail || r.statusText)}</span>`; continue; }
    $("#useDocs").checked = true;
  }
  loadDocs();
}
$("#docList").onclick = async e => {
  const b = e.target.closest("[data-deldoc]");
  if (b) { await api("/api/docs/" + b.dataset.deldoc, { method: "DELETE" }); loadDocs(); }
};
// Pictures go with the next message; other files go to document search.
function readImage(file) {
  return new Promise((ok, fail) => {
    const img = new Image(), url = URL.createObjectURL(file);
    img.onload = () => {
      const k = Math.min(1, 1280 / Math.max(img.width, img.height));
      const c = document.createElement("canvas");
      c.width = Math.round(img.width * k); c.height = Math.round(img.height * k);
      c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
      URL.revokeObjectURL(url); ok(c.toDataURL("image/jpeg", 0.9));
    };
    img.onerror = fail; img.src = url;
  });
}
function renderTray() {
  const t = $("#tray");
  t.hidden = !state.images.length;
  t.innerHTML = state.images.map((src, i) =>
    `<div class="thumb"><img src="${src}" alt=""><button type="button" data-rm="${i}" title="Remove">✕</button></div>`).join("");
}
$("#tray").onclick = e => { const b = e.target.closest("[data-rm]"); if (b) { state.images.splice(+b.dataset.rm, 1); renderTray(); } };
async function addFiles(files) {
  const imgs = files.filter(f => f.type.startsWith("image/")), docs = files.filter(f => !f.type.startsWith("image/"));
  for (const f of imgs.slice(0, 4 - state.images.length)) {
    try { state.images.push(await readImage(f)); } catch { alert("Couldn't read " + f.name); }
  }
  renderTray();
  if (docs.length) uploadFiles(docs);
}
$("#fileInput").onchange = e => { addFiles([...e.target.files]); e.target.value = ""; };
input.addEventListener("paste", e => {
  const files = [...e.clipboardData.files].filter(f => f.type.startsWith("image/"));
  if (files.length) { e.preventDefault(); addFiles(files); }
});
const comp = $("#composer");
comp.ondragover = e => { e.preventDefault(); comp.classList.add("over"); };
comp.ondragleave = () => comp.classList.remove("over");
comp.ondrop = e => { e.preventDefault(); comp.classList.remove("over"); addFiles([...e.dataTransfer.files]); };
$("#fileInput2").onchange = e => { uploadFiles([...e.target.files]); e.target.value = ""; };
const drop = $("#drop");
drop.ondragover = e => { e.preventDefault(); drop.classList.add("over"); };
drop.ondragleave = () => drop.classList.remove("over");
drop.ondrop = e => { e.preventDefault(); drop.classList.remove("over"); uploadFiles([...e.dataTransfer.files]); };

// ------------------------------------------------------------ chrome
$("#openDocs").onclick = () => { loadDocs(); $("#docsDlg").showModal(); };
$("#openModels").onclick = async () => { await loadStatus(); renderModels(); $("#modelsDlg").showModal(); };
document.querySelectorAll("[data-close]").forEach(b => b.onclick = () => b.closest("dialog").close());
const phone = () => matchMedia("(max-width: 760px)").matches;
$("#toggleSide").onclick = () => document.body.classList.toggle(phone() ? "side-open" : "side-hidden");
// On a phone, close the sliding sidebar after picking something or tapping beside it.
document.addEventListener("click", e => {
  if (!document.body.classList.contains("side-open") || e.target.closest("#toggleSide")) return;
  if (!e.target.closest("#sidebar") || e.target.closest("#convList a, #newChat, .side-btn")) document.body.classList.remove("side-open");
});

async function init() {
  if (DESK) await setupDesktop(); else { await setupWebWork(); await setupRemote(); }
  setupExtras();
  loadStatus(); loadDocs(); setInterval(loadStatus, 15000);
  location.hash.length > 1 ? openConversation(location.hash.slice(1)) : loadConversations().catch(() => {});
}
init();
