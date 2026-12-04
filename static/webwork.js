// Work mode in a web browser. The agent runs in this page: it asks the Construct server's
// models what to do (/api/llm) and works on files in one folder the user picks, using the
// browser's folder access (Chrome and Edge, on https:// or localhost). A web page can't run
// commands; that stays in the desktop app. Changing a file waits for an Approve click.

const WEB_MAX_STEPS = 30, WEB_MAX_OUT = 20000, WEB_MAX_READ = 200000;

const WEB_TOOLS = [
  wfn("list_dir", "List the files and folders in a directory of the work folder.", {
    path: wstr("Folder path relative to the work folder (\".\" for the top)"),
  }, ["path"]),
  wfn("read_file", "Read a text file. Returns its text exactly as stored.", {
    path: wstr("File path relative to the work folder"), start_line: wnum("First line, from 1"), max_lines: wnum("How many lines (default 400)"),
  }, ["path"]),
  wfn("search_files", "Search text files under a folder for a word or phrase (case-insensitive).", {
    path: wstr("Folder to search (\".\" for all)"), query: wstr("Text to find"), extension: wstr("Only files ending with this, e.g. .py"),
  }, ["path", "query"]),
  wfn("write_file", "Create or overwrite a whole file.", {
    path: wstr("File path relative to the work folder"), content: wstr("The full new content"),
  }, ["path", "content"]),
  wfn("edit_file", "Replace one exact piece of text in a file. old_text must appear exactly once.", {
    path: wstr("File path relative to the work folder"), old_text: wstr("Exact text to replace"), new_text: wstr("Replacement text"),
  }, ["path", "old_text", "new_text"]),
];
function wfn(name, description, properties, required) {
  return { type: "function", function: { name, description, parameters: { type: "object", properties, required } } };
}
function wstr(d) { return { type: "string", description: d }; }
function wnum(d) { return { type: "number", description: d }; }

// ---------------------------------------------------------------- the folder
class FolderTools {
  constructor(root) { this.root = root; }

  defs() { return WEB_TOOLS; }

  // "src/app.py" -> ["src", "app.py"]. Paths stay inside the chosen folder.
  parts(p) {
    let s = String(p ?? "").replace(/\\/g, "/").trim();
    const top = this.root.name;
    if (s === top || s.startsWith(top + "/")) s = s.slice(top.length);           // "MyFolder/x" -> "x"
    else if (s.startsWith("/") || /^[a-z]:\//i.test(s) || s.startsWith("~")) {
      const i = s.split("/").indexOf(top);                                        // "/Users/me/MyFolder/x" -> "x"
      if (i < 0) throw new Error(`Only files inside the work folder "${top}" can be used. Give paths relative to it.`);
      s = s.split("/").slice(i + 1).join("/");
    }
    const out = s.split("/").filter(x => x && x !== ".");
    if (out.includes("..")) throw new Error("Paths can't leave the work folder (no \"..\").");
    return out;
  }
  async dir(parts, create = false) {
    let d = this.root;
    for (const name of parts) d = await d.getDirectoryHandle(name, { create });
    return d;
  }
  async file(p, create = false) {
    const parts = this.parts(p);
    if (!parts.length) throw new Error("That is a folder, not a file.");
    const d = await this.dir(parts.slice(0, -1), create);
    return d.getFileHandle(parts[parts.length - 1], { create });
  }
  show(p) { return this.parts(p).join("/") || "."; }

  needsApproval(name) {
    return { write_file: "Creates or overwrites a file", edit_file: "Edits a file" }[name] || null;
  }

  async preview(name, args) {
    if (name === "edit_file")
      return `--- ${args.path}\n- ${String(args.old_text).split("\n").join("\n- ")}\n+ ${String(args.new_text).split("\n").join("\n+ ")}`;
    if (name === "write_file") {
      let exists = false; try { await this.file(args.path); exists = true; } catch {}
      const c = String(args.content);
      return `${exists ? "Overwrites" : "Creates"} ${args.path} (${c.split("\n").length} lines)\n\n${c.slice(0, 3000)}${c.length > 3000 ? "\n…" : ""}`;
    }
    return JSON.stringify(args, null, 2);
  }

  async run(name, args) {
    const f = this["t_" + name];
    if (!f) throw new Error(`No tool named ${name}. This web version can only list, read, search, write and edit files.`);
    let out;
    try { out = String(await f.call(this, args)); }
    catch (e) {
      if (e.name === "NotFoundError") throw new Error(`Not found: ${this.show(args.path)}`);
      if (e.name === "TypeMismatchError") throw new Error(`${this.show(args.path)} is a folder, not a file (or the other way round).`);
      if (e.name === "NotAllowedError") throw new Error("The browser didn't allow access to the work folder. Click the folder button to allow it again.");
      throw e;
    }
    return out.length > WEB_MAX_OUT ? out.slice(0, WEB_MAX_OUT) + `\n… [cut: ${out.length - WEB_MAX_OUT} more characters]` : out;
  }

