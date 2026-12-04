"""Turns uploaded files into searchable chunks and builds context for questions."""
import io
from pathlib import Path

INDEX_EXT = {".pdf", ".docx"}   # plus TEXT_EXT: what the Second Brain indexer reads
TEXT_EXT = {".txt", ".md", ".markdown", ".csv", ".json", ".py", ".js", ".ts", ".html", ".css",
            ".yaml", ".yml", ".toml", ".sql", ".sh", ".rs", ".go", ".java", ".c", ".cpp", ".h",
            ".swift", ".rb", ".php", ".xml", ".log", ".ini", ".tsx", ".jsx"}


def extract_text(filename: str, data: bytes) -> str:
    ext = Path(filename).suffix.lower()
    if ext == ".pdf":
        from pypdf import PdfReader
        reader = PdfReader(io.BytesIO(data))
        return "\n\n".join(p.extract_text() or "" for p in reader.pages)
    if ext == ".docx":
        import zipfile, re
        xml = zipfile.ZipFile(io.BytesIO(data)).read("word/document.xml").decode()
        xml = re.sub(r"</w:p>", "\n", xml)
        return re.sub(r"<[^>]+>", "", xml)
    if ext in TEXT_EXT or not ext:
        return data.decode("utf-8", errors="replace")
    raise ValueError(f"Unsupported file type: {ext}")


def chunk(text: str, size: int, overlap: int) -> list[str]:
    text = text.replace("\r\n", "\n").strip()
    if not text:
        return []
    paras = [p.strip() for p in text.split("\n\n") if p.strip()]
    chunks, cur = [], ""
    for p in paras:
        while len(p) > size:  # split very long paragraphs
            chunks.append((cur + "\n\n" + p[:size]).strip() if cur else p[:size])
            cur, p = "", p[size - overlap:]
        if len(cur) + len(p) + 2 > size and cur:
            chunks.append(cur)
            cur = cur[-overlap:] + "\n\n" + p if overlap else p
        else:
            cur = f"{cur}\n\n{p}" if cur else p
    if cur:
        chunks.append(cur)
    return chunks


async def ingest(ollama, store, config, filename: str, data: bytes, **where) -> dict:
    text = extract_text(filename, data)
    rc = config["rag"]
    parts = chunk(text, rc["chunk_chars"], rc["chunk_overlap"])
    if not parts:
        raise ValueError("No text found in file")
    vecs = []
    for i in range(0, len(parts), 32):
        vecs += await ollama.embed(config["embed_model"],
                                   [f"search_document: {p}" for p in parts[i:i + 32]])
    did = store.add_document(filename, text, parts, vecs, **where)
    return {"id": did, "name": filename, "chunks": len(parts), "chars": len(text)}


async def retrieve(ollama, store, config, question: str, doc_ids=None, sources=("upload",)) -> list[dict]:
    rc = config["rag"]
    if not any(store.documents(s) for s in sources):
        return []
    [qv] = await ollama.embed(config["embed_model"], [f"search_query: {question}"])
    hits = store.search(qv, rc["top_k"], doc_ids, sources)
    return [h for h in hits if h["score"] >= rc["min_score"]]


def context_message(hits: list[dict]) -> str:
    blocks = "\n\n".join(f"[{i+1}] (from {h.get('path') or h['doc']})\n{h['text']}" for i, h in enumerate(hits))
    return ("Use the following excerpts from the user's documents and Second Brain (their "
            "company and project files) when they are relevant. "
            "Cite them as [1], [2] etc. If they don't contain the answer, say so and answer "
            "from general knowledge.\n\n" + blocks)
