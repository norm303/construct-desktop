// Tools the work agent can use, and which of them need the user's approval.
// Local reads run freely. Anything that changes something, runs a command, or touches
// another machine (SSH hosts or \\server\share paths) waits for an Approve click.
const fs = require("fs");
const fsp = fs.promises;
const path = require("path");
const os = require("os");
const crypto = require("crypto");
const { spawn } = require("child_process");

const IS_WIN = process.platform === "win32";
const MAX_OUT = 20000;          // characters of output returned to the model
const MAX_READ = 200000;        // bytes read from one file

const DEFS = [
  fn("list_dir", "List the files and folders in a directory.", {
    path: str("Folder path, absolute or relative to the work folder"),
  }, ["path"]),
  fn("read_file", "Read a text file. Returns its text exactly as stored.", {
    path: str("File path"), start_line: num("First line, from 1"), max_lines: num("How many lines (default 400)"),
  }, ["path"]),
  fn("search_files", "Search text files under a folder for a word or phrase (case-insensitive).", {
    path: str("Folder to search"), query: str("Text to find"), extension: str("Only files ending with this, e.g. .py"),
  }, ["path", "query"]),
  fn("write_file", "Create or overwrite a whole file.", {
    path: str("File path"), content: str("The full new content"),
  }, ["path", "content"]),
  fn("edit_file", "Replace one exact piece of text in a file. old_text must appear exactly once.", {
    path: str("File path"), old_text: str("Exact text to replace"), new_text: str("Replacement text"),
  }, ["path", "old_text", "new_text"]),
  fn("run_command", `Run a ${IS_WIN ? "PowerShell" : "shell"} command on this computer and return its output.`, {
    command: str("The command"), cwd: str("Folder to run in (default: work folder)"),
    timeout_s: num("Seconds before it is stopped (default 120)"),
  }, ["command"]),
  fn("list_hosts", "List the network machines you can reach over SSH.", {}, []),
  fn("ssh_run", "Run a shell command on a network machine over SSH.", {
    host: str("Host name from list_hosts"), command: str("The command"), timeout_s: num("Seconds (default 120)"),
  }, ["host", "command"]),
  fn("ssh_read_file", "Read a text file on a network machine.", {
    host: str("Host name from list_hosts"), path: str("Path on that machine"),
  }, ["host", "path"]),
  fn("ssh_write_file", "Create or overwrite a file on a network machine.", {
    host: str("Host name from list_hosts"), path: str("Path on that machine"), content: str("Full new content"),
  }, ["host", "path", "content"]),
];

function fn(name, description, properties, required) {
  return { type: "function", function: { name, description, parameters: { type: "object", properties, required } } };
}
function str(d) { return { type: "string", description: d }; }
function num(d) { return { type: "number", description: d }; }

const isNetworkPath = p => /^(\\\\|\/\/)/.test(p || "");

class Tools {
  constructor({ workFolder, hosts, knownHosts, saveKnownHost, secret }) {
    this.workFolder = workFolder || os.homedir();
    this.hosts = hosts || [];
    this.knownHosts = knownHosts || {};
    this.saveKnownHost = saveKnownHost || (() => {});
    this.secret = secret || (() => null);
  }

  defs() { return DEFS; }

  resolve(p) {
    if (!p) return this.workFolder;
    if (p.startsWith("~")) p = path.join(os.homedir(), p.slice(1));
    return path.isAbsolute(p) || isNetworkPath(p) ? p : path.resolve(this.workFolder, p);
  }

  // Returns null when a call may run freely, or a short reason why it needs approval.
  needsApproval(name, args) {
    const p = args.path && this.resolve(args.path);
    switch (name) {
      case "list_dir": case "read_file": case "search_files":
        return isNetworkPath(p) ? "Reads a shared folder on another machine" : null;
      case "list_hosts": return null;
      case "write_file": return isNetworkPath(p) ? "Writes a file on a shared folder" : "Creates or overwrites a file";
      case "edit_file": return isNetworkPath(p) ? "Edits a file on a shared folder" : "Edits a file";
      case "run_command": return "Runs a command on this computer";
      case "ssh_run": return `Runs a command on ${args.host}`;
      case "ssh_read_file": return `Reads a file on ${args.host}`;
      case "ssh_write_file": return `Writes a file on ${args.host}`;
      default: return "Unknown tool";
    }
  }

  // A short preview shown on the approval card.
  async preview(name, args) {
    try {
      if (name === "edit_file") {
        return `--- ${args.path}\n- ${String(args.old_text).split("\n").join("\n- ")}\n+ ${String(args.new_text).split("\n").join("\n+ ")}`;
      }
      if (name === "write_file" || name === "ssh_write_file") {
        const exists = name === "write_file" && fs.existsSync(this.resolve(args.path));
        const c = String(args.content);
        return `${exists ? "Overwrites" : "Creates"} ${args.path} (${c.split("\n").length} lines)\n\n${c.slice(0, 3000)}${c.length > 3000 ? "\n…" : ""}`;
      }
      if (name === "run_command") return `${args.cwd ? `[in ${args.cwd}]\n` : ""}${args.command}`;
      if (name === "ssh_run") return `[${args.host}] $ ${args.command}`;
    } catch {}
    return JSON.stringify(args, null, 2);
  }