  async t_list_dir({ path: p }) {
    const d = await this.dir(this.parts(p));
    const rows = [];
    for await (const [name, h] of d.entries()) {
      if (rows.length >= 500) { rows.push("… more"); break; }
      if (h.kind === "directory") rows.push(name + "/");
      else { try { rows.push(`${name}  (${fmtBytes((await h.getFile()).size)})`); } catch { rows.push(name); } }
    }
    rows.sort((a, b) => (b.endsWith("/") - a.endsWith("/")) || a.localeCompare(b));
    return `${this.show(p)}\n` + (rows.join("\n") || "(empty)");
  }

  async t_read_file({ path: p, start_line = 1, max_lines = 400 }) {
    const file = await (await this.file(p)).getFile();
    const text = await file.slice(0, WEB_MAX_READ).text();
    if (text.slice(0, 8000).includes("\u0000")) return `${this.show(p)} looks like a binary file; not shown.`;
    const lines = text.split(/\r?\n/);
    const start = Math.max(1, Math.floor(start_line)), end = Math.min(lines.length, start - 1 + Math.floor(max_lines));
    return `[${this.show(p)} — lines ${start}-${end} of ${lines.length}${file.size > WEB_MAX_READ ? "+, file is large" : ""}]\n`
      + lines.slice(start - 1, end).join("\n");
  }

  async t_search_files({ path: p, query, extension }) {
    const q = String(query).toLowerCase(), hits = [];
    let scanned = 0;
    const skip = new Set(["node_modules", ".git", "__pycache__", ".venv", "venv", "dist", "build"]);
    const walk = async (d, prefix, depth) => {
      if (depth > 12 || hits.length >= 200 || scanned >= 5000) return;
      for await (const [name, h] of d.entries()) {
        const full = prefix ? `${prefix}/${name}` : name;
        if (h.kind === "directory") { if (!skip.has(name) && !name.startsWith(".")) await walk(h, full, depth + 1); continue; }
        if (extension && !name.toLowerCase().endsWith(String(extension).toLowerCase())) continue;
        scanned++;
        try {
          const f = await h.getFile(); if (f.size > 2e6) continue;
          const text = await f.text(); if (text.includes("\u0000")) continue;
          text.split(/\r?\n/).forEach((line, i) => {
            if (hits.length < 200 && line.toLowerCase().includes(q)) hits.push(`${full}:${i + 1}: ${line.trim().slice(0, 200)}`);
          });
        } catch {}
        if (hits.length >= 200 || scanned >= 5000) return;
      }
    };
    const parts = this.parts(p);
    await walk(await this.dir(parts), parts.join("/"), 0);
    return hits.length ? hits.join("\n") + (hits.length >= 200 ? "\n… (first 200 matches)" : "") : `No matches in ${scanned} files.`;
  }

  async write(handle, text) {
    const w = await handle.createWritable();
    await w.write(text); await w.close();
  }

  async t_write_file({ path: p, content }) {
    await this.write(await this.file(p, true), String(content));
    return `Wrote ${this.show(p)} (${String(content).length} characters).`;
  }

  async t_edit_file({ path: p, old_text, new_text }) {
    const h = await this.file(p);
    const text = await (await h.getFile()).text();
    // Models often write \n where the file uses \r\n; match either.
    const crlf = text.includes("\r\n");
    let oldT = String(old_text), newT = String(new_text);
    if (crlf && !text.includes(oldT)) { oldT = oldT.replace(/\r?\n/g, "\r\n"); newT = newT.replace(/\r?\n/g, "\r\n"); }
    let count = text.split(oldT).length - 1;
    if (count === 0) {
      // Forgive common slips: copied line numbers, trailing spaces, line endings.
      const clean = t => t.split(/\r?\n/).map(l => l.replace(/^\s*\d+(\s{2}|\| ?|: )/, "").replace(/\s+$/, ""));
      const want = clean(oldT), lines = text.split(/\r?\n/), norm = lines.map(l => l.replace(/\s+$/, ""));
      while (want.length && !want[want.length - 1]) want.pop();
      const at = [];
      for (let i = 0; i + want.length <= norm.length; i++)
        if (want.length && want.every((w, j) => norm[i + j] === w)) at.push(i);
      if (at.length === 1) {
        const repl = clean(newT); while (repl.length && !repl[repl.length - 1]) repl.pop();
        lines.splice(at[0], want.length, ...repl);
        await this.write(h, lines.join(crlf ? "\r\n" : "\n"));
        return `Edited ${this.show(p)}.`;
      }
      count = at.length;
    }
    if (count === 0) throw new Error("old_text was not found in the file. Copy the exact text from read_file (no line numbers), or use write_file to replace the whole file.");
    if (count > 1) throw new Error(`old_text appears ${count} times; include more surrounding lines so it is unique.`);
    await this.write(h, text.replace(oldT, () => newT));
    return `Edited ${this.show(p)}.`;
  }
}

