// Desktop-only features: Settings, update notices, and the desktop Work backend (work.js).
// Loaded before app.js; everything runs from setupDesktop(), which app.js calls when the
// page is inside the Construct desktop app.

let desk = null;          // public settings from the desktop side

async function setupDesktop() {
  desk = await DESK.getSettings();
  await applyConnection();
  document.body.classList.add("desktop");
  $(".disclaimer").textContent = "Models run on your Construct server. Work mode acts on this computer only with your approval.";
  $("#openSettings").hidden = false;
  $("#openSettings").onclick = openSettings;
  setupWork({
    run: t => DESK.agent.run(t), stop: () => DESK.agent.stop(), reset: () => DESK.agent.reset(),
    messages: () => DESK.agent.messages ? DESK.agent.messages() : [],
    load: m => DESK.agent.load ? DESK.agent.load(m) : DESK.agent.reset(),
    approve: (id, a) => DESK.agent.approve(id, a), onEvent: cb => DESK.agent.onEvent(cb),
    publish: log => DESK.remote?.publish(log),
    folder: () => ({ label: desk.workFolder, title: "Work folder: " + desk.workFolder + " (click to change)", root: desk.workFolder }),
    pickFolder: async () => { const f = await DESK.pickFolder(); if (f) desk = await DESK.saveSettings({ workFolder: f }); return !!f; },
    hint: `Construct can read and search files here freely. Running commands, changing files,
      and anything on another machine waits for your <b>Approve</b>.`,
    placeholder: "Give Construct a task on this computer or your network…",
  });
  DESK.updates.onStatus(onUpdate);
  const local = /^https?:\/\/(127\.0\.0\.1|localhost)(:|\/|$)/.test(desk.serverUrl || "");
  if (!desk.hasApiKey && !local) setTimeout(openSettings, 300);
}

async function applyConnection() {
  API_BASE = (desk.serverUrl || "").replace(/\/$/, "");
  API_KEY = await DESK.getApiKey();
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
    <h3>Remote control</h3>
    <label class="check"><input type="checkbox" id="sRemote" ${desk.remoteControl ? "checked" : ""}> Allow remote control from your phone</label>
    <p class="muted">Open Construct on your phone, go to <b>Work</b> and pick this computer to watch, start tasks and Approve
      steps here. Each command or file change still waits for an Approve.</p>
    <label class="field">This computer's name <input id="sDevName" value="${esc(desk.deviceName || "")}" placeholder="${esc(desk.hostname || "")}"></label>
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
                agentModel: $("#sModel").value, hosts, forgetKnownHosts: forget,
                remoteControl: $("#sRemote").checked, deviceName: $("#sDevName").value.trim() };
    if ($("#sKey").value) s.apiKey = $("#sKey").value;
    desk = await DESK.saveSettings(s);
    await applyConnection();
    if (!state.busy) DESK.agent.reset();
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
