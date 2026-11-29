"""Thin async client for the Ollama HTTP API."""
import json
from typing import AsyncIterator

import httpx


class Ollama:
    def __init__(self, base_url: str):
        self.base = base_url.rstrip("/")
        self.http = httpx.AsyncClient(timeout=httpx.Timeout(600, connect=5))

    async def chat_stream(self, model: str, messages: list[dict], think: bool | str = False,
                          options: dict | None = None) -> AsyncIterator[dict]:
        """Yields Ollama chat chunks: {"message": {"content", "thinking"}, "done", ...}."""
        body = {"model": model, "messages": messages, "stream": True, "think": think}
        if options:
            body["options"] = options
        async with self.http.stream("POST", f"{self.base}/api/chat", json=body) as r:
            if r.status_code != 200:
                text = (await r.aread()).decode(errors="replace")
                raise RuntimeError(f"Ollama error {r.status_code}: {text}")
            async for line in r.aiter_lines():
                if line.strip():
                    yield json.loads(line)

    async def chat(self, model: str, messages: list[dict], think: bool = False,
                   options: dict | None = None, fmt: str | dict | None = None) -> str:
        body = {"model": model, "messages": messages, "stream": False, "think": think}
        if options:
            body["options"] = options
        if fmt:
            body["format"] = fmt
        r = await self.http.post(f"{self.base}/api/chat", json=body)
        r.raise_for_status()
        return r.json()["message"]["content"]

    async def embed(self, model: str, texts: list[str]) -> list[list[float]]:
        r = await self.http.post(f"{self.base}/api/embed", json={"model": model, "input": texts})
        r.raise_for_status()
        return r.json()["embeddings"]

    async def unload_others(self, keep: str):
        """Frees memory for a large model by unloading every other loaded model."""
        for m in await self.running():
            if m["name"] not in (keep, f"{keep}:latest"):
                await self.http.post(f"{self.base}/api/generate",
                                     json={"model": m["name"], "keep_alive": 0})

    async def tags(self) -> list[dict]:
        r = await self.http.get(f"{self.base}/api/tags")
        r.raise_for_status()
        return r.json().get("models", [])

    async def running(self) -> list[dict]:
        r = await self.http.get(f"{self.base}/api/ps")
        r.raise_for_status()
        return r.json().get("models", [])
