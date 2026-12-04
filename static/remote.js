// Remote control (web page only): Work mode can drive the session running in a Construct
// desktop app on another computer, the way Claude's Remote Control drives a session on your
// computer from the phone. The server only relays (construct/remote.py); the agent, its files
// and its commands stay on that computer, and every action that needs approval waits for an
// Approve here or there.

let browserWork = null;        // the in-browser backend, kept to switch back to
const remoteBackends = {};

function remoteBackend(dev) {
  if (remoteBackends[dev.id]) { Object.assign(remoteBackends[dev.id].dev, dev); return remoteBackends[dev.id]; }
  let listener = null, ctrl = null, lastSeq = 0, lastRun = 0;
  const cmd = async body => {
    const r = await api(`/api/remote/command/${encodeURIComponent(dev.id)}`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }).catch(() => null);
    if (!r) return { error: "Can't reach Construct." };
    if (!r.ok) return { error: (await r.json().catch(() => ({}))).detail || `Failed (${r.status})` };
    return null;
  };
  async function listen() {
    ctrl?.abort(); ctrl = new AbortController();
    const my = ctrl;
    while (!my.signal.aborted) {
      try {
        const r = await api(`/api/remote/stream/${encodeURIComponent(dev.id)}?after=${lastSeq}`, { signal: my.signal });
        if (!r.ok) throw new Error(r.status);
        const reader = r.body.getReader(), dec = new TextDecoder();
        let buf = "";
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let i;
          while ((i = buf.indexOf("\n\n")) >= 0) {
            const line = buf.slice(0, i); buf = buf.slice(i + 2);
            if (!line.startsWith("data: ")) continue;
            const ev = JSON.parse(line.slice(6));
            if (ev.seq) lastSeq = ev.seq;
            listener?.(ev);
          }
        }
      } catch (e) { if (my.signal.aborted) return; }
      await new Promise(ok => setTimeout(ok, 2000));      // reconnect, carrying on from lastSeq
    }
  }
  const b = remoteBackends[dev.id] = {
    remote: true, dev, unavailable: null,
    hint: `You're controlling the Construct app on <b>${esc(dev.name)}</b>. Tasks run on that computer, in its
      work folder. Each command or file change waits for your <b>Approve</b>, here or on the computer.`,
    placeholder: `Give ${dev.name} a task…`,
    folder: () => ({ name: b.dev.name, label: `${b.dev.name}${b.dev.online === false ? " (offline)" : ""}`,
                     title: `Controlling ${b.dev.name}${b.dev.folder ? " · folder " + b.dev.folder : ""} (tap to switch)`, root: b.dev.folder || "" }),
    pickFolder: async () => { await pickWorkTarget(); return false; },
    run: async text => { lastRun = Date.now(); return cmd({ type: "run", text }); },
    stop: () => cmd({ type: "stop" }),
    approve: (id, answer) => cmd({ type: "approve", id, answer }),
    reset: () => cmd({ type: "reset" }),
    messages: () => [], load: () => {},
    onEvent: cb => { listener = cb; },
    onDevice: d => {
      Object.assign(b.dev, d); showFolder();
      // A missed "done" (e.g. the phone was asleep): trust the computer, unless a task was just sent.
      if (!d.busy && state.busy && WORK === b && Date.now() - lastRun > 8000) setBusy(false);
    },
    attach: () => { lastSeq = 0; listen(); },
    detach: () => { ctrl?.abort(); ctrl = null; },
  };
  return b;
}

const baseName = p => String(p).replace(/[\\/]+$/, "").split(/[\\/]/).pop() || p;

async function remoteDevices() {
  const r = await api("/api/remote/devices").catch(() => null);
  return r && r.ok ? r.json() : [];
}

async function pickWorkTarget() {
  const devs = await remoteDevices();
  const dlg = $("#remoteDlg");
  const cur = WORK.remote ? WORK.dev.id : "";
  const icon = p => p === "darwin" ? "💻" : p === "win32" ? "🖥" : "🖥";
  $("#remoteBody").innerHTML = `
    <p class="muted">Pick where Work runs. A computer shows here while its Construct app is open with
      <b>Allow remote control</b> turned on in Settings.</p>
    <ul class="list targets">
      ${devs.map(d => `<li><button class="btn target ${d.id === cur ? "on" : ""}" data-dev="${esc(d.id)}" type="button">
        ${icon(d.platform)} <b>${esc(d.name)}</b> <span class="muted">${d.busy ? "working…" : "ready"}${d.folder ? " · 📁 " + esc(baseName(d.folder)) : ""}</span></button></li>`).join("")
        || `<li class="muted">No computers are connected for remote control.</li>`}
      <li><button class="btn target ${cur ? "" : "on"}" data-dev="" type="button">🌐 <b>This browser</b>
        <span class="muted">${browserWork?.unavailable ? "not available on this device" : "a folder you pick here"}</span></button></li>
    </ul>`;
  return new Promise(done => {
    $("#remoteBody").onclick = e => {
      const t = e.target.closest("[data-dev]"); if (!t) return;
      const d = devs.find(x => x.id === t.dataset.dev);
      localStorage.remoteDevice = d ? d.id : "";
      useBackend(d ? remoteBackend(d) : browserWork);
      dlg.close(); done(true);
    };
    dlg.onclose = () => done(false);
    dlg.showModal();
  });
}

// Shown in Work mode on the web page: which computer Work runs on.
function remoteShow(workMode) {
  const btn = $("#workTarget");
  if (!btn || DESK) return;
  btn.hidden = !workMode;
  btn.textContent = WORK?.remote ? `🛰 ${WORK.folder().label}` : "🛰 Remote";
  btn.title = WORK?.remote ? WORK.folder().title : "Control the Construct app on another computer";
}

async function setupRemote() {
  if (DESK) return;
  browserWork = WORK;
  $("#workTarget").onclick = () => pickWorkTarget();
  $("#remoteDlg [data-close]").onclick = () => $("#remoteDlg").close();
  // Re-open the computer used last time, if it's connected.
  const saved = localStorage.remoteDevice;
  if (saved) {
    const d = (await remoteDevices()).find(x => x.id === saved);
    if (d) useBackend(remoteBackend(d));
  }
}
