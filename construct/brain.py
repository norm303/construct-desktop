"""The user's own folders, set in Preferences:
  Second Brain: company and project files. Indexed for search (like Documents) and kept up to
                date: changed files are re-indexed, deleted ones dropped.
  Memory:       memory notes (.md/.txt). Read into every chat; written only when the user asks
                ("remember that ..."), into "Construct memories.md" there."""
import asyncio
import datetime
import os
import re
import time
from pathlib import Path

from . import rag

SKIP_DIRS = {".git", "node_modules", ".obsidian", ".trash", "__pycache__", ".venv", ".Trash"}
MAX_FILE = 25 * 1024 * 1024
MEMORY_FILE = "Construct memories.md"
MEMORY_CHARS = 12000          # cap on memory text added to each chat

state = {"running": False, "files": 0, "indexed": 0, "done": 0, "todo": 0, "error": None,
         "last": None, "current": None}


def _blocked(e: Exception) -> str:
    return ("macOS blocked Construct from reading this folder. Give Construct's Python Full Disk "
            "Access (System Settings → Privacy & Security → Full Disk Access) or move the folder "
            "out of Documents, Desktop or iCloud." if isinstance(e, PermissionError) else str(e))


def _walk(root: Path) -> list[tuple[Path, float]]:
    out = []
    for dirpath, dirs, files in os.walk(root):
        dirs[:] = [d for d in dirs if d not in SKIP_DIRS and not d.startswith(".")]
        for f in files:
            p = Path(dirpath) / f
            if f.startswith(".") or p.suffix.lower() not in rag.TEXT_EXT | rag.INDEX_EXT:
                continue
            try:
                st = p.stat()
            except OSError:
                continue
            if 0 < st.st_size <= MAX_FILE:
                out.append((p, st.st_mtime))
    return out


async def index(ollama, store, config, folder: str):
    """Brings the index in line with the folder. Safe to call often: unchanged files are skipped."""
    if state["running"]:
        return
    state.update(running=True, error=None)
    try:
        root = Path(folder).expanduser()
        if not folder:
            files = []
        elif not root.is_dir():
            raise FileNotFoundError(f"Folder not found: {root}")
        else:
            os.listdir(root)                       # raises PermissionError when macOS blocks it
            files = await asyncio.to_thread(_walk, root)
        have = store.brain_files()
        seen = {str(p) for p, _ in files}
        for path, (did, _) in have.items():        # deleted, or outside a newly chosen folder
            if path not in seen:
                store.delete_document(did)
        todo = [(p, m) for p, m in files if str(p) not in have or have[str(p)][1] != m]
        state.update(files=len(files), todo=len(todo), done=0)
        for p, m in todo:
            state["current"] = p.name
            old = have.get(str(p))
            try:
                data = await asyncio.to_thread(p.read_bytes)
                if old:
                    store.delete_document(old[0])
                await rag.ingest(ollama, store, config, str(p.relative_to(root)), data,
                                 source="brain", path=str(p), mtime=m)
            except ValueError:
                pass                               # no text in it (scanned PDF, empty file)
            except PermissionError as e:
                state["error"] = _blocked(e)
            except Exception as e:                 # one bad file shouldn't stop the rest
                state["error"] = f"{p.name}: {e}"
            state["done"] += 1
        state["indexed"] = len(store.documents("brain"))
    except Exception as e:
        state["error"] = _blocked(e)
    finally:
        state.update(running=False, current=None, last=time.time())


# ---------------------------------------------------------------- memory folder
_mem_cache = {"key": None, "text": ""}


def memory_text(folder: str) -> tuple[str, str | None]:
    """All memory notes in the folder (newest last), capped; and an error, if any."""
    if not folder:
        return "", None
    root = Path(folder).expanduser()
    try:
        files = sorted((p for p in root.rglob("*") if p.suffix.lower() in (".md", ".txt")
                        and not any(part.startswith(".") for part in p.relative_to(root).parts)),
                       key=lambda p: p.stat().st_mtime)
        key = tuple((str(p), p.stat().st_mtime) for p in files)
        if key != _mem_cache["key"]:
            parts = [f"## {p.relative_to(root)}\n{p.read_text(errors='replace').strip()}" for p in files]
            _mem_cache.update(key=key, text="\n\n".join(parts))
        text = _mem_cache["text"]
        return (text[-MEMORY_CHARS:] if len(text) > MEMORY_CHARS else text), None
    except Exception as e:
        return "", _blocked(e)


ASK_TO_REMEMBER = re.compile(r"\b(remember|memori[sz]e|don'?t forget|make a note|note (that|this)|"
                             r"save (this|that)? ?(to|in) (your )?memory|add (this|that)? ?to (your )?memory)\b", re.I)


def write_memory(folder: str, facts: list[str]) -> str:
    root = Path(folder).expanduser()
    f = root / MEMORY_FILE
    new = not f.exists()
    with f.open("a") as fh:
        if new:
            fh.write("# Construct memories\n\nThings you asked Construct to remember.\n\n")
        day = datetime.date.today().isoformat()
        for fact in facts:
            fh.write(f"- {fact} ({day})\n")
    return str(f)
