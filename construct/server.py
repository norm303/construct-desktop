"""Construct: one local endpoint and UI in front of several Ollama models."""
import asyncio
import hmac
import ipaddress
import json
import re
import platform
import secrets
import time
import uuid

import psutil

from fastapi import FastAPI, HTTPException, Request, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse, Response, StreamingResponse
from fastapi.staticfiles import StaticFiles

from . import DATA, ROOT, brain, load_config, rag, remote, stt, voice, web
from .ollama import Ollama
from .router import is_medical, route
from .store import Store

config = load_config()
ollama = Ollama(config["ollama_url"])
store = Store()
app = FastAPI(title="Construct")
app.mount("/static", StaticFiles(directory=ROOT / "static"), name="static")

# ---------------------------------------------------------------- network access
# This Mac's own browser (127.0.0.1) and devices on the home network ("open_networks" in
# config.json) need no key. Anything else, Tailscale included, must send
# "Authorization: Bearer <key>". The key lives in data/api_key.
KEY_FILE = DATA / "api_key"
if not KEY_FILE.exists():
    KEY_FILE.write_text(secrets.token_urlsafe(24))
    KEY_FILE.chmod(0o600)
API_KEY = KEY_FILE.read_text().strip()
# A second, weaker key for monitoring tools: it can only read GET /api/status.
MONITOR_KEY_FILE = DATA / "monitor_key"
if not MONITOR_KEY_FILE.exists():
    MONITOR_KEY_FILE.write_text(secrets.token_urlsafe(24))
    MONITOR_KEY_FILE.chmod(0o600)
MONITOR_KEY = MONITOR_KEY_FILE.read_text().strip()
LOCAL = {"127.0.0.1", "::1", "localhost"}
OPEN_NETS = [ipaddress.ip_network(n) for n in config.get("open_networks", [])]


def no_key_needed(host: str | None, headers) -> bool:
    if not host:
        return False
    # "tailscale serve" (the HTTPS address) proxies from 127.0.0.1 but marks the request as
    # forwarded: those come from Tailscale, so they need the key like any other.
    if "x-forwarded-for" in headers or "tailscale-user-login" in headers:
        return False
    if headers.get("host", "").split(":")[0].endswith(".ts.net"):
        return False
    if host in LOCAL:
        return True
    try:
        ip = ipaddress.ip_address(host)
    except ValueError:
        return False
    return any(ip in n for n in OPEN_NETS)


@app.middleware("http")
async def require_key(request: Request, call_next):
    # The page itself, its scripts and the installers hold no secrets; chats, documents and
    # models (everything under /api and /v1) need the key.
    path = request.url.path
    public = path in PUBLIC_PATHS or path.startswith(("/static/", "/download", "/apple-touch-icon"))
    if request.method != "OPTIONS" and not public and not no_key_needed(request.client and request.client.host, request.headers):
        sent = request.headers.get("authorization", "").removeprefix("Bearer ").strip()
        monitor = request.method == "GET" and path == "/api/status" and hmac.compare_digest(sent, MONITOR_KEY)
        if not monitor and not hmac.compare_digest(sent, API_KEY):
            return JSONResponse({"detail": "Missing or wrong Construct access key"}, status_code=401)
    return await call_next(request)


# Added after the key check so it wraps it: preflight requests and 401s still get CORS headers.
app.add_middleware(CORSMiddleware, allow_origins=["*"], allow_methods=["*"],
                   allow_headers=["*"], expose_headers=["X-Construct-Route", "X-Construct-Model"])

SYSTEM = ("You are Construct, a helpful assistant running entirely on the user's own Mac. "
          "Be direct and accurate. Use Markdown for structure and fenced code blocks for code.")


# ---------------------------------------------------------------- helpers
async def installed() -> set[str]:
    try:
        names = {m["name"] for m in await ollama.tags()}
        return names | {n.removesuffix(":latest") for n in names}
    except Exception:
        return set()


def vision_route() -> str | None:
    return next((k for k, v in config["models"].items() if v.get("vision")), None)


