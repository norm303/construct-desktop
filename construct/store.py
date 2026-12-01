"""SQLite storage for conversations and document chunks (with embeddings)."""
import json
import sqlite3
import time
import uuid

import numpy as np

from . import DATA

SCHEMA = """
CREATE TABLE IF NOT EXISTS conversations (
  id TEXT PRIMARY KEY, title TEXT, created REAL, updated REAL);
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT, conv_id TEXT, role TEXT, content TEXT,
  meta TEXT, created REAL);
CREATE INDEX IF NOT EXISTS messages_conv ON messages(conv_id);
CREATE TABLE IF NOT EXISTS documents (
  id TEXT PRIMARY KEY, name TEXT, chars INTEGER, chunks INTEGER, created REAL);
CREATE TABLE IF NOT EXISTS chunks (
  id INTEGER PRIMARY KEY AUTOINCREMENT, doc_id TEXT, idx INTEGER, text TEXT, vec BLOB);
CREATE INDEX IF NOT EXISTS chunks_doc ON chunks(doc_id);
CREATE TABLE IF NOT EXISTS memories (
  id TEXT PRIMARY KEY, text TEXT, source TEXT, created REAL);
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);
"""


class Store:
    def __init__(self, path=DATA / "construct.db"):
        self.db = sqlite3.connect(path, check_same_thread=False)
        self.db.row_factory = sqlite3.Row
        self.db.executescript(SCHEMA)
        self._vec_cache = None

    # ---- conversations ----
    def new_conversation(self, title="New chat") -> str:
        cid, now = uuid.uuid4().hex[:12], time.time()
        self.db.execute("INSERT INTO conversations VALUES (?,?,?,?)", (cid, title, now, now))
        self.db.commit()
        return cid

    def conversations(self):
        return [dict(r) for r in self.db.execute(
            "SELECT * FROM conversations ORDER BY updated DESC LIMIT 200")]

    def conversation(self, cid):
        row = self.db.execute("SELECT * FROM conversations WHERE id=?", (cid,)).fetchone()
        if not row:
            return None
        msgs = [dict(r, meta=json.loads(r["meta"] or "{}")) for r in self.db.execute(
            "SELECT role, content, meta FROM messages WHERE conv_id=? ORDER BY id", (cid,))]
        return {**dict(row), "messages": msgs}

    def add_message(self, cid, role, content, meta=None):
        now = time.time()
        self.db.execute("INSERT INTO messages (conv_id, role, content, meta, created) VALUES (?,?,?,?,?)",
                        (cid, role, content, json.dumps(meta or {}), now))
        self.db.execute("UPDATE conversations SET updated=? WHERE id=?", (now, cid))
        self.db.commit()

    def rename(self, cid, title):
        self.db.execute("UPDATE conversations SET title=? WHERE id=?", (title, cid))
        self.db.commit()

    def delete_conversation(self, cid):
        self.db.execute("DELETE FROM messages WHERE conv_id=?", (cid,))
        self.db.execute("DELETE FROM conversations WHERE id=?", (cid,))
        self.db.commit()

    # ---- documents ----
    def add_document(self, name, text, chunks: list[str], vecs: list[list[float]]) -> str:
        did = uuid.uuid4().hex[:12]
        self.db.execute("INSERT INTO documents VALUES (?,?,?,?,?)",
                        (did, name, len(text), len(chunks), time.time()))
        self.db.executemany("INSERT INTO chunks (doc_id, idx, text, vec) VALUES (?,?,?,?)",
                            [(did, i, c, np.asarray(v, np.float32).tobytes())
                             for i, (c, v) in enumerate(zip(chunks, vecs))])
        self.db.commit()
        self._vec_cache = None
        return did

    def documents(self):
        return [dict(r) for r in self.db.execute("SELECT * FROM documents ORDER BY created DESC")]

    def delete_document(self, did):
        self.db.execute("DELETE FROM chunks WHERE doc_id=?", (did,))
        self.db.execute("DELETE FROM documents WHERE id=?", (did,))
        self.db.commit()
        self._vec_cache = None

    def search(self, qvec: list[float], k: int, doc_ids: list[str] | None = None):
        if self._vec_cache is None:
            rows = self.db.execute(
                "SELECT c.id, c.doc_id, c.text, c.vec, d.name FROM chunks c "
                "JOIN documents d ON d.id = c.doc_id").fetchall()
            if not rows:
                return []
            mat = np.stack([np.frombuffer(r["vec"], np.float32) for r in rows])
            mat /= np.linalg.norm(mat, axis=1, keepdims=True) + 1e-9
            self._vec_cache = (rows, mat)
        rows, mat = self._vec_cache
        q = np.asarray(qvec, np.float32)
        q /= np.linalg.norm(q) + 1e-9
        scores = mat @ q
        if doc_ids:
            mask = np.array([r["doc_id"] in doc_ids for r in rows])
            scores = np.where(mask, scores, -1)
        top = np.argsort(-scores)[:k]
        return [{"doc": rows[i]["name"], "doc_id": rows[i]["doc_id"], "text": rows[i]["text"],
                 "score": float(scores[i])} for i in top if scores[i] > -1]

    # ---- memory: facts about the user, added to every chat ----
    def memories(self):
        return [dict(r) for r in self.db.execute("SELECT * FROM memories ORDER BY created")]

    def add_memory(self, text, source="you") -> dict:
        m = {"id": uuid.uuid4().hex[:12], "text": text.strip()[:500], "source": source, "created": time.time()}
        self.db.execute("INSERT INTO memories VALUES (:id,:text,:source,:created)", m)
        self.db.commit()
        return m

    def edit_memory(self, mid, text):
        self.db.execute("UPDATE memories SET text=? WHERE id=?", (text.strip()[:500], mid))
        self.db.commit()

    def delete_memory(self, mid):
        self.db.execute("DELETE FROM memories WHERE id=?", (mid,))
        self.db.commit()

    # ---- small server-side settings ----
    def setting(self, key, default=None):
        row = self.db.execute("SELECT value FROM settings WHERE key=?", (key,)).fetchone()
        return json.loads(row["value"]) if row else default

    def set_setting(self, key, value):
        self.db.execute("INSERT OR REPLACE INTO settings VALUES (?,?)", (key, json.dumps(value)))
        self.db.commit()
