"""Voice to text: Whisper (faster-whisper, "small"), run on the Mac's CPU so the GPU stays free
for the chat models. The model lives in data/whisper/small; nothing leaves the Mac."""
import asyncio
import io
import threading

from . import DATA

MODEL_DIR = DATA / "whisper" / "small"
_model, _lock = None, threading.Lock()


def available() -> bool:
    return (MODEL_DIR / "model.bin").exists()


def _get():
    global _model
    if _model is None:
        from faster_whisper import WhisperModel
        _model = WhisperModel(str(MODEL_DIR), device="cpu", compute_type="int8", cpu_threads=4)
    return _model


def _decode(audio: bytes):
    """The recording as 16 kHz mono float samples. (faster-whisper's own decoder calls PyAV
    with an option newer PyAV no longer has, so decoding happens here.)"""
    import av
    import numpy as np
    out = []
    with av.open(io.BytesIO(audio)) as box:
        resampler = av.AudioResampler(format="flt", layout="mono", rate=16000)
        for frame in box.decode(audio=0):
            for f in resampler.resample(frame):
                out.append(f.to_ndarray().reshape(-1))
        for f in resampler.resample(None):
            out.append(f.to_ndarray().reshape(-1))
    return np.concatenate(out).astype("float32") if out else np.zeros(0, "float32")


def _transcribe(audio: bytes, language: str | None) -> dict:
    samples = _decode(audio)
    if not samples.size:
        return {"text": "", "language": None, "seconds": 0}
    with _lock:
        segments, info = _get().transcribe(samples, language=language or None, beam_size=1,
                                           vad_filter=True, condition_on_previous_text=False)
        text = " ".join(s.text.strip() for s in segments).strip()
    return {"text": text, "language": info.language, "seconds": round(info.duration, 1)}


async def transcribe(audio: bytes, language: str | None = None) -> dict:
    """Any format the browser records (webm/opus, mp4/aac, wav...)."""
    if not audio:
        raise ValueError("no audio")
    return await asyncio.to_thread(_transcribe, audio, language)