async def resolve(requested: str, text: str, has_images: bool = False) -> tuple[str, str, bool, str]:
    """Maps a requested model ('auto', a route key or an Ollama name) to
    (route_key, ollama_model, think, reason)."""
    models = config["models"]
    req = (requested or "auto").removeprefix("construct-")
    vk = vision_route()
    med = models.get("medical", {})
    if (has_images and req in ("auto", "rag") and med.get("vision") and med.get("auto", True)
            and med["name"] in await installed() and is_medical(text)):
        return "medical", med["name"], med.get("think", False), "medical image"
    if has_images and vk and (req in ("auto", "rag") or not models.get(req, {}).get("vision", req == "custom")):
        why = "image attached" if req in ("auto", "rag") else f"image attached; {req} can't see images"
        return vk, models[vk]["name"], models[vk].get("think", False), why
    if req in ("auto", "rag"):
        key, why = await route(ollama, config, text, await installed())
        return key, models[key]["name"], models[key].get("think", False), why
    if req in models:
        return req, models[req]["name"], models[req].get("think", False), "chosen"
    return "custom", requested, False, "chosen"


def rules_message() -> str | None:
    rules = (store.setting("rules", "") or "").strip()
    return ("The user's rules. Always follow them, in every answer and every task:\n" + rules) if rules else None


def memory_message() -> str | None:
    if not store.setting("memory_on", True):
        return None
    parts = []
    mems = store.memories()[-60:]
    if mems:
        parts.append("What you remember about the user from earlier chats:\n"
                     + "\n".join(f"- {m['text']}" for m in mems))
    notes, _ = brain.memory_text(store.setting("memory_folder", ""))
    if notes:
        parts.append("The user's memory files (their own notes about themselves, their company and "
                     "projects):\n" + notes)
    if not parts:
        return None
    return "\n\n".join(parts) + "\n\nUse this when relevant; don't mention it unless it helps."


def system_prompt(base: str = SYSTEM, memory: bool = True) -> str:
    extra = [m for m in (rules_message(), memory_message() if memory else None) if m]
    return "\n\n".join([base] + extra)


async def build_messages(history: list[dict], question: str, use_docs: bool, doc_ids=None,
                         keep_images: bool = True, use_brain: bool = False):
    sources = []
    msgs = [{"role": "system", "content": system_prompt()}]
    where = tuple(s for s, on in (("upload", use_docs), ("brain", use_brain)) if on)
    if where:
        try:
            sources = await rag.retrieve(ollama, store, config, question, doc_ids, where)
        except Exception:
            sources = []
        if sources:
            msgs.append({"role": "system", "content": rag.context_message(sources)})
    for m in history:
        if m["role"] in ("user", "assistant"):
            msg = {"role": m["role"], "content": m["content"]}
            imgs = m.get("images") or (m.get("meta") or {}).get("images")
            if imgs and keep_images:
                msg["images"] = imgs
            msgs.append(msg)
    return msgs, sources


async def prepare(key: str, model: str) -> dict:
    """Per-model Ollama options; large 'exclusive' models get memory to themselves."""
    spec = config["models"].get(key, {})
    if spec.get("exclusive"):
        try:
            await ollama.unload_others(model)
        except Exception:
            pass
    return dict(spec.get("options", {}))


def sse(event: dict) -> str:
    return f"data: {json.dumps(event)}\n\n"


async def make_title(cid: str, question: str):
    try:
        t = await asyncio.wait_for(ollama.chat(
            config["models"]["fast"]["name"],
            [{"role": "user", "content": "Write a 3-6 word title for a chat that starts with this "
              f"message. Reply with the title only, no quotes.\n\n{question[:500]}"}],
            options={"temperature": 0.2, "num_predict": 20}), 20)
        t = t.strip().strip('"').splitlines()[0][:60]
        if t:
            store.rename(cid, t)
    except Exception:
        pass


