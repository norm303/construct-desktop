// Theme (Auto / Light / Dark), read aloud with the Mac's Kokoro voice, and the Memory +
// Preferences screen. Loaded before app.js; setupExtras() runs from app.js's init().

// ------------------------------------------------------------ theme
const THEMES = ["auto", "light", "dark"];
function applyTheme(t) {
  document.documentElement.dataset.theme = t;
  const b = document.querySelector("#themeBtn");
  if (b) {
    b.textContent = { auto: "◐", light: "☀︎", dark: "☾" }[t];
    b.title = `Theme: ${t === "auto" ? "match this device" : t} (click to change)`;
  }
}
applyTheme(localStorage.theme || "auto");   // before first paint, so there's no flash

// ------------------------------------------------------------ read aloud
const VOICE = { list: {}, available: false, audio: new Audio(), queue: [], playing: null, token: 0 };
const prefVoice = () => localStorage.voice || "af_heart";
const prefSpeed = () => +(localStorage.voiceSpeed || 1);

// Splits a reply into short pieces so the first one starts playing within a second or two.
function speechChunks(md) {
  const text = md.replace(/```[\s\S]*?(```|$)/g, " (code block) ").replace(/\n{2,}/g, "\n");
  const sentences = text.match(/[^.!?\n]+(?:[.!?]+["')\]]*|\n|$)/g) || [];
  const out = [];
  let cur = "";
  for (const s of sentences.map(x => x.trim()).filter(Boolean)) {
    if (cur && (cur + " " + s).length > (out.length ? 320 : 140)) { out.push(cur); cur = s; }
    else cur = cur ? cur + " " + s : s;
  }
  if (cur) out.push(cur);
  return out;
}

async function ttsBlob(text) {
  const r = await api("/api/tts", { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text, voice: prefVoice(), speed: prefSpeed() }) });
  if (!r.ok) throw new Error((await r.json().catch(() => ({}))).detail || "The voice isn't available.");
  return URL.createObjectURL(await r.blob());
}

function stopSpeaking() {
  VOICE.token++;
  VOICE.audio.pause();
  document.querySelectorAll(".act-speak.on").forEach(b => { b.classList.remove("on"); b.textContent = "🔊 Read aloud"; b.title = ""; });
}

async function speak(md, button) {
  const mine = ++VOICE.token;
  VOICE.audio.pause();
  document.querySelectorAll(".act-speak.on").forEach(b => { b.classList.remove("on"); b.textContent = "🔊 Read aloud"; });
  if (button) { button.classList.add("on"); button.textContent = "■ Stop reading"; }
  const chunks = speechChunks(md);
  // Make the next piece while the current one plays.
  let next = chunks.length ? ttsBlob(chunks[0]) : null;
  try {
    for (let i = 0; i < chunks.length; i++) {
      const url = await next;
      if (mine !== VOICE.token) return;
      next = i + 1 < chunks.length ? ttsBlob(chunks[i + 1]) : null;
      next?.catch(() => {});
      VOICE.audio.src = url;
      await new Promise((ok, fail) => {
        VOICE.audio.onended = ok; VOICE.audio.onerror = () => fail(new Error("Couldn't play the audio."));
        VOICE.audio.play().catch(fail);
      });
      URL.revokeObjectURL(url);
      if (mine !== VOICE.token) return;
    }
  } catch (e) {
    if (mine === VOICE.token && button) { button.title = e.message; }
    if (mine === VOICE.token && e.name !== "AbortError") console.warn("Read aloud:", e);
  } finally {
    if (mine === VOICE.token) stopSpeaking();
  }
}

// iPhones only let a page play sound it started from a tap: play a silent clip on the
// first tap so automatic read-aloud works later.
document.addEventListener("pointerdown", function unlock() {
  document.removeEventListener("pointerdown", unlock);
  const a = VOICE.audio;
  a.src = "data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQAAAAA=";
  a.play().catch(() => {});
}, { once: false });

