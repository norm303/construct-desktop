# Construct

A local LLM setup with several models: one chat UI and one OpenAI-compatible API in front of
Ollama, with automatic routing and document search. Tuned for an M3 MacBook with 16 GB.

## Start

```bash
./setup.sh      # once: installs Ollama + Python deps, pulls ~78 GB of models
./autostart.sh  # once: Ollama and Construct start at login and restart if they stop
                # (./autostart.sh off | status; ./start.sh runs them by hand instead)
```

Then open http://127.0.0.1:8800. Run `sudo ./gpu-limit.sh` once so the GPU may use 13 GB at
every boot (gpt-oss:20b needs it; plain `sudo sysctl` resets on restart).

**Construct Toolbar** puts Construct's icon in the Mac's menu bar (top right): solid when Construct is
running, dimmer while it's busy or the models are down, faint when stopped. Its menu
shows CPU, memory and loaded models, and has Open, Start, Stop, Restart and Status. "Hide this
icon" quits only the icon (Construct keeps running); open Construct Toolbar from Applications to
bring it back. It opens at login (`toolbar/build.sh nologin` turns that off). Rebuild it with
`toolbar/build.sh install`. (`shortcuts/build.py` makes the same actions as separate apps.) The project lives in `~/Construct` (with a shortcut in
Documents): macOS won't let background services read the Documents folder. Service logs are
in `~/Library/Logs/Construct/`.

## Models (edit `config.json` to change)

| Route     | Model              | Size   | Used for                                 |
|-----------|--------------------|--------|------------------------------------------|
| fast      | qwen3:4b-instruct  | 2.5 GB | greetings, short questions, routing      |
| general   | qwen3:8b           | 5.2 GB | everyday writing and explaining          |
| code      | qwen2.5-coder:7b   | 4.7 GB | code                                     |
| reasoning | qwen3:14b (thinks) | 9.3 GB | math, logic, planning, analysis          |
| large     | gpt-oss:20b        | 14 GB  | hardest questions (pick by hand)         |
| vision    | gemma4:12b         | 7.7 GB | pictures (used when you attach one)      |
| code-14b  | qwen2.5-coder:14b  | 9.0 GB | bigger code model (pick by hand)         |
| deepseek  | deepseek-r1:14b    | 9.0 GB | step-by-step reasoning (pick by hand)    |
| hermes    | hermes4:14b        | 9.0 GB | Nous Research Hermes 4, thinks first (pick by hand) |
| embed     | nomic-embed-text   | 0.3 GB | document search                          |

Ollama keeps up to 3 models in memory (`OLLAMA_MAX_LOADED_MODELS`), uses flash attention and
an 8-bit KV cache to fit more, and unloads models after 30 idle minutes. Loading the 14B model
pushes others out; that's expected on 16 GB.

**Large model** (gpt-oss:20b) is slow on 16 GB (about 1 token/s in testing) and runs alone: choosing one unloads every other model first, and Auto
never switches to them on its own. They use a 4K context to fit. By default macOS lets the GPU
use only about 10–11 GB of memory, so part of a large model runs on the CPU and is slower. To
let the GPU use more (resets on reboot; close other heavy apps first):

```bash
sudo sysctl iogpu.wired_limit_mb=13312
```

## Routing

`Auto` chooses among Fast, General (Qwen 3.5 9B), Code, Reasoning and Medical (MedGemma 2).
Fast rules go first (small talk, code, multi-step reasoning, health questions); if those
can't tell, the 4B model classifies it. A picture goes to Vision, or to Medical when the
message is about health. Models with `"auto": false` are picked by hand only. If the chosen
model isn't installed, it falls back. A route can add its own instructions with `"system"`.

## API

`http://127.0.0.1:8800/v1` speaks the OpenAI Chat Completions format (streaming too).
Model names: `construct-auto`, `construct-rag` (auto + your documents), `construct-fast`,
`construct-general`, `construct-code`, `construct-reasoning`, or any installed Ollama name.
Responses carry `X-Construct-Route` / `X-Construct-Model` headers; thinking arrives as
`reasoning_content`.

```bash
curl http://127.0.0.1:8800/v1/chat/completions -H 'content-type: application/json' \
  -d '{"model":"construct-auto","messages":[{"role":"user","content":"hello"}]}'
```

## Web search
Tick **🌐 Web** under the message box. Construct writes a short search query (with the fast
model), searches DuckDuckGo, reads the top pages on the Mac and gives them to the model, which
cites them as numbered links. Only the search words go to DuckDuckGo; the pages are fetched by
the Mac. Code: `construct/web.py`.

## Voice to text
The 🎤 in the message box: tap, speak, tap again. Whisper ("small", in `data/whisper/small`)
turns the recording into text on the Mac's CPU, offline, and the words land in the box to
check before sending. Phones need the https address for the microphone. The model selector
sits in the message box beside it.

## Read aloud
Every reply has **🔊 Read aloud**. The voice is Kokoro (`data/voice`, about 350 MB, downloaded
by `setup.sh`), a natural-sounding voice model that runs on the Mac's CPU at about 4× real time.
Pick the voice and speed, or have every reply read automatically, in **Preferences & memory**.
API: `POST /api/tts {"text", "voice", "speed"}` returns a WAV.

## Rules, Second Brain and Memory folder (Preferences & memory)
- **Rules**: instructions every model follows: chats, Work mode, the desktop agent and the API.
- **Second Brain**: paste the path of the folder with your company and project files. Construct
  indexes it (text, Markdown, code, PDF, DOCX) and checks for changes every 10 minutes. Tick
  "🧠 Second Brain" under the message box to search it; answers cite the file.