MEMORY_PROMPT = """You decide what a personal assistant should remember long-term about its user.
Only save facts the user states about THEMSELVES in their message: who they are, their work,
projects, setup, devices, tools, preferences, people and places in their life, or anything
they explicitly ask you to remember. A question is never a fact: "who made you?" or "what is
X?" says nothing about the user. Skip requests, small talk, facts about the world or about
you (the assistant), and anything already known. Write each fact as a short sentence about
the user ("Uses a 16 GB M3 MacBook Air."). Most messages have nothing to remember: then return
an empty list.

Already known:
{known}"""


async def remember(message: str) -> tuple[list[str], str]:
    """Saves lasting facts about the user from their message. When the user asks to remember
    something and a Memory folder is set, it goes into that folder; otherwise into Construct's
    own list (automatic notes only when automatic memory is on)."""
    asked = bool(brain.ASK_TO_REMEMBER.search(message))
    folder = store.setting("memory_folder", "")
    if not store.setting("memory_on", True) or len(message) < 12:
        return [], ""
    if not asked and not store.setting("auto_memory", False):
        return [], ""
    known = "\n".join(f"- {m['text']}" for m in store.memories()[-60:]) or "(nothing yet)"
    schema = {"type": "object", "properties": {"facts": {"type": "array", "items": {"type": "string"}}},
              "required": ["facts"]}
    try:
        out = await asyncio.wait_for(ollama.chat(
            config["models"]["fast"]["name"],
            [{"role": "system", "content": MEMORY_PROMPT.format(known=known)},
             {"role": "user", "content": message[:2000]}],
            options={"temperature": 0, "num_predict": 200}, fmt=schema), 20)
        facts = [f.strip() for f in json.loads(out).get("facts", []) if isinstance(f, str) and 8 < len(f.strip()) < 300]
    except Exception:
        return []
    # The small model sometimes invents details. Keep a fact only if its names and numbers
    # (capitalised words after the first, and anything with a digit) are in the message.
    def grounded(f):
        low = message.lower()
        words = re.findall(r"[A-Za-z0-9$][\w$.,'-]*", f)
        key = [w.strip(".,") for i, w in enumerate(words) if (i > 0 and w[0].isupper()) or any(c.isdigit() for c in w)]
        return all(k.lower() in low for k in key)
    facts = [f for f in facts if grounded(f)]
    have = {m["text"].lower() for m in store.memories()}
    if asked and folder:
        try:
            brain.write_memory(folder, facts[:5])
            return facts[:5], "memory folder"
        except Exception as e:
            print("memory folder write failed:", e)
    saved = []
    for f in facts[:3]:
        if f.lower() not in have:
            store.add_memory(f, "you" if asked else "auto")
            saved.append(f)
    return saved, "Construct"


# ---------------------------------------------------------------- UI + app API
@app.get("/")
async def index():
    return FileResponse(ROOT / "static" / "index.html")


# Phones look for icons at the top of the site when the page is added to the Home Screen
# (/apple-touch-icon.png, /apple-touch-icon-120x120-precomposed.png, /favicon.ico ...).
# These are public like the page itself; without them iOS draws a plain letter.
PUBLIC_PATHS = {"/", "/favicon.ico", "/manifest.webmanifest"}


@app.get("/favicon.ico")
async def favicon():
    return FileResponse(ROOT / "static" / "icon.png", media_type="image/png")


@app.get("/apple-touch-icon{rest:path}")
async def touch_icon(rest: str):
    return FileResponse(ROOT / "static" / "apple-touch-icon.png", media_type="image/png")


@app.get("/manifest.webmanifest")
async def manifest():
    return JSONResponse({
        "name": "Construct", "short_name": "Construct", "start_url": "/", "scope": "/",
        "display": "standalone", "background_color": "#2c2e3a", "theme_color": "#2c2e3a",
        "icons": [{"src": "/static/icon-192.png", "sizes": "192x192", "type": "image/png"},
                  {"src": "/static/icon-512.png", "sizes": "512x512", "type": "image/png"},
                  {"src": "/static/apple-touch-icon.png", "sizes": "180x180", "type": "image/png"}]},
        media_type="application/manifest+json")