// ------------------------------------------------------------ preferences + memory
async function openPrefs() {
  const dlg = document.querySelector("#prefsDlg");
  const mem = await (await api("/api/memory")).json().catch(() => ({ memories: [] }));
  const cfg = await (await api("/api/settings")).json().catch(() => ({}));
  const t = localStorage.theme || "auto";
  const voices = Object.entries(VOICE.list);
  document.querySelector("#prefsBody").innerHTML = `
    <h3>Rules</h3>
    <p class="muted">Every model follows these in chats, Work mode and the API (one rule per line works well).</p>
    <textarea id="pRules" rows="5" placeholder="e.g. Use US units. Keep answers short unless I ask for detail.">${esc(cfg.rules || "")}</textarea>
    <div class="row-end"><span class="muted" id="pRulesSaved"></span><button class="btn primary" type="button" id="pRulesSave">Save rules</button></div>
    <h3>Second Brain</h3>
    <p class="muted">The folder with your company and project files. Construct indexes it on the Mac and searches it when <b>🧠 Second Brain</b> is on under the message box. Paste the folder's path (in Finder: right-click the folder, hold Option, choose “Copy … as Pathname”).</p>
    <div class="row"><input id="pBrain" placeholder="/Users/you/Second Brain" value="${esc(cfg.brain_folder || "")}"><button class="btn" type="button" id="pBrainSave">Save</button></div>
    <p class="muted" id="pBrainState"></p>
    <h3>Memory folder</h3>
    <p class="muted">Memory notes (.md and .txt) Construct reads in every chat. It writes here only when you ask (“remember that …”), into <code>Construct memories.md</code>.</p>
    <div class="row"><input id="pMemDir" placeholder="/Users/you/Memory" value="${esc(cfg.memory_folder || "")}"><button class="btn" type="button" id="pMemDirSave">Save</button></div>
    <p class="muted" id="pMemDirState"></p>
    <h3>Appearance</h3>
    <div class="seg" id="pTheme">${THEMES.map(x => `<button type="button" data-t="${x}" class="${x === t ? "on" : ""}">${{ auto: "◐ Auto", light: "☀︎ Light", dark: "☾ Dark" }[x]}</button>`).join("")}</div>
    <h3>Read aloud</h3>
    ${VOICE.available ? `
    <label class="field">Voice <span class="row"><select id="pVoice">${voices.map(([k, v]) => `<option value="${k}" ${k === prefVoice() ? "selected" : ""}>${esc(v)}</option>`).join("")}</select>
      <button class="btn" type="button" id="pTry">▶ Try</button></span></label>
    <label class="field">Speed <span class="row"><input id="pSpeed" type="range" min="0.7" max="1.4" step="0.05" value="${prefSpeed()}"><span id="pSpeedV" class="muted">${prefSpeed().toFixed(2)}×</span></span></label>
    <label class="check"><input type="checkbox" id="pAuto" ${localStorage.autoRead === "1" ? "checked" : ""}> Read every reply aloud automatically</label>`
    : `<p class="muted">The voice model isn't installed on the Construct Mac.</p>`}
    <h3>Memory</h3>
    <p class="muted">Construct remembers these about you and uses them in every chat. Turn on automatic memory and it notes lasting facts you mention, like your setup or projects.</p>
    <label class="check"><input type="checkbox" id="pMemOn" ${mem.memory_on !== false ? "checked" : ""}> Use memory in chats</label>
    <label class="check"><input type="checkbox" id="pMemAuto" ${mem.auto_memory ? "checked" : ""}> Also note things automatically (without being asked)</label>
    <form id="pMemAdd" class="mem-add"><input id="pMemText" placeholder="Add something to remember… (e.g. I prefer short answers)"><button class="btn" type="submit">Add</button></form>
    <ul class="list" id="pMemList">${memRows(mem.memories)}</ul>
    <div class="dlg-foot"><span class="spacer"></span><button class="btn primary" type="button" data-done>Done</button></div>`;
  const q = s => dlg.querySelector(s);
  q("[data-done]").onclick = () => dlg.close();
  q("#pTheme").onclick = e => {
    const b = e.target.closest("[data-t]"); if (!b) return;
    localStorage.theme = b.dataset.t; applyTheme(b.dataset.t);
    q("#pTheme").querySelectorAll("button").forEach(x => x.classList.toggle("on", x === b));
  };
  if (VOICE.available) {
    q("#pVoice").onchange = e => localStorage.voice = e.target.value;
    q("#pSpeed").oninput = e => { localStorage.voiceSpeed = e.target.value; q("#pSpeedV").textContent = (+e.target.value).toFixed(2) + "×"; };
    q("#pTry").onclick = () => speak("Hi! This is how I'll sound when I read my replies to you.");
    q("#pAuto").onchange = e => localStorage.autoRead = e.target.checked ? "1" : "0";
  }
  const putSettings = async b => {
    const r = await api("/api/settings", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(b) });
    const c = await r.json(); showFolders(c); return c;
  };
  function showFolders(c) {
    const b = c.brain || {};
    q("#pBrainState").innerHTML = !c.brain_folder ? "" : b.error ? `<span class="bad">⚠ ${esc(b.error)}</span>`
      : b.running ? `Indexing… ${b.done} of ${b.todo} new or changed files${b.current ? ` (${esc(b.current)})` : ""}`
      : `✓ ${b.indexed} files indexed. Changes are picked up every 10 minutes. <button class="linkish" type="button" id="pReindex">Check now</button>`;
    q("#pMemDirState").innerHTML = !c.memory_folder ? "" : c.memory.error ? `<span class="bad">⚠ ${esc(c.memory.error)}</span>`
      : `✓ ${c.memory.files} memory file${c.memory.files === 1 ? "" : "s"} read into every chat.`;
    $("#useBrain").closest("label").hidden = !c.brain_folder;
    clearTimeout(showFolders.t);
    if (b.running && dlg.open) showFolders.t = setTimeout(async () => showFolders(await (await api("/api/settings")).json()), 1500);
  }
  showFolders(cfg);
  q("#pRulesSave").onclick = async () => { await putSettings({ rules: q("#pRules").value }); q("#pRulesSaved").textContent = "Saved ✓"; setTimeout(() => q("#pRulesSaved").textContent = "", 2000); };
  q("#pBrainSave").onclick = () => putSettings({ brain_folder: q("#pBrain").value });
  q("#pMemDirSave").onclick = () => putSettings({ memory_folder: q("#pMemDir").value });
  q("#pBrainState").onclick = async e => { if (e.target.id === "pReindex") { await api("/api/brain/reindex", { method: "POST" }); setTimeout(async () => showFolders(await (await api("/api/settings")).json()), 500); } };
  const putMem = b => api("/api/memory/settings", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(b) });
  q("#pMemOn").onchange = e => putMem({ memory_on: e.target.checked });
  q("#pMemAuto").onchange = e => putMem({ auto_memory: e.target.checked });
  q("#pMemAdd").onsubmit = async e => {
    e.preventDefault();
    const text = q("#pMemText").value.trim(); if (!text) return;
    await api("/api/memory", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text }) });
    q("#pMemText").value = ""; refreshMem();
  };
  q("#pMemList").onclick = async e => {
    const del = e.target.closest("[data-delmem]");
    if (del) { await api("/api/memory/" + del.dataset.delmem, { method: "DELETE" }); refreshMem(); }
  };
  q("#pMemList").addEventListener("change", async e => {
    const inp = e.target.closest("[data-editmem]");
    if (inp) await api("/api/memory/" + inp.dataset.editmem, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text: inp.value }) });
  });
  async function refreshMem() {
    const m = await (await api("/api/memory")).json();
    q("#pMemList").innerHTML = memRows(m.memories);
  }
  dlg.open || dlg.showModal();
}
function memRows(list = []) {
  return list.length ? list.slice().reverse().map(m => `<li><input class="mem-text" data-editmem="${m.id}" value="${esc(m.text)}" title="Click to edit">
    <span class="muted">${m.source === "auto" ? "learned" : "added"}</span>
    <button class="icon-btn" data-delmem="${m.id}" title="Forget this">✕</button></li>`).join("")
    : `<li class="muted">Nothing yet.</li>`;
}

async function setupExtras() {
  setupMic();
  applyTheme(localStorage.theme || "auto");
  $("#themeBtn").onclick = () => {
    const t = THEMES[(THEMES.indexOf(localStorage.theme || "auto") + 1) % 3];
    localStorage.theme = t; applyTheme(t);
  };
  $("#openPrefs").onclick = openPrefs;
  $("#useWeb").checked = localStorage.useWeb === "1";
  $("#useWeb").onchange = e => localStorage.useWeb = e.target.checked ? "1" : "0";
  $("#useBrain").checked = localStorage.useBrain !== "0";
  $("#useBrain").onchange = e => localStorage.useBrain = e.target.checked ? "1" : "0";
  api("/api/settings").then(r => r.json()).then(c => $("#useBrain").closest("label").hidden = !c.brain_folder).catch(() => {});
  try {
    const v = await (await api("/api/voices")).json();
    VOICE.list = v.voices || {}; VOICE.available = !!v.available;
  } catch { VOICE.available = false; }
  document.body.classList.toggle("no-voice", !VOICE.available);
}

// ---------------------------------------------------------------- voice to text
// Tap the mic, speak, tap again: the recording goes to Construct, where Whisper turns it into
// text on the Mac, and the words land in the message box to check before sending.
let mic = null;       // { rec, stream, chunks, timer, t0 }

function micSupported() { return !!(navigator.mediaDevices?.getUserMedia && window.MediaRecorder); }

function micIdle(label = "🎤") {
  const b = $("#micBtn"); b.className = "icon-btn mic"; b.textContent = label;
  b.title = "Voice to text: tap, speak, tap again";
}

async function micStart() {
  if (!micSupported()) {
    alert(window.isSecureContext ? "This browser can't record audio."
      : "Voice to text needs a secure (https) address on this device. Until then, use the keyboard's own dictation (the 🎤 on the phone keyboard).");
    return;
  }
  let stream;
  try { stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } }); }
  catch { alert("Construct wasn't allowed to use the microphone. Allow it in the browser or system settings and try again."); return; }
  const type = ["audio/webm;codecs=opus", "audio/mp4", "audio/webm"].find(t => MediaRecorder.isTypeSupported?.(t)) || "";
  const rec = new MediaRecorder(stream, type ? { mimeType: type } : undefined);
  mic = { rec, stream, chunks: [], t0: Date.now() };
  rec.ondataavailable = e => e.data.size && mic?.chunks.push(e.data);
  rec.onstop = micSend;
  rec.start(500);
  const b = $("#micBtn"); b.className = "icon-btn mic rec"; b.title = "Tap to stop and turn it into text";
  const tick = () => { const s = Math.floor((Date.now() - mic.t0) / 1000); b.textContent = `■ ${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`; };
  tick(); mic.timer = setInterval(() => { tick(); if (Date.now() - mic.t0 > 5 * 60 * 1000) micStop(); }, 500);
}

function micStop() {
  if (!mic) return;
  clearInterval(mic.timer);
  mic.stream.getTracks().forEach(t => t.stop());
  if (mic.rec.state !== "inactive") mic.rec.stop();
}

async function micSend() {
  const { chunks, rec } = mic; mic = null;
  const b = $("#micBtn"); b.className = "icon-btn mic busy"; b.textContent = "…"; b.title = "Turning speech into text…";
  try {
    const blob = new Blob(chunks, { type: rec.mimeType || "audio/webm" });
    if (blob.size < 1000) return;
    const fd = new FormData();
    fd.append("file", blob, "speech." + (blob.type.includes("mp4") ? "m4a" : "webm"));
    const r = await api("/api/stt", { method: "POST", body: fd });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) { alert(d.detail || "Voice to text failed."); return; }
    if (d.text) {
      const box = $("#input"), cur = box.value;
      box.value = cur + (cur && !/\s$/.test(cur) ? " " : "") + d.text;
      box.oninput?.(); box.focus();
      box.setSelectionRange(box.value.length, box.value.length);
    }
  } finally { micIdle(); }
}

function setupMic() {
  const b = $("#micBtn"); if (!b) return;
  b.onclick = () => mic ? micStop() : micStart();
}
