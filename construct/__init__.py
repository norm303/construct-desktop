import json
import os
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DATA = Path(os.environ.get("CONSTRUCT_DATA", ROOT / "data"))
DATA.mkdir(parents=True, exist_ok=True)


def load_config() -> dict:
    cfg = json.loads((ROOT / "config.json").read_text())
    cfg["ollama_url"] = os.environ.get("CONSTRUCT_OLLAMA_URL", cfg["ollama_url"])
    return cfg