def system_stats() -> dict:
    """This Mac's load, for monitoring (the Field Console reads these from /api/status)."""
    vm = psutil.virtual_memory()
    disks = []
    for mount in ("/System/Volumes/Data", "/"):
        try:
            u = psutil.disk_usage(mount)
        except OSError:
            continue
        disks.append({"mount": mount, "total_gb": round(u.total / 1e9), "used_pct": round(u.percent)})
    return {
        "cpu": round(psutil.cpu_percent(interval=None), 1),   # since the previous call (warmed up at start)
        "ram": round(vm.percent),
        "ram_total_gb": round(vm.total / 2**30, 1),
        "disk": max((d["used_pct"] for d in disks), default=None),
        "disks": disks,
        "uptime_s": int(time.time() - psutil.boot_time()),
        "os": f"macOS {platform.mac_ver()[0]}" if platform.mac_ver()[0] else platform.platform(),
    }


psutil.cpu_percent(interval=None)   # warm-up, so the first real reading isn't 0


@app.get("/api/status")
async def status():
    try:
        tags = await ollama.tags()
        running = await ollama.running()
        up = True
    except Exception:
        tags, running, up = [], [], False
    have = {m["name"] for m in tags} | {m["name"].removesuffix(":latest") for m in tags}
    return {
        "ollama": up,
        "agent_model": config.get("agent_model", "general"),
        "routes": {k: {**v, "installed": v["name"] in have} for k, v in config["models"].items()},
        "embed_model": {"name": config["embed_model"], "installed": config["embed_model"] in have},
        "installed": [{"name": m["name"], "size": m.get("size")} for m in tags],
        "running": [{"name": m["name"], "vram": m.get("size_vram")} for m in running],
        **system_stats(),
    }


@app.get("/api/conversations")
async def conversations():
    return store.conversations()


@app.get("/api/conversations/{cid}")
async def conversation(cid: str):
    c = store.conversation(cid)
    if not c:
        raise HTTPException(404)
    return c


@app.delete("/api/conversations/{cid}")
async def delete_conversation(cid: str):
    store.delete_conversation(cid)
    return {"ok": True}


