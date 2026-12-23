"""musicTabify splitter: splits a short clip into drums / bass / other / vocals with HTDemucs, or with
?stems=6 also guitar / piano (htdemucs_6s), which keeps a lead instrument like a harmonica or sax apart from the
guitar so its melody can be transcribed on its own.

Runs on Modal (see modal_app.py) or any container host (see Dockerfile). The website sends a 44.1 kHz WAV clip (max ~60 s) and gets back
the four stems as MP3s (base64 in JSON). Everything else (melody, chords) still runs in the browser.
Set MOCK=1 to skip the model (for local testing of the HTTP side).
"""

import base64
import io
import os
import subprocess
import threading
import time

import numpy as np
import soundfile as sf
from fastapi import FastAPI, File, HTTPException, UploadFile
from fastapi.middleware.cors import CORSMiddleware

MOCK = os.environ.get("MOCK") == "1"
SAMPLE_RATE = 44100
MAX_SECONDS = 65
MAX_UPLOAD_BYTES = 30 * 1024 * 1024
MOCK_SOURCES = {4: ["drums", "bass", "other", "vocals"], 6: ["drums", "bass", "other", "vocals", "guitar", "piano"]}

if not MOCK:
    import torch
    from demucs.apply import apply_model
    from demucs.pretrained import get_model

    torch.set_num_threads(os.cpu_count() or 2)
    MODELS = {4: get_model("htdemucs"), 6: get_model("htdemucs_6s")}
    for m in MODELS.values():
        m.eval()

app = FastAPI(title="musicTabify splitter")
app.add_middleware(
    CORSMiddleware,
    allow_origins=[
        "https://thanejohannsen.github.io",
        "http://localhost:5173",
        "http://localhost:4173",
    ],
    allow_methods=["GET", "POST"],
    allow_headers=["*"],
)

# One split at a time: the free CPU box has little RAM, and queuing beats crashing.
_lock = threading.Lock()


def to_mp3(stereo: np.ndarray) -> bytes:
    """Encode a (2, n) float32 array as a 192 kbps MP3 with ffmpeg."""
    raw = np.ascontiguousarray(stereo.T.astype(np.float32)).tobytes()
    proc = subprocess.run(
        ["ffmpeg", "-loglevel", "error", "-f", "f32le", "-ar", str(SAMPLE_RATE), "-ac", "2", "-i", "pipe:0",
         "-c:a", "libmp3lame", "-b:a", "192k", "-f", "mp3", "pipe:1"],
        input=raw, capture_output=True, check=True,
    )
    return proc.stdout


def sources(n: int) -> list[str]:
    return MOCK_SOURCES[n] if MOCK else list(MODELS[n].sources)


def split(mix: np.ndarray, n: int) -> np.ndarray:
    """mix: (2, n) float32 -> (stems, 2, n) float32 in sources(n) order."""
    names = sources(n)
    if MOCK:
        out = np.zeros((len(names), 2, mix.shape[1]), dtype=np.float32)
        out[names.index("vocals")] = mix  # pretend everything is vocals
        if n == 6:
            out[names.index("other")] = mix  # ...and the lead instrument, to exercise the 6-stem path
        return out
    model = MODELS[n]
    x = torch.from_numpy(mix)
    ref = x.mean(0)
    mean, std = ref.mean(), ref.std() + 1e-8
    with torch.no_grad():
        out = apply_model(model, ((x - mean) / std)[None], shifts=0, split=True, overlap=0.25, progress=False)[0]
    return (out * std + mean).numpy()


@app.get("/")
def health():
    return {"ok": True, "model": "mock" if MOCK else "htdemucs", "stems": [4, 6], "maxSeconds": MAX_SECONDS - 5}


@app.post("/separate")
async def separate(audio: UploadFile = File(...), stems: int = 4):
    if stems not in (4, 6):
        raise HTTPException(400, "stems must be 4 or 6.")
    data = await audio.read()
    if len(data) > MAX_UPLOAD_BYTES:
        raise HTTPException(413, "Clip too large.")
    try:
        wav, sr = sf.read(io.BytesIO(data), dtype="float32", always_2d=True)
    except Exception as e:  # noqa: BLE001
        raise HTTPException(400, f"Couldn't read the audio: {e}") from e
    if sr != SAMPLE_RATE:
        raise HTTPException(400, f"Expected {SAMPLE_RATE} Hz audio, got {sr} Hz.")
    if wav.shape[0] > MAX_SECONDS * SAMPLE_RATE:
        raise HTTPException(413, f"Clip longer than {MAX_SECONDS - 5} seconds.")
    mix = wav.T
    if mix.shape[0] == 1:
        mix = np.repeat(mix, 2, axis=0)
    mix = np.ascontiguousarray(mix[:2])

    t0 = time.time()
    with _lock:
        waited = time.time() - t0
        out = split(mix, stems)
    seconds = time.time() - t0 - waited
    return {
        "sampleRate": SAMPLE_RATE,
        "seconds": round(seconds, 2),
        "queuedSeconds": round(waited, 2),
        "stems": {name: base64.b64encode(to_mp3(out[i])).decode() for i, name in enumerate(sources(stems))},
    }
