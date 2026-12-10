#!/usr/bin/env python3

import json
import os
import subprocess
import sys

SAMPLE_RATE = 24000
EMBEDDING_DIMS = 1024
MODEL_ID = os.environ.get("MUQ_MODEL", "OpenMuQ/MuQ-large-msd-iter")

DEVICE_PREF = os.environ.get("MUQ_DEVICE", "auto").strip().lower()
WINDOW_BATCH = max(1, int(os.environ.get("MUQ_WINDOW_BATCH", "1")))

CPU_MAX_PATH = os.environ.get("MUQ_CPU_MAX_PATH", "/sys/fs/cgroup/cpu.max")

WINDOW_SECONDS = float(os.environ.get("MUQ_WINDOW_SECONDS", "30"))
HOP_SECONDS = float(os.environ.get("MUQ_HOP_SECONDS", str(WINDOW_SECONDS)))
MIN_TAIL_SECONDS = float(os.environ.get("MUQ_MIN_TAIL_SECONDS", "10"))

WINDOW_SAMPLES = max(1, int(WINDOW_SECONDS * SAMPLE_RATE))
HOP_SAMPLES = max(1, int(HOP_SECONDS * SAMPLE_RATE))
MIN_TAIL_SAMPLES = max(1, int(MIN_TAIL_SECONDS * SAMPLE_RATE))


def log(message: str) -> None:
    print(f"[embed-track] {message}", file=sys.stderr, flush=True)


def torch_thread_count() -> int:
    host_threads = max(1, os.cpu_count() or 1)

    try:
        with open(CPU_MAX_PATH, encoding="utf-8") as handle:
            quota_text, period_text = handle.read().split()[:2]

        if quota_text == "max":
            return host_threads

        quota, period = int(quota_text), int(period_text)

        if quota <= 0 or period <= 0:
            return host_threads

        return max(1, min(host_threads, quota // period))
    except (OSError, ValueError):
        return host_threads


def decode_audio(path: str):
    import numpy as np

    result = subprocess.run(
        [
            "ffmpeg", "-nostdin", "-loglevel", "error",
            "-i", path,
            "-f", "f32le", "-acodec", "pcm_f32le",
            "-ac", "1", "-ar", str(SAMPLE_RATE),
            "-",
        ],
        capture_output=True,
        check=True,
    )
    audio = np.frombuffer(result.stdout, dtype=np.float32).copy()

    if audio.size == 0:
        raise ValueError("decoded audio is empty")

    return audio


def cut_windows(np, audio) -> list:
    total = int(audio.shape[0])
    windows = []

    for start in range(0, total, HOP_SAMPLES):
        window = audio[start:start + WINDOW_SAMPLES]

        if window.shape[0] < MIN_TAIL_SAMPLES and windows:
            break

        windows.append(window)

    return windows


def embed_windows(muq, torch, np, audio, device) -> list:
    windows = cut_windows(np, audio)

    if not windows:
        raise ValueError("no embeddable windows")

    pooled_sum = None

    for start in range(0, len(windows), WINDOW_BATCH):
        chunk = windows[start:start + WINDOW_BATCH]
        lengths = [int(window.shape[0]) for window in chunk]
        width = max(lengths)

        padded = np.zeros((len(chunk), width), dtype=np.float32)

        for index, window in enumerate(chunk):
            padded[index, :lengths[index]] = window

        wavs = torch.from_numpy(padded).to(device)

        with torch.inference_mode():
            output = muq(wavs, output_hidden_states=True)

        hidden = output.last_hidden_state.to(torch.float32)
        frames = int(hidden.shape[1])

        for index, length in enumerate(lengths):
            used = max(1, min(frames, round(frames * length / width)))
            pooled = hidden[index, :used, :].mean(dim=0)
            pooled_sum = pooled.clone() if pooled_sum is None else pooled_sum + pooled

        del output, hidden, wavs

    mean_pooled = pooled_sum / len(windows)
    normalized = torch.nn.functional.normalize(mean_pooled, p=2, dim=0)
    vector = normalized.to(torch.float32).cpu().tolist()

    if len(vector) != EMBEDDING_DIMS or not all(np.isfinite(vector)):
        raise ValueError(f"expected {EMBEDDING_DIMS} finite dims, got {len(vector)}")

    return vector


def main() -> int:
    try:
        manifest = json.load(sys.stdin)
    except json.JSONDecodeError as error:
        print(json.dumps({"error": f"bad manifest: {error}"}))
        return 1

    if not isinstance(manifest, list) or not manifest:
        print(json.dumps({"results": [], "errors": []}))
        return 0

    import numpy as np
    import torch
    from muq import MuQ

    threads = torch_thread_count()
    torch.set_num_threads(threads)

    if DEVICE_PREF == "cuda" or (DEVICE_PREF == "auto" and torch.cuda.is_available()):
        device = torch.device("cuda")
    else:
        device = torch.device("cpu")

    log(
        f"loading {MODEL_ID} on {device} "
        f"(window batch {WINDOW_BATCH}, {threads} thread(s), {len(manifest)} item(s))"
    )
    muq = MuQ.from_pretrained(MODEL_ID)
    muq = muq.to(device).eval()

    results = []
    errors = []

    for item in manifest:
        track_id = item.get("id")
        path = item.get("path")

        if not track_id or not path:
            errors.append({"error": "manifest item missing id/path", "id": track_id})
            continue

        try:
            audio = decode_audio(path)
            vector = embed_windows(muq, torch, np, audio, device)
            results.append({"embedding": vector, "id": track_id})
            log(f"{track_id}: embedded ({len(vector)}-d)")
        except Exception as error:  # noqa: BLE001 — one bad item must not kill the batch
            errors.append({"error": str(error), "id": track_id})
            log(f"{track_id}: {error}")

    print(json.dumps({"errors": errors, "results": results}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