@app.post("/api/chat")
async def chat(req: Request):
    body = await req.json()
    question = (body.get("message") or "").strip()
    if not question:
        raise HTTPException(400, "empty message")
    cid = body.get("conv_id")
    first = not cid or not store.conversation(cid)
    if first:
        cid = store.new_conversation(question[:50])
    history = store.conversation(cid)["messages"]
    images = [i.split(",", 1)[-1] for i in body.get("images") or []][:4]
    store.add_message(cid, "user", question, {"images": images} if images else None)

    async def gen():
        try:
            # In Auto, follow-ups about an earlier picture stay with the vision model.
            past_images = any((m.get("meta") or {}).get("images") for m in history)
            auto = body.get("model", "auto") in ("auto", "rag")
            key, model, think, why = await resolve(body.get("model", "auto"), question,
                                                   bool(images) or (auto and past_images))
            msgs, sources = await build_messages(
                history + [{"role": "user", "content": question, "images": images}], question,
                body.get("use_docs", False), body.get("doc_ids"),
                keep_images=bool(config["models"].get(key, {}).get("vision")) or key == "custom",
                use_brain=bool(body.get("brain")) and bool(store.setting("brain_folder", "")))
            extra = config["models"].get(key, {}).get("system")    # a route's own instructions
            if extra:
                msgs[0]["content"] += "\n\n" + extra
            web_hits, offline = [], False
            if body.get("web"):
                yield sse({"type": "status", "conv_id": cid, "text": "Searching the web…"})
                big = config["models"].get(key, {}).get("exclusive")
                q = " ".join(question.split()[:12]) if big else await web.make_query(
                    ollama, config["models"]["fast"]["name"], history, question)
                yield sse({"type": "status", "conv_id": cid, "text": f"Reading results for “{q}”…"})
                web_hits = await web.search(q, chars_per_page=1000 if big else 1500)
                if web_hits:
                    msgs.insert(1, {"role": "system", "content": web.context_message(web_hits)})
                elif not await web.online():
                    offline = True
                    msgs.insert(1, {"role": "system", "content": web.OFFLINE_NOTE})
            web_links = [{"title": h["title"], "url": h["url"]} for h in web_hits]
            yield sse({"type": "meta", "conv_id": cid, "route": key, "model": model, "reason": why,
                       "web": web_links, "searched": bool(body.get("web")), "offline": offline,
                       "sources": [{"doc": s["doc"], "score": round(s["score"], 3),
                                    "text": s["text"][:300]} for s in sources]})
            opts = await prepare(key, model)
            content, thinking, stats, t0 = "", "", {}, time.time()
            async for ch in ollama.chat_stream(model, msgs, think=think, options=opts):
                m = ch.get("message", {})
                if m.get("thinking"):
                    thinking += m["thinking"]
                    yield sse({"type": "thinking", "text": m["thinking"]})
                if m.get("content"):
                    content += m["content"]
                    yield sse({"type": "content", "text": m["content"]})
                if ch.get("done"):
                    ev = ch.get("eval_count", 0)
                    dur = ch.get("eval_duration", 0) / 1e9
                    stats = {"tokens": ev, "tok_per_s": round(ev / dur, 1) if dur else None,
                             "seconds": round(time.time() - t0, 1)}
            store.add_message(cid, "assistant", content,
                              {"route": key, "model": model, "reason": why, "thinking": thinking,
                               "stats": stats, "sources": [s["doc"] for s in sources],
                               "web": web_links})
            yield sse({"type": "done", "stats": stats})
            if not config["models"].get(key, {}).get("exclusive"):
                saved, where = await remember(question)
                if saved:
                    yield sse({"type": "memory", "saved": saved, "where": where})
            # Skip the title model after a large one, so it isn't evicted from memory.
            if first and not config["models"].get(key, {}).get("exclusive"):
                await make_title(cid, question)
                yield sse({"type": "title", "conv_id": cid})
        except Exception as e:
            yield sse({"type": "error", "error": str(e)})

    return StreamingResponse(gen(), media_type="text/event-stream",
                             headers={"Cache-Control": "no-cache"})


@app.get("/api/docs")
async def docs():
    return store.documents()


@app.post("/api/docs")
async def upload(file: UploadFile):
    data = await file.read()
    try:
        return await rag.ingest(ollama, store, config, file.filename, data)
    except ValueError as e:
        raise HTTPException(400, str(e))
    except Exception as e:
        raise HTTPException(502, f"Embedding failed: {e}")


@app.delete("/api/docs/{did}")
async def delete_doc(did: str):
    store.delete_document(did)
    return {"ok": True}


# ---------------------------------------------------------------- memory, settings, voice
@app.get("/api/memory")
async def memory_list():
    return {"memories": store.memories(), "memory_on": store.setting("memory_on", True),
            "auto_memory": store.setting("auto_memory", False)}


@app.post("/api/memory")
async def memory_add(req: Request):
    text = ((await req.json()).get("text") or "").strip()
    if not text:
        raise HTTPException(400, "empty")
    return store.add_memory(text, "you")


@app.patch("/api/memory/{mid}")
async def memory_edit(mid: str, req: Request):
    store.edit_memory(mid, (await req.json()).get("text", ""))
    return {"ok": True}


@app.delete("/api/memory/{mid}")
async def memory_delete(mid: str):
    store.delete_memory(mid)
    return {"ok": True}


@app.put("/api/memory/settings")
async def memory_settings(req: Request):
    body = await req.json()
    for k in ("memory_on", "auto_memory"):
        if k in body:
            store.set_setting(k, bool(body[k]))
    return {"ok": True}


# ---------------------------------------------------------------- rules + folders
SETTING_KEYS = {"rules": str, "brain_folder": str, "memory_folder": str}