  async run(name, args, signal) {
    const f = this["t_" + name];
    if (!f) throw new Error(`No tool named ${name}`);
    const out = String(await f.call(this, args, signal));
    return out.length > MAX_OUT ? out.slice(0, MAX_OUT) + `\n… [cut: ${out.length - MAX_OUT} more characters]` : out;
  }

  // ---------------------------------------------------------------- local files
  async t_list_dir({ path: p }) {
    const dir = this.resolve(p);
    const entries = await fsp.readdir(dir, { withFileTypes: true });
    const rows = await Promise.all(entries.slice(0, 500).map(async e => {
      if (e.isDirectory()) return `${e.name}/`;
      try { const st = await fsp.stat(path.join(dir, e.name)); return `${e.name}  (${fmtSize(st.size)})`; }
      catch { return e.name; }
    }));
    rows.sort((a, b) => (b.endsWith("/") - a.endsWith("/")) || a.localeCompare(b));
    return `${dir}\n` + (rows.join("\n") || "(empty)") + (entries.length > 500 ? `\n… ${entries.length - 500} more` : "");
  }

  async t_read_file({ path: p, start_line = 1, max_lines = 400 }) {
    const file = this.resolve(p);
    const fh = await fsp.open(file, "r");
    try {
      const buf = Buffer.alloc(MAX_READ);
      const { bytesRead } = await fh.read(buf, 0, MAX_READ, 0);
      if (buf.subarray(0, Math.min(bytesRead, 8000)).includes(0)) return `${file} looks like a binary file; not shown.`;
      const lines = buf.subarray(0, bytesRead).toString("utf8").split(/\r?\n/);
      const start = Math.max(1, Math.floor(start_line)), end = Math.min(lines.length, start - 1 + Math.floor(max_lines));
      // Plain text (no line numbers), so the model can copy it straight into edit_file.
      const body = lines.slice(start - 1, end).join("\n");
      return `[${file} — lines ${start}-${end} of ${lines.length}${bytesRead === MAX_READ ? "+, file is large" : ""}]\n${body}`;
    } finally { await fh.close(); }
  }

