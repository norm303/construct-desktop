"""Read aloud: Kokoro, a small natural-sounding voice model, run on the Mac's CPU.
Model files live in data/voice (kokoro.onnx and voices.bin)."""
import asyncio
import io
import re
import threading

import soundfile as sf

from . import DATA

VOICE_DIR = DATA / "voice"
VOICES = {   # the voices offered in the menu; Kokoro has more
    "af_heart": "Heart (US, female)", "af_bella": "Bella (US, female)",
    "af_nicole": "Nicole (US, female, soft)", "am_michael": "Michael (US, male)",
    "am_fenrir": "Fenrir (US, male)", "am_puck": "Puck (US, male)",
    "bf_emma": "Emma (UK, female)", "bm_george": "George (UK, male)", "bm_fable": "Fable (UK, male)",
}
DEFAULT = "af_heart"
_model, _lock = None, threading.Lock()


def available() -> bool:
    return (VOICE_DIR / "kokoro.onnx").exists() and (VOICE_DIR / "voices.bin").exists()


def _get():
    global _model
    if _model is None:
        from kokoro_onnx import Kokoro
        _model = Kokoro(str(VOICE_DIR / "kokoro.onnx"), str(VOICE_DIR / "voices.bin"))
    return _model


def speakable(text: str) -> str:
    """Markdown to plain speech: drops code, links' URLs, tables' pipes and symbols."""
    t = re.sub(r"```.*?(```|$)", " ", text, flags=re.S)           # code blocks
    t = re.sub(r"`([^`]*)`", r"\1", t)
    t = re.sub(r"!?\[([^\]]*)\]\([^)]*\)", r"\1", t)             # links and images
    t = re.sub(r"\[\d+\]", "", t)                                 # citations [1]
    t = re.sub(r"https?://\S+", "", t)
    t = re.sub(r"^\s*[-*+]\s+", "", t, flags=re.M)                # bullets
    t = re.sub(r"^\s*#+\s*", "", t, flags=re.M)                   # headings
    t = re.sub(r"^\s*\|?[-:| ]+\|?\s*$", "", t, flags=re.M)       # table rules
    t = t.replace("|", ", ")
    t = re.sub(r"[*_~>#]+", "", t)
    return re.sub(r"\s+", " ", t).strip()


def _synth(text: str, voice: str, speed: float) -> bytes:
    with _lock:
        samples, rate = _get().create(text, voice=voice, speed=speed, lang="en-b" if voice[0] == "b" else "en-us")
    buf = io.BytesIO()
    sf.write(buf, samples, rate, format="WAV")
    return buf.getvalue()


async def synth(text: str, voice: str = DEFAULT, speed: float = 1.0) -> bytes:
    text = speakable(text)[:2000]
    if not text:
        raise ValueError("nothing to read")
    if voice not in VOICES:
        voice = DEFAULT
    return await asyncio.to_thread(_synth, text, voice, max(0.6, min(1.6, speed)))