@app.get("/api/settings")
async def get_settings():
    out = {k: store.setting(k, "") for k in SETTING_KEYS}
    _, mem_err = brain.memory_text(out["memory_folder"])
    mem_files = 0
    if out["memory_folder"] and not mem_err:
        from pathlib import Path
        mem_files = sum(1 for p in Path(out["memory_folder"]).expanduser().rglob("*") if p.suffix.lower() in (".md", ".txt"))
    return {**out, "brain": {**brain.state, "indexed": len(store.documents("brain"))},
            "memory": {"files": mem_files, "error": mem_err}}


@app.put("/api/settings")
async def put_settings(req: Request):
    body = await req.json()
    for k, kind in SETTING_KEYS.items():
        if k in body:
            v = kind(body[k] or "").strip()
            if k.endswith("_folder"):
                v = v.strip("'\"")             # pasted paths often come quoted
            store.set_setting(k, v)
    if "brain_folder" in body:
        asyncio.create_task(brain.index(ollama, store, config, store.setting("brain_folder", "")))
    return await get_settings()


@app.post("/api/brain/reindex")
async def brain_reindex():
    asyncio.create_task(brain.index(ollama, store, config, store.setting("brain_folder", "")))
    return {"ok": True}


async def brain_loop():
    """Keeps the Second Brain index current: at start, then every 10 minutes."""
    await asyncio.sleep(20)
    while True:
        if store.setting("brain_folder", ""):
            await brain.index(ollama, store, config, store.setting("brain_folder", ""))
        await asyncio.sleep(600)


@app.on_event("startup")
async def _start_brain():
    asyncio.create_task(brain_loop())


# ---------------------------------------------------------------- Work sessions
@app.get("/api/work")
async def work_list():
    return store.work_sessions()


@app.get("/api/work/{wid}")
async def work_get(wid: str):
    w = store.work_session(wid)
    if not w:
        raise HTTPException(404)
    return w


@app.put("/api/work/{wid}")
async def work_put(wid: str, req: Request):
    b = await req.json()
    first = not store.work_session(wid)
    task = next((e.get("text", "") for e in b.get("log", []) if e.get("type") == "user"), "") or "Work"
    store.save_work(wid, task[:50], b.get("folder", ""), b.get("log", []), b.get("agent", []))
    if first:
        asyncio.create_task(title_work(wid, task))
    return {"ok": True}


async def title_work(wid, task):
    try:
        t = await asyncio.wait_for(ollama.chat(
            config["models"]["fast"]["name"],
            [{"role": "user", "content": "Write a 3-6 word title for this task. Reply with the "
              f"title only, no quotes.\n\n{task[:500]}"}],
            options={"temperature": 0.2, "num_predict": 20}), 20)
        t = t.strip().strip('"').splitlines()[0][:60]
        if t:
            store.rename_work(wid, t)
    except Exception:
        pass


@app.delete("/api/work/{wid}")
async def work_delete(wid: str):
    store.delete_work(wid)
    return {"ok": True}


# ---------------------------------------------------------------- remote control
# A phone drives the Work session of a Construct desktop app (see remote.py).
@app.post("/api/remote/poll")
async def remote_poll(req: Request):
    body = await req.json()
    if not body.get("device"):
        raise HTTPException(400, "device missing")
    return await remote.poll(body)


@app.post("/api/remote/events")
async def remote_events(req: Request):
    body = await req.json()
    if not body.get("device"):
        raise HTTPException(400, "device missing")
    return remote.push(body)


@app.get("/api/remote/devices")
async def remote_devices():
    return sorted((d.public() for d in remote.devices.values() if d.public()["online"]),
                  key=lambda d: d["name"].lower())


@app.post("/api/remote/command/{did}")
async def remote_command(did: str, req: Request):
    r = remote.command(did, await req.json())
    if r.get("error"):
        raise HTTPException(409, r["error"])
    return r


