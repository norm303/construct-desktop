// The work agent: asks the model on the Construct server what to do, runs tools on this
// computer (or over SSH), and pauses for the user's approval on anything risky.
const os = require("os");

const MAX_STEPS = 30;

function systemPrompt(tools) {
  const win = process.platform === "win32";
  return `You are Construct's work agent, running on the user's ${win ? "Windows" : process.platform} computer "${os.hostname()}".
You can read, search and edit files and run ${win ? "PowerShell" : "shell"} commands on this computer, and reach other machines over SSH or shared folders (\\\\server\\share paths).
Work folder: ${tools.workFolder}  (relative paths are resolved from here)
SSH hosts: ${tools.hosts.length ? tools.hosts.map(h => h.name).join(", ") : "none set up"}

How to work:
- Look before you change: list folders and read files before editing them.
- Prefer edit_file for small changes; use write_file for new files.
- Use ${win ? "PowerShell syntax (Get-ChildItem, Select-String, $env:VAR)" : "POSIX shell syntax"} for run_command.
- Commands, edits and anything on another machine wait for the user's approval; if one is denied, don't retry it the same way—ask or choose another approach.
- Keep going until the task is done, then reply with a short summary of what you did and anything left for the user.
- Never run destructive commands (deleting data, formatting, force-pushing) unless the user clearly asked for exactly that.`;
}

class Agent {
  constructor({ server, apiKey, model, tools, emit, askApproval }) {
    this.server = server.replace(/\/$/, "");
    this.apiKey = apiKey;
    this.model = model || "general";
    this.tools = tools;
    this.emit = emit;               // (event) => void, forwarded to the window
    this.askApproval = askApproval; // (request) => Promise<"yes" | "no" | "all">
    this.messages = [];
    this.approveAll = false;
    this.abort = null;
  }

  stop() { this.abort?.abort(); }

  async run(task) {
    if (!this.messages.length) this.messages.push({ role: "system", content: systemPrompt(this.tools) });
    this.messages.push({ role: "user", content: task });
    this.approveAll = false;
    this.failures = {};
    this.abort = new AbortController();
    const signal = this.abort.signal;
    try {
      for (let step = 0; step < MAX_STEPS; step++) {
        const reply = await this.callModel(signal);
        this.messages.push(reply);
        if (!reply.tool_calls?.length) { this.emit({ type: "done" }); return; }
        for (const call of reply.tool_calls) {
          if (signal.aborted) throw new DOMException("stopped", "AbortError");
          const result = await this.runTool(call, signal);
          this.messages.push({ role: "tool", tool_name: call.function.name, content: result });
        }
      }
      this.emit({ type: "content", text: `\n\n_Stopped after ${MAX_STEPS} steps. Say "continue" to keep going._` });
      this.emit({ type: "done" });
    } catch (e) {
      if (e.name === "AbortError") { this.emit({ type: "stopped" }); this.closeOpenCalls("Stopped by the user."); }
      else this.emit({ type: "error", error: e.message });
    } finally { this.abort = null; }
  }

  // Keep the history valid if a run was cut off between a tool call and its result.
  closeOpenCalls(note) {
    const last = this.messages[this.messages.length - 1];
    if (last?.role === "assistant" && last.tool_calls?.length) {
      for (const c of last.tool_calls) this.messages.push({ role: "tool", tool_name: c.function.name, content: note });
    }
  }

  async callModel(signal) {
    const r = await fetch(`${this.server}/api/llm`, {
      method: "POST", signal,
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${this.apiKey}` },
      body: JSON.stringify({ model: this.model, messages: this.messages, tools: this.tools.defs(), options: { num_ctx: 16384 } }),
    });
    if (r.status === 401) throw new Error("The Construct server refused the access key. Check it in Settings.");
    if (!r.ok) throw new Error(`Construct server error ${r.status}: ${await r.text()}`);
    const reply = { role: "assistant", content: "" };
    const calls = [];
    let thinking = "";
    const dec = new TextDecoder();
    let buf = "";
    for await (const chunk of r.body) {
      buf += dec.decode(chunk, { stream: true });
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
      const answer = await this.askApproval({ id, name, args, reason, preview }, signal);
      if (answer === "all") this.approveAll = true;
      if (answer === "no") {
        this.emit({ type: "tool_status", id, status: "denied" });
        return "The user denied this action.";
      }
    }
    this.emit({ type: "tool_status", id, status: "running" });
    try {
      const out = await this.tools.run(name, args, signal);
      this.emit({ type: "tool_status", id, status: "done", output: out });
      return out;
    } catch (e) {
      if (signal.aborted) throw new DOMException("stopped", "AbortError");
      this.emit({ type: "tool_status", id, status: "failed", output: e.message });
      // Stop a model from repeating the same failing call over and over.
      const sig = name + JSON.stringify(args);
      this.failures[sig] = (this.failures[sig] || 0) + 1;
      const hint = this.failures[sig] >= 3 ? " This exact call has now failed 3 times. Do not try it again: take a different approach or explain the problem to the user." : "";
      return `Error: ${e.message}${hint}`;
    }
  }
}

module.exports = { Agent };