  async t_search_files({ path: p, query, extension }) {
    const root = this.resolve(p), q = String(query).toLowerCase(), hits = [];
    let scanned = 0;
    const skip = new Set(["node_modules", ".git", "__pycache__", ".venv", "venv", "dist", "build", "$RECYCLE.BIN"]);
    async function walk(dir, depth) {
      if (depth > 12 || hits.length >= 200 || scanned >= 5000) return;
      let entries; try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) { if (!skip.has(e.name) && !e.name.startsWith(".")) await walk(full, depth + 1); continue; }
        if (extension && !e.name.toLowerCase().endsWith(extension.toLowerCase())) continue;
        scanned++;
        try {
          const st = await fsp.stat(full); if (st.size > 2e6) continue;
          const text = await fsp.readFile(full, "utf8");
          if (text.includes("\u0000")) continue;
          text.split(/\r?\n/).forEach((line, i) => {
            if (hits.length < 200 && line.toLowerCase().includes(q)) hits.push(`${path.relative(root, full)}:${i + 1}: ${line.trim().slice(0, 200)}`);
          });
        } catch {}
        if (hits.length >= 200 || scanned >= 5000) return;
      }
    }
    await walk(root, 0);
    return hits.length ? hits.join("\n") + (hits.length >= 200 ? "\n… (first 200 matches)" : "") : `No matches in ${scanned} files.`;
  }

  async t_write_file({ path: p, content }) {
    const file = this.resolve(p);
    await fsp.mkdir(path.dirname(file), { recursive: true });
    await fsp.writeFile(file, String(content), "utf8");
    return `Wrote ${file} (${String(content).length} characters).`;
  }

  async t_edit_file({ path: p, old_text, new_text }) {
    const file = this.resolve(p);
    let text = await fsp.readFile(file, "utf8");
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
        const eol = crlf ? "\r\n" : "\n";
        const repl = clean(newT); while (repl.length && !repl[repl.length - 1]) repl.pop();
        lines.splice(at[0], want.length, ...repl);
        await fsp.writeFile(file, lines.join(eol), "utf8");
        return `Edited ${file}.`;
      }
      count = at.length;
    }
    if (count === 0) throw new Error("old_text was not found in the file. Copy the exact text from read_file (no line numbers), or use write_file to replace the whole file.");
    if (count > 1) throw new Error(`old_text appears ${count} times; include more surrounding lines so it is unique.`);
    await fsp.writeFile(file, text.replace(oldT, () => newT), "utf8");
    return `Edited ${file}.`;
  }

  // ---------------------------------------------------------------- commands
  t_run_command({ command, cwd, timeout_s = 120 }, signal) {
    const dir = this.resolve(cwd);
    const [exe, argv] = IS_WIN
      ? ["powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", command]]
      : [process.env.SHELL || "/bin/zsh", ["-lc", command]];
    return new Promise(resolve => {
      const child = spawn(exe, argv, { cwd: dir, windowsHide: true, env: process.env });
      let out = "";
      const add = d => { if (out.length < MAX_OUT * 2) out += d.toString(); };
      child.stdout.on("data", add); child.stderr.on("data", add);
      const kill = () => { try { IS_WIN ? spawn("taskkill", ["/pid", child.pid, "/T", "/F"]) : child.kill("SIGKILL"); } catch {} };
      const timer = setTimeout(() => { out += `\n[stopped after ${timeout_s}s]`; kill(); }, timeout_s * 1000);
      signal?.addEventListener("abort", () => { out += "\n[stopped by user]"; kill(); });
      child.on("error", e => { clearTimeout(timer); resolve(`Could not start: ${e.message}`); });
      child.on("close", code => { clearTimeout(timer); resolve(`exit code ${code}\n${out.trim() || "(no output)"}`); });
    });
  }

  // ---------------------------------------------------------------- SSH
  t_list_hosts() {
    if (!this.hosts.length) return "No SSH hosts are set up. The user can add them in Settings.";
    return this.hosts.map(h => `${h.name}: ${h.username}@${h.host}:${h.port || 22}${h.notes ? ` — ${h.notes}` : ""}`).join("\n");
  }

  connect(name) {
    const h = this.hosts.find(x => x.name === name);
    if (!h) throw new Error(`Unknown host "${name}". Use list_hosts.`);
    const { Client } = require("ssh2");
    const conn = new Client();
    const cfg = { host: h.host, port: h.port || 22, username: h.username, readyTimeout: 15000 };
    if (h.keyPath) cfg.privateKey = fs.readFileSync(h.keyPath.replace(/^~/, os.homedir()));
    const pass = this.secret("ssh:" + h.name);
    if (pass) { if (cfg.privateKey) cfg.passphrase = pass; else cfg.password = pass; }
    if (!cfg.privateKey && !pass) cfg.agent = IS_WIN ? "\\\\.\\pipe\\openssh-ssh-agent" : process.env.SSH_AUTH_SOCK;
    // Trust on first use: remember the server's key and refuse if it ever changes.
    const id = `${h.host}:${cfg.port}`;
    cfg.hostVerifier = key => {
      const fp = crypto.createHash("sha256").update(key).digest("base64");
      if (!this.knownHosts[id]) { this.knownHosts[id] = fp; this.saveKnownHost(id, fp); return true; }
      return this.knownHosts[id] === fp;
    };
    return new Promise((resolve, reject) => {
      conn.on("ready", () => resolve(conn))
        .on("error", e => reject(new Error(e.level === "client-authentication" ? `Login to ${name} failed` :
          /verification/i.test(e.message) ? `${name}'s host key changed since last time. Refusing to connect (possible impersonation). Clear it in Settings if the server was reinstalled.` : e.message)))
        .connect(cfg);
    });
  }

  async t_ssh_run({ host, command, timeout_s = 120 }, signal) {
    const conn = await this.connect(host);
    return new Promise((resolve, reject) => {
      const done = r => { clearTimeout(timer); conn.end(); resolve(r); };
      const timer = setTimeout(() => done(`[stopped after ${timeout_s}s]`), timeout_s * 1000);
      signal?.addEventListener("abort", () => done("[stopped by user]"));
      conn.exec(command, (err, stream) => {
        if (err) { clearTimeout(timer); conn.end(); return reject(err); }
        let out = "";
        const add = d => { if (out.length < MAX_OUT * 2) out += d.toString(); };
        stream.on("data", add).stderr.on("data", add);
        stream.on("close", code => done(`exit code ${code}\n${out.trim() || "(no output)"}`));
      });
    });
  }

  async sftp(host, fnc) {
    const conn = await this.connect(host);
    try {
      const sftp = await new Promise((res, rej) => conn.sftp((e, s) => e ? rej(e) : res(s)));
      return await fnc(sftp);
    } finally { conn.end(); }
  }

  t_ssh_read_file({ host, path: p }) {
    return this.sftp(host, sftp => new Promise((res, rej) => {
      let data = Buffer.alloc(0);
      sftp.createReadStream(p, { end: MAX_READ - 1 })
        .on("data", d => { data = Buffer.concat([data, d]); })
        .on("error", rej)
        .on("close", () => res(`${host}:${p}\n` + data.toString("utf8").split(/\r?\n/).map((l, i) => `${String(i + 1).padStart(5)}  ${l}`).join("\n")));
    }));
  }

  t_ssh_write_file({ host, path: p, content }) {
    return this.sftp(host, sftp => new Promise((res, rej) =>
      sftp.writeFile(p, String(content), e => e ? rej(e) : res(`Wrote ${host}:${p} (${String(content).length} characters).`))));
  }
}

function fmtSize(n) {
  return n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(1)} MB`;
}

module.exports = { Tools, isNetworkPath };