@app.get("/api/remote/stream/{did}")
async def remote_stream(did: str, req: Request, after: int = 0):
    return StreamingResponse(remote.stream(did, after, req.is_disconnected), media_type="text/event-stream",
                             headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"})


@app.post("/api/stt")
async def speech_to_text(file: UploadFile, language: str = ""):
    """Voice to text for the mic button: the recording in, its words out."""
    if not stt.available():
        raise HTTPException(503, "The speech model isn't installed (data/whisper/small).")
    data = await file.read()
    if len(data) > 25 * 1024 * 1024:
        raise HTTPException(413, "That recording is too long.")
    try:
        return await stt.transcribe(data, language[:5] or None)
    except Exception as e:
        raise HTTPException(400, f"Couldn't read that recording: {str(e)[:120]}")


@app.get("/api/voices")
async def voices():
    return {"available": voice.available(), "default": voice.DEFAULT, "voices": voice.VOICES}


@app.post("/api/tts")
async def tts(req: Request):
    body = await req.json()
    if not voice.available():
        raise HTTPException(503, "The voice model isn't installed (data/voice).")
    try:
        wav = await voice.synth(body.get("text", ""), body.get("voice", voice.DEFAULT),
                                float(body.get("speed", 1.0)))
    except ValueError as e:
        raise HTTPException(400, str(e))
    return Response(wav, media_type="audio/wav")


# ---------------------------------------------------------------- OpenAI-compatible API
@app.get("/v1/models")
async def v1_models():
    ids = ["construct-auto", "construct-rag"] + [f"construct-{k}" for k in config["models"]]
    ids += sorted(await installed())
    return {"object": "list", "data": [{"id": i, "object": "model", "owned_by": "construct"}
                                       for i in dict.fromkeys(ids)]}


@app.post("/v1/chat/completions")
async def v1_chat(req: Request):
    body = await req.json()
    raw_msgs = body.get("messages", [])

    def text_of(c):
        if isinstance(c, list):
            return "".join(p.get("text", "") for p in c if p.get("type") == "text")
        return c or ""

    def images_of(c):
        if not isinstance(c, list):
            return []
        urls = [(p.get("image_url") or {}).get("url", "") for p in c if p.get("type") == "image_url"]
        return [u.split(",", 1)[1] for u in urls if u.startswith("data:")]

    msgs = []
    for m in raw_msgs:
        msg = {"role": m["role"], "content": text_of(m.get("content"))}
        if imgs := images_of(m.get("content")):
            msg["images"] = imgs
        msgs.append(msg)
    last_user = next((m["content"] for m in reversed(msgs) if m["role"] == "user"), "")
    requested = body.get("model", "construct-auto")
    key, model, think, why = await resolve(requested, last_user, any(m.get("images") for m in msgs))
    if requested.removeprefix("construct-") == "rag":
        hits = await rag.retrieve(ollama, store, config, last_user)
        if hits:
            msgs.insert(0, {"role": "system", "content": rag.context_message(hits)})
    if not any(m["role"] == "system" for m in msgs):
        msgs.insert(0, {"role": "system", "content": system_prompt(memory=False)})
    elif rules := rules_message():
        msgs.insert(0, {"role": "system", "content": rules})

    opts = await prepare(key, model)
    opts |= {k2: body[k1] for k1, k2 in (("temperature", "temperature"), ("top_p", "top_p"),
                                        ("max_tokens", "num_predict"), ("seed", "seed"))
            if body.get(k1) is not None}
    rid, created = f"chatcmpl-{uuid.uuid4().hex[:20]}", int(time.time())
    headers = {"X-Construct-Route": key, "X-Construct-Model": model}

    if not body.get("stream"):
        content, thinking, usage = "", "", {}
        async for ch in ollama.chat_stream(model, msgs, think=think, options=opts):
            m = ch.get("message", {})
            content += m.get("content", "")
            thinking += m.get("thinking", "") or ""
            if ch.get("done"):
                usage = {"prompt_tokens": ch.get("prompt_eval_count", 0),
                         "completion_tokens": ch.get("eval_count", 0)}
                usage["total_tokens"] = sum(usage.values())
        msg = {"role": "assistant", "content": content}
        if thinking:
            msg["reasoning_content"] = thinking
        return JSONResponse({"id": rid, "object": "chat.completion", "created": created,
                             "model": model, "choices": [{"index": 0, "message": msg,
                                                          "finish_reason": "stop"}],
                             "usage": usage}, headers=headers)

    async def gen():
        def chunk(delta, finish=None):
            return "data: " + json.dumps({"id": rid, "object": "chat.completion.chunk",
                                          "created": created, "model": model,
                                          "choices": [{"index": 0, "delta": delta,
                                                       "finish_reason": finish}]}) + "\n\n"
        yield chunk({"role": "assistant"})
        async for ch in ollama.chat_stream(model, msgs, think=think, options=opts):
            m = ch.get("message", {})
            if m.get("thinking"):
                yield chunk({"reasoning_content": m["thinking"]})
            if m.get("content"):
                yield chunk({"content": m["content"]})
        yield chunk({}, "stop")
        yield "data: [DONE]\n\n"

    return StreamingResponse(gen(), media_type="text/event-stream", headers=headers)


# ---------------------------------------------------------------- agent passthrough
@app.post("/api/llm")
async def llm(req: Request):
    """Ollama-format chat with tool calling, for the desktop agent. Body: {model, messages,
    tools?, options?}. Streams NDJSON: a {"meta": ...} line, then Ollama's own chunks."""
    body = await req.json()
    msgs = body.get("messages", [])
    extra = "\n\n".join(m for m in (rules_message(), memory_message()) if m)
    if extra:
        at = 1 if msgs and msgs[0].get("role") == "system" else 0
        msgs = msgs[:at] + [{"role": "system", "content": extra}] + msgs[at:]
    last_user = next((m.get("content", "") for m in reversed(msgs) if m.get("role") == "user"), "")
    key, model, think, why = await resolve(body.get("model", "auto"), last_user)
    opts = await prepare(key, model)
    opts |= body.get("options") or {}

    async def gen():
        yield json.dumps({"meta": {"route": key, "model": model, "reason": why}}) + "\n"
        payload = {"model": model, "messages": msgs, "stream": True, "think": think, "options": opts}
        if body.get("tools"):
            payload["tools"] = body["tools"]
        try:
            async with ollama.http.stream("POST", f"{ollama.base}/api/chat", json=payload) as r:
                if r.status_code != 200:
                    yield json.dumps({"error": (await r.aread()).decode(errors="replace")}) + "\n"
                    return
                async for line in r.aiter_lines():
                    if line.strip():
                        yield line + "\n"
        except Exception as e:
            yield json.dumps({"error": str(e)}) + "\n"

    return StreamingResponse(gen(), media_type="application/x-ndjson")


# ---------------------------------------------------------------- desktop installers
DIST = ROOT / "desktop" / "dist"


@app.get("/download")
async def downloads():
    files = sorted(DIST.glob("Construct-Setup-*.exe")) + sorted(DIST.glob("Construct-*.dmg"))
    links = "".join(f'<li><a href="/download/{f.name}">{f.name}</a> ({f.stat().st_size / 1e6:.0f} MB)</li>' for f in files)
    from fastapi.responses import HTMLResponse
    return HTMLResponse(f"<!DOCTYPE html><title>Construct downloads</title><body style='font-family:sans-serif;margin:40px'>"
                        f"<h1>Construct desktop</h1><ul>{links or '<li>No builds yet.</li>'}</ul></body>")


@app.get("/download/windows")
async def download_windows():
    """A link that never changes: always the newest Windows installer."""
    exes = sorted(DIST.glob("Construct-Setup-*.exe"), key=lambda f: f.stat().st_mtime)
    if not exes:
        raise HTTPException(404)
    return FileResponse(exes[-1], filename=exes[-1].name)


@app.get("/download/{name}")
async def download(name: str):
    f = DIST / name
    if "/" in name or not f.is_file() or not (name.endswith(".exe") or name.endswith(".dmg")):
        raise HTTPException(404)
    return FileResponse(f, filename=name)
