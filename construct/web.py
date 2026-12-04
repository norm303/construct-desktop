"""Web search for chats: DuckDuckGo results, the pages' main text, and a context message
that asks the model to cite them as [1], [2]..."""
import asyncio
import datetime

import httpx
import trafilatura
from ddgs import DDGS

UA = ("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/131.0 Safari/537.36")


def _search(query: str, n: int) -> list[dict]:
    try:
        hits = DDGS().text(query, max_results=n) or []
    except Exception:
        return []
    return [{"title": h.get("title", ""), "url": h.get("href", ""), "snippet": h.get("body", "")}
            for h in hits if h.get("href", "").startswith("http")]


async def _page_text(http: httpx.AsyncClient, url: str, limit: int) -> str:
    try:
        r = await http.get(url, timeout=6, follow_redirects=True)
        if r.status_code != 200 or "html" not in r.headers.get("content-type", ""):
            return ""
        text = await asyncio.to_thread(trafilatura.extract, r.text, include_comments=False,
                                       include_tables=True, favor_precision=True)
        return (text or "")[:limit]
    except Exception:
        return ""


async def search(query: str, n: int = 5, chars_per_page: int = 1500) -> list[dict]:
    """Top results with each page's readable text (falls back to the search snippet)."""
    hits = await asyncio.to_thread(_search, query, n)
    if not hits and len(query.split()) > 6:
        hits = await asyncio.to_thread(_search, " ".join(query.split()[:6]), n)
    async with httpx.AsyncClient(headers={"User-Agent": UA}) as http:
        texts = await asyncio.gather(*(_page_text(http, h["url"], chars_per_page) for h in hits))
    for h, t in zip(hits, texts):
        h["text"] = t or h["snippet"]
    return [h for h in hits if h["text"]]


def _online() -> bool:
    import socket
    try:
        socket.create_connection(("duckduckgo.com", 443), timeout=3).close()
        return True
    except OSError:
        return False


async def online() -> bool:
    """Whether the Mac can reach the internet (checked when a search comes back empty)."""
    return await asyncio.to_thread(_online)


OFFLINE_NOTE = ("The web search couldn't run: this Mac has no internet connection right now. "
                "Say so in one short sentence, then answer from what you know and note that it "
                "may be out of date.")


def context_message(results: list[dict]) -> str:
    today = datetime.date.today().strftime("%A, %B %-d, %Y")
    parts = [f"[{i}] {r['title']} ({r['url']})\n{r['text']}" for i, r in enumerate(results, 1)]
    return (f"Today is {today}. These web search results were fetched just now for the user's "
            "message. Use them for anything current or factual, and cite them inline like [1] "
            "or [2][3] right after the facts they support. If they don't answer the question, "
            "say so and answer from what you know.\n\n" + "\n\n".join(parts))


QUERY_PROMPT = ("Write one short web search query (at most 10 words) that would find what the "
                "user's LAST message asks for, using the conversation for context. Reply with the "
                "query only.")


async def make_query(ollama, model: str, history: list[dict], question: str) -> str:
    """Turns a follow-up like "and what about the new one?" into a standalone search query."""
    if not history and len(question) <= 60:
        return question
    convo = "\n".join(f"{m['role']}: {m['content'][:400]}" for m in history[-4:]
                      if m["role"] in ("user", "assistant"))
    try:
        q = await asyncio.wait_for(ollama.chat(model, [
            {"role": "system", "content": QUERY_PROMPT},
            {"role": "user", "content": f"{convo}\nuser: {question}".strip()}],
            options={"temperature": 0, "num_predict": 30}), 10)
        q = q.strip().strip('"').splitlines()[0][:150]
        return q or question[:120]
    except Exception:
        return question[:120]