function fmtBytes(n) {
  return n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(1)} MB`;
}

// ---------------------------------------------------------------- the agent
function webSystemPrompt(folder) {
  return `You are Construct's work agent, running in a web browser on the user's computer.
You can list, read, search, create and edit files in one folder the user chose: "${folder}".
All paths are relative to that folder ("." is the top). You cannot run commands or reach other machines from here; if a task needs that, say so and suggest the Construct desktop app.

How to work:
- Look before you change: list folders and read files before editing them.
- Prefer edit_file for small changes; use write_file for new files.
- Writing and editing files wait for the user's approval; if one is denied, don't retry it the same way—ask or choose another approach.
- Keep going until the task is done, then reply with a short summary of what you did and anything left for the user.`;
}

class WebAgent {
  constructor(emit) { this.emit = emit; this.messages = []; this.abort = null; this.pending = new Map(); this.model = ""; }

  stop() { this.abort?.abort(); for (const [, p] of this.pending) p("no"); this.pending.clear(); }
  reset() { this.stop(); this.messages = []; }
  approve(id, answer) {
    const p = this.pending.get(id);
    if (p) { this.pending.delete(id); p(["yes", "no", "all"].includes(answer) ? answer : "no"); }
  }

  async run(task, tools) {
    this.tools = tools;
    if (!this.messages.length) this.messages.push({ role: "system", content: webSystemPrompt(tools.root.name) });
    this.messages.push({ role: "user", content: task });
    this.approveAll = false; this.failures = {};
    this.abort = new AbortController();
    const signal = this.abort.signal;
    try {
      for (let step = 0; step < WEB_MAX_STEPS; step++) {
        const reply = await this.callModel(signal);
        this.messages.push(reply);
        if (!reply.tool_calls?.length) { this.emit({ type: "done" }); return; }
        for (const call of reply.tool_calls) {
          if (signal.aborted) throw new DOMException("stopped", "AbortError");
          const result = await this.runTool(call, signal);
          this.messages.push({ role: "tool", tool_name: call.function.name, content: result });
        }
      }
      this.emit({ type: "content", text: `\n\n_Stopped after ${WEB_MAX_STEPS} steps. Say "continue" to keep going._` });
      this.emit({ type: "done" });
    } catch (e) {
      if (e.name === "AbortError") { this.emit({ type: "stopped" }); this.closeOpenCalls("Stopped by the user."); }
      else this.emit({ type: "error", error: e.message });
    } finally { this.abort = null; }
  }

  closeOpenCalls(note) {
    const last = this.messages[this.messages.length - 1];
    if (last?.role === "assistant" && last.tool_calls?.length)
      for (const c of last.tool_calls) this.messages.push({ role: "tool", tool_name: c.function.name, content: note });
  }

  async callModel(signal) {
    const r = await api("/api/llm", {
      method: "POST", signal, headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: this.model || state.status?.agent_model || "general", messages: this.messages,
                             tools: this.tools.defs(), options: { num_ctx: 16384 } }),
    });
    if (r.status === 401) throw new Error("The Construct server needs the access key.");
    if (!r.ok) throw new Error(`Construct server error ${r.status}: ${await r.text()}`);
    const reply = { role: "assistant", content: "" }, calls = [];
    let thinking = "", buf = "";
    const reader = r.body.getReader(), dec = new TextDecoder();
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
        if (!line) continue;
        const ev = JSON.parse(line);
        if (ev.meta) { this.emit({ type: "meta", ...ev.meta }); continue; }
        if (ev.error) throw new Error(ev.error);
        const m = ev.message || {};
        if (m.thinking) { thinking += m.thinking; this.emit({ type: "thinking", text: m.thinking }); }
        if (m.content) { reply.content += m.content; this.emit({ type: "content", text: m.content }); }
        if (m.tool_calls) calls.push(...m.tool_calls);
      }
    }
    if (calls.length) reply.tool_calls = calls;
    if (thinking) reply.thinking = thinking;
    return reply;
  }

  async runTool(call, signal) {
    const name = call.function.name;
    let args = call.function.arguments || {};
    if (typeof args === "string") { try { args = JSON.parse(args); } catch { args = {}; } }
    const id = Math.random().toString(36).slice(2, 10);
    this.emit({ type: "tool", id, name, args });
    const reason = this.tools.needsApproval(name, args);
    if (reason && !this.approveAll) {
      const preview = await this.tools.preview(name, args);
      this.emit({ type: "tool_status", id, status: "waiting" });
      const answer = await new Promise(resolve => {
        this.pending.set(id, resolve);
        this.emit({ type: "approval", id, name, args, reason, preview });
      });
      if (signal.aborted) throw new DOMException("stopped", "AbortError");
      if (answer === "all") this.approveAll = true;
      if (answer === "no") { this.emit({ type: "tool_status", id, status: "denied" }); return "The user denied this action."; }
    }
    this.emit({ type: "tool_status", id, status: "running" });
    try {
      const out = await this.tools.run(name, args);
      this.emit({ type: "tool_status", id, status: "done", output: out });
      return out;
    } catch (e) {
      this.emit({ type: "tool_status", id, status: "failed", output: e.message });
      const sig = name + JSON.stringify(args);
      this.failures[sig] = (this.failures[sig] || 0) + 1;
      const hint = this.failures[sig] >= 3 ? " This exact call has now failed 3 times. Do not try it again: take a different approach or explain the problem to the user." : "";
      return `Error: ${e.message}${hint}`;
    }
  }
}

// ---------------------------------------------------------------- remembering the folder
// The folder handle is kept in IndexedDB so it survives a reload (the browser asks again
// for permission on the next visit).
const folderStore = {
  db: () => new Promise((res, rej) => {
    const r = indexedDB.open("construct-work", 1);
    r.onupgradeneeded = () => r.result.createObjectStore("kv");
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  }),
  async get() {
    try { const db = await this.db(); return await new Promise(res => { const q = db.transaction("kv").objectStore("kv").get("folder"); q.onsuccess = () => res(q.result || null); q.onerror = () => res(null); }); }
    catch { return null; }
  },
  async set(h) {
    try { const db = await this.db(); db.transaction("kv", "readwrite").objectStore("kv").put(h, "folder"); } catch {}
  },
};

async function setupWebWork() {
  const supported = "showDirectoryPicker" in window;
  let folder = supported ? await folderStore.get() : null;
  let listener = () => {};
  const agent = new WebAgent(ev => listener(ev));
  const allowed = async () => {
    const opts = { mode: "readwrite" };
    return (await folder.queryPermission(opts)) === "granted" || (await folder.requestPermission(opts)) === "granted";
  };
  setupWork({
    unavailable: supported ? null : window.isSecureContext
      ? "This browser can't open folders for Construct. Use <b>Chrome</b> or <b>Edge</b>, or the Construct desktop app."
      : `Work mode needs a secure address. Open Construct at <b>https://${esc(location.hostname.endsWith(".ts.net") ? location.hostname : "norms-macbook-air.tail0fd6df.ts.net")}</b> in Chrome or Edge, or use the Construct desktop app.`,
    hint: `Construct can read and search files in the folder you choose. Creating or changing a file
      waits for your <b>Approve</b>. Running commands needs the Construct desktop app.`,
    placeholder: "Give Construct a task on the files in your folder…",
    folder: () => folder ? { label: folder.name, title: `Work folder: ${folder.name} (click to change)`, root: "" } : { label: "", title: "" },
    pickFolder: async () => {
      try { folder = await window.showDirectoryPicker({ id: "construct-work", mode: "readwrite" }); }
      catch { return false; }       // cancelled
      await folderStore.set(folder);
      agent.reset();
      return true;
    },
    run: async text => {
      if (!folder) return { error: "Choose a work folder first (the 📁 button at the top)." };
      try { if (!(await allowed())) return { error: "The browser didn't allow access to the folder. Click the 📁 button and allow it." }; }
      catch { return { error: "Click the 📁 button to allow access to the folder again." }; }
      agent.run(text, new FolderTools(folder));
      return null;
    },
    stop: () => agent.stop(), reset: () => agent.reset(),
    messages: () => agent.messages,
    load: m => { agent.reset(); agent.messages = Array.isArray(m) ? m : []; },
    approve: (id, a) => agent.approve(id, a),
    onEvent: cb => { listener = cb; },
  });
}