- **Memory folder**: .md and .txt notes Construct reads in every chat. It writes there only
  when you ask ("remember that ..."), into `Construct memories.md`.

If macOS blocks a folder (Documents, Desktop, iCloud), give Python Full Disk Access in
System Settings > Privacy & Security, or use a folder elsewhere.

## Memory
Facts you ask Construct to remember are added to every chat. Without a memory folder they are
kept in the app; see, edit, add or delete them in **Preferences & memory**. Automatic notes
(without being asked) are off unless you turn them on there.

## Dark mode
The ◐ button at the top right cycles Auto (follows the device), Light and Dark.

## Hermes Agent
[Hermes Agent](https://hermes-agent.nousresearch.com) (Nous Research) is installed in `~/.hermes`
and uses the Mac's models through Ollama: `gemma4-agent:12b`, Gemma 4 12B with the 64K window
Hermes requires (Qwen3 and Hermes 4 stop at 40K). Start it with `hermes` in a new Terminal
window. The first message of a session takes about 2 minutes while the model reads Hermes's
instructions; later turns are quick. Settings: `hermes config set model.<key> <value>`
(provider `custom`, base_url `http://127.0.0.1:11434/v1`, context_length/ollama_num_ctx 65536).
It was installed without computer control (`--skip-computer-use`), and borrowing Claude Code's
login is off (`auth.adopt_external_logins false`).

## Documents

Add PDF, DOCX, text, Markdown or code files from the sidebar. They are chunked, embedded
locally and stored in `data/construct.db`. Turn on "Use documents" to search them per message.

## Files

- `construct/server.py` – web server, chat + OpenAI API
- `construct/router.py` – model routing
- `construct/rag.py`, `construct/store.py` – document search and SQLite storage
- `static/` – the UI

## Pictures

Attach, paste or drop a picture into the message box. Auto sends it (and follow-ups in that
chat) to the vision model. The API accepts OpenAI-style `image_url` parts with data URLs.

## Remote control (phone → desktop app)
Like Claude's Remote Control: from your phone, watch and drive the Work session running in the
Construct desktop app on any of your computers.
1. In the desktop app, open **Settings** and turn on **Allow remote control from your phone**
   (optionally give the computer a name).
2. On the phone, open Construct, go to **Work** and tap **🛰 Remote**, then pick the computer.

Tasks run on that computer, in its work folder and with its SSH hosts. Every command or file
change still waits for an Approve, on the phone or the computer, and Stop and New session work
from either. Both screens show the same session; the computer saves it. The Construct server
only relays (`construct/remote.py`); it keeps nothing on disk.

## Desktop apps (Mac + Windows)

`desktop/` is an Electron app with the same chat UI plus **Work mode**: an agent that reads,
searches and edits files, runs commands (PowerShell on Windows), and reaches other machines
over SSH or `\\server\share` paths.

- Reading and listing local files runs freely. Editing files, running commands, and anything
  on another machine waits for **Approve / Deny / Approve all for this task**.
- SSH hosts are added in Settings. Passwords are encrypted by the OS keychain; a server's host
  key is remembered on first connect and a changed key is refused.
- The Mac app talks to `127.0.0.1:8800` with no key. Devices on the home network can open the
  web UI at `http://<mac-ip>:8800` with no key either (the `open_networks` list in
  `config.json`; empty it to require the key again). Everything else, Tailscale included,
  needs the access key in `data/api_key`. Everyone on the home network shares the same chats
  and documents.

Install on Windows: open `http://norms-macbook-air.tail0fd6df.ts.net:8800/download` on the PC (or the
latest GitHub release) and run the installer.

### Away from home (Tailscale)

The Mac and PCs share a Tailscale network, so the Windows app uses the Mac's Tailscale name
(`norms-macbook-air.tail0fd6df.ts.net`) at home and away. Traffic is encrypted by Tailscale and
nothing is opened to the internet. Tailscale machines can also be added as SSH hosts by name.

```bash
cd desktop && npm install
npm start            # run from source
npm run dist:mac     # dist/Construct-<v>-arm64.dmg
npm run dist:win     # dist/Construct-Setup-<v>.exe (builds fine on the Mac)
```

### Monitoring and phones

- `data/monitor_key` is a second key that can only read `GET /api/status` (Ollama up, models
  installed and loaded). Give it to monitoring tools instead of the main key.
- The web page fits phone screens (the sidebar slides in from ☰). On a phone with Tailscale,
  open `https://norms-macbook-air.tail0fd6df.ts.net` and enter the access key once. Use the
  https address: phones only allow the microphone (voice to text) on https. Add it to the Home
  Screen from there.

### Work mode in a web browser

The web page has Work mode too. The agent runs in the browser and works on files in one folder
you pick (list, read, search, write, edit; writes wait for Approve). A web page can't run
commands or SSH; that needs the desktop app. Folder access needs **Chrome or Edge** on a secure
address: `http://127.0.0.1:8800` on the Mac, or over Tailscale:

    tailscale serve --bg 8800

(turned on; it survives restarts) which serves `https://norms-macbook-air.tail0fd6df.ts.net`. Requests through that address need
the access key (the page asks for it once). The screens live in `static/work.js` and are shared
with the desktop app; `static/webwork.js` is the browser agent.

### Auto-updates

Installed apps check GitHub Releases every 4 hours and install updates on restart.
`.github/workflows/release.yml` builds both apps when you push a tag:
bump `version` in `desktop/package.json`, commit, then `git push && git tag v0.1.1 && git push origin v0.1.1`.
The repository must be public for updates to download without a token. Windows updates work
unsigned (SmartScreen warns on first install); macOS updates need an Apple Developer ID
certificate (`MAC_CSC_LINK` / `MAC_CSC_KEY_PASSWORD` secrets).
