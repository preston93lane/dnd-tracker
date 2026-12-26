#!/usr/bin/env python3
"""Session Scribe pipeline: free, local, private transcription for tabletop sessions.

It turns a recording into a transcript where every line says who spoke, then
packs it for the Session Scribe app. Everything runs on your own CPU with open
models (no account, no API key, no per-hour cost):

  * NVIDIA Parakeet TDT 0.6B (English, or v3 for 25 European languages) for speech to text
  * pyannote segmentation 3.0 + a speaker-embedding model for "who spoke when"
  * the same embeddings as voiceprints, so known players are named automatically

Commands
  transcribe  recording (or a folder of per-speaker tracks) -> transcript.json + transcript.md
  pack        transcript.json -> database documents the Session Scribe app reads
  models      download the models now (about 0.5 GB, once)

Examples
  python scribe.py transcribe session12.m4a --speakers 5 --voices voices.json --out out/s12
  python scribe.py transcribe craig_export/ --out out/s12          # Discord multi-track
  python scribe.py pack out/s12/transcript.json --campaign c_main --session s12 --number 12 --out out/s12/db
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
import math
import os
import re
import shutil
import subprocess
import sys
import tarfile
import time
import urllib.request
from pathlib import Path

import numpy as np

SR = 16000
FORMAT = "scribe-transcript/1"
REL = "https://github.com/k2-fsa/sherpa-onnx/releases/download"
MODELS = {
    "parakeet-v2": (f"{REL}/asr-models/sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8.tar.bz2",
                    "sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8"),
    "parakeet-v3": (f"{REL}/asr-models/sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8.tar.bz2",
                    "sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8"),
    "segmentation": (f"{REL}/speaker-segmentation-models/sherpa-onnx-pyannote-segmentation-3-0.tar.bz2",
                     "sherpa-onnx-pyannote-segmentation-3-0"),
    "vad": (f"{REL}/asr-models/silero_vad.onnx", "silero_vad.onnx"),
}
EMBEDDERS = {  # name -> (url, file, clustering threshold, voiceprint match threshold)
    "titanet-small": (f"{REL}/speaker-recongition-models/nemo_en_titanet_small.onnx",
                      "nemo_en_titanet_small.onnx", 0.70, 0.52),
    "wespeaker-resnet34": (f"{REL}/speaker-recongition-models/wespeaker_en_voxceleb_resnet34_LM.onnx",
                           "wespeaker_en_voxceleb_resnet34_LM.onnx", 0.70, 0.50),
    "eres2net": (f"{REL}/speaker-recongition-models/3dspeaker_speech_eres2net_base_sv_zh-cn_3dspeaker_16k.onnx",
                 "3dspeaker_speech_eres2net_base_sv_zh-cn_3dspeaker_16k.onnx", 0.60, 0.50),
}
DEFAULT_EMBEDDER = "titanet-small"
AUDIO_EXT = {".wav", ".mp3", ".m4a", ".aac", ".ogg", ".oga", ".opus", ".flac", ".webm", ".mp4", ".mkv", ".wma", ".aiff", ".aif", ".caf", ".amr", ".3gp"}


# ----------------------------------------------------------------------------- utilities
def log(*a):
    print(*a, file=sys.stderr, flush=True)


def hms(t: float) -> str:
    t = int(round(t))
    return f"{t // 3600}:{t % 3600 // 60:02d}:{t % 60:02d}"


def cache_dir() -> Path:
    d = os.environ.get("SCRIBE_MODELS") or (Path.home() / ".cache" / "session-scribe" / "models")
    p = Path(d)
    p.mkdir(parents=True, exist_ok=True)
    return p


def fetch(url: str, dest: Path):
    tmp = dest.with_suffix(dest.suffix + ".part")
    log(f"  downloading {url.rsplit('/', 1)[-1]} ...")
    with urllib.request.urlopen(url) as r, open(tmp, "wb") as f:
        total = int(r.headers.get("Content-Length") or 0)
        got, last = 0, 0.0
        while chunk := r.read(1 << 20):
            f.write(chunk)
            got += len(chunk)
            if total and time.time() - last > 2:
                last = time.time()
                log(f"    {got / total:5.1%} of {total / 1e6:.0f} MB")
    tmp.rename(dest)


def model_path(key: str) -> Path:
    """Return the local path of a model, downloading it on first use."""
    if key in EMBEDDERS:
        url, name = EMBEDDERS[key][:2]
    else:
        url, name = MODELS[key]
    root = cache_dir()
    path = root / name
    if path.exists():
        return path
    if url.endswith(".tar.bz2"):
        arc = root / (name + ".tar.bz2")
        fetch(url, arc)
        with tarfile.open(arc) as t:
            t.extractall(root, filter="data") if sys.version_info >= (3, 12) else t.extractall(root)
        arc.unlink()
    else:
        fetch(url, path)
    return path


# ----------------------------------------------------------------------------- audio
def write_mix(files, out: Path, src: Path):
    """One file to listen along with, for multi-track recordings: every track mixed to mono AAC.
    The app plays it from the DM's computer at each timestamp; the tracks start together, so times match."""
    if not shutil.which("ffmpeg"):
        log("  (no ffmpeg: skipped the combined file for listening along)")
        return None
    out.mkdir(parents=True, exist_ok=True)
    name = f"{src.stem if src.suffix else src.name} - mix.m4a"
    cmd = ["ffmpeg", "-nostdin", "-v", "error", "-y"]
    for f in files:
        cmd += ["-i", str(f)]
    mix = f"amix=inputs={len(files)}:duration=longest:dropout_transition=0"
    for flt in (mix + ":normalize=0", mix):  # normalize=0 keeps quiet players audible; older ffmpeg lacks it
        r = subprocess.run(cmd + ["-filter_complex", flt, "-ac", "1", "-c:a", "aac", "-b:a", "64k", str(out / name)],
                           stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
        if r.returncode == 0:
            log(f"  Wrote {out / name} to listen along with in the app")
            return name
    log("  (could not mix the tracks for listening along: " + r.stderr.decode(errors="replace").strip()[:200] + ")")
    return None


def load_audio(path: Path) -> np.ndarray:
    """Decode any audio/video file to 16 kHz mono float32 using ffmpeg (or PyAV as a fallback)."""
    if shutil.which("ffmpeg"):
        cmd = ["ffmpeg", "-nostdin", "-v", "error", "-i", str(path), "-vn", "-ac", "1", "-ar", str(SR), "-f", "f32le", "-"]
        out = subprocess.run(cmd, stdout=subprocess.PIPE, check=True).stdout
        return np.frombuffer(out, dtype=np.float32)  # no copy: a 4-hour session is ~0.9 GB of samples
    try:
        import av  # type: ignore
    except ImportError:
        sys.exit("Need ffmpeg (https://ffmpeg.org/download.html) or `pip install av` to read audio files.")
    parts = []
    with av.open(str(path)) as c:
        rs = av.AudioResampler(format="flt", layout="mono", rate=SR)
        for frame in c.decode(audio=0):
            for f in rs.resample(frame):
                parts.append(f.to_ndarray().reshape(-1))
        for f in rs.resample(None):
            parts.append(f.to_ndarray().reshape(-1))
    return np.concatenate(parts).astype(np.float32) if parts else np.zeros(0, np.float32)


def split_long(a: np.ndarray, s: float, e: float, max_len: float = 24.0, min_len: float = 12.0):
    """Cut [s, e) into windows no longer than max_len, cutting in the middle of the quietest
    quarter-second (smoothed energy), so a cut lands between words rather than inside one."""
    out = []
    while e - s > max_len:
        lo, hi = int((s + min_len) * SR), int((s + max_len) * SR)
        seg = a[lo:hi]
        hop = int(0.02 * SR)
        n = max(1, len(seg) // hop)
        energy = (seg[: n * hop].reshape(n, hop) ** 2).mean(axis=1)
        smooth = np.convolve(energy, np.ones(12) / 12, mode="same")
        cut = s + min_len + int(np.argmin(smooth)) * 0.02
        out.append((s, cut))
        s = cut
    out.append((s, e))
    return out


# ----------------------------------------------------------------------------- engines
class Engines:
    def __init__(self, asr: str, embedder: str, threads: int):
        import sherpa_onnx as so
        self.so = so
        self.threads = threads
        self.asr_name, self.emb_name = asr, embedder
        self._rec = self._emb = None

    @property
    def recognizer(self):
        if self._rec is None:
            d = model_path(self.asr_name)
            self._rec = self.so.OfflineRecognizer.from_transducer(
                encoder=str(d / "encoder.int8.onnx"), decoder=str(d / "decoder.int8.onnx"),
                joiner=str(d / "joiner.int8.onnx"), tokens=str(d / "tokens.txt"),
                num_threads=self.threads, model_type="nemo_transducer", decoding_method="greedy_search")
        return self._rec

    @property
    def embedder(self):
        if self._emb is None:
            cfg = self.so.SpeakerEmbeddingExtractorConfig(model=str(model_path(self.emb_name)), num_threads=self.threads)
            self._emb = self.so.SpeakerEmbeddingExtractor(cfg)
        return self._emb

    def diarize(self, a: np.ndarray, n_speakers: int | None, threshold: float | None, shift: float = 0.25):
        so = self.so
        thr = threshold if threshold is not None else EMBEDDERS[self.emb_name][2]
        cfg = so.OfflineSpeakerDiarizationConfig(
            segmentation=so.OfflineSpeakerSegmentationModelConfig(
                pyannote=so.OfflineSpeakerSegmentationPyannoteModelConfig(
                    model=str(model_path("segmentation") / "model.int8.onnx"), window_shift_ratio=shift),
                num_threads=self.threads),
            embedding=so.SpeakerEmbeddingExtractorConfig(model=str(model_path(self.emb_name)), num_threads=self.threads),
            clustering=so.FastClusteringConfig(num_clusters=n_speakers or -1, threshold=thr),
            min_duration_on=0.3, min_duration_off=0.5)
        if not cfg.validate():
            sys.exit("Diarization config is invalid (model files missing?)")
        sd = so.OfflineSpeakerDiarization(cfg)
        t0, last = time.time(), [0.0]

        def progress(done, total):
            if time.time() - last[0] > 5:
                last[0] = time.time()
                log(f"    who-spoke-when {done / max(total, 1):5.1%}")
            return 0

        res = sd.process(a, callback=progress).sort_by_start_time()
        log(f"  diarization: {len(res)} segments in {time.time() - t0:.0f}s")
        return [(r.start, r.end, int(r.speaker)) for r in res]

    def transcribe_words(self, a: np.ndarray, windows, batch: int = 8):
        """Speech to text with a time for every word: [(start, end, word)] in time order."""
        rec, t0, last, PAD = self.recognizer, time.time(), 0.0, 0.1
        order = sorted(range(len(windows)), key=lambda i: windows[i][1] - windows[i][0])
        words = []
        for n in range(0, len(order), batch):
            idx, streams = order[n:n + batch], []
            for i in idx:
                s, e = windows[i]
                st = rec.create_stream()
                clip = a[int(s * SR):int(e * SR)]
                st.accept_waveform(SR, np.concatenate([np.zeros(int(PAD * SR), np.float32), clip, np.zeros(3200, np.float32)]))
                streams.append(st)
            rec.decode_streams(streams)
            for i, st in zip(idx, streams):
                s, e = windows[i]
                cur, fresh = None, True
                for tok, ts in zip(st.result.tokens, st.result.timestamps):
                    t = min(max(s + ts - PAD, s), e)
                    if not tok.strip():  # a bare space token: the next piece starts a word (e.g. " ", "1", "2")
                        fresh = True
                        continue
                    if cur is None or fresh or tok.startswith(" "):
                        if cur:
                            words.append(cur)
                        cur = [t, t, tok.strip()]
                    else:  # word piece or punctuation: glue to the current word
                        cur[2] += tok.strip()
                    fresh = False
                    cur[1] = t
                if cur and cur[2]:
                    words.append(cur)
            if time.time() - last > 5:
                last = time.time()
                log(f"    speech-to-text {min(n + batch, len(order)) / len(order):5.1%}")
        words.sort(key=lambda w: w[0])
        for w, nxt in zip(words, words[1:] + [None]):  # a word lasts until the next one starts (max 1.2 s)
            w[1] = min(nxt[0], w[0] + 1.2) if nxt else w[0] + 0.6
        log(f"  speech-to-text: {len(windows)} clips, {len(words)} words in {time.time() - t0:.0f}s")
        return [tuple(w) for w in words if w[2]]

    def transcribe_windows(self, a: np.ndarray, windows, batch: int = 8):
        """windows: list of (start, end). Returns list of text, same order.
        Clips are decoded in batches of similar length (about 40% faster than in time order)."""
        rec, t0, last = self.recognizer, time.time(), 0.0
        order = sorted(range(len(windows)), key=lambda i: windows[i][1] - windows[i][0])
        texts = [""] * len(windows)
        for n in range(0, len(order), batch):
            idx, streams = order[n:n + batch], []
            for i in idx:
                s, e = windows[i]
                st = rec.create_stream()
                clip = a[int(s * SR):int(e * SR)]
                # a little silence on both ends helps the decoder with clipped words
                st.accept_waveform(SR, np.concatenate([np.zeros(1600, np.float32), clip, np.zeros(3200, np.float32)]))
                streams.append(st)
            rec.decode_streams(streams)
            for i, st in zip(idx, streams):
                texts[i] = st.result.text.strip()
            if time.time() - last > 5:
                last = time.time()
                log(f"    speech-to-text {min(n + batch, len(order)) / len(order):5.1%}")
        log(f"  speech-to-text: {len(windows)} clips in {time.time() - t0:.0f}s")
        return texts

    def voiceprint(self, a: np.ndarray, spans, budget: float = 45.0):
        """Average embedding over a speaker's longest clean stretches (unit length)."""
        ex, vecs, used = self.embedder, [], 0.0
        for s, e in sorted(spans, key=lambda x: x[0] - x[1]):
            if e - s < 1.5 or used >= budget:
                continue
            e = min(e, s + 12.0)
            st = ex.create_stream()
            st.accept_waveform(sample_rate=SR, waveform=a[int(s * SR):int(e * SR)])
            st.input_finished()
            v = np.asarray(ex.compute(st), dtype=np.float32)
            vecs.append(v / (np.linalg.norm(v) + 1e-9))
            used += e - s
        if not vecs:
            return None
        m = np.mean(vecs, axis=0)
        return m / (np.linalg.norm(m) + 1e-9)

    def vad_spans(self, a: np.ndarray):
        so = self.so
        cfg = so.VadModelConfig()
        cfg.silero_vad.model = str(model_path("vad"))
        cfg.silero_vad.threshold = 0.5
        cfg.silero_vad.min_silence_duration = 0.4
        cfg.silero_vad.min_speech_duration = 0.25
        cfg.silero_vad.max_speech_duration = 60  # longer stretches are cut at a pause by split_long
        cfg.sample_rate = SR
        cfg.num_threads = 1
        vad = so.VoiceActivityDetector(cfg, buffer_size_in_seconds=120)
        w, spans = cfg.silero_vad.window_size, []

        def drain():
            while not vad.empty():
                seg = vad.front
                spans.append((seg.start / SR, (seg.start + len(seg.samples)) / SR))
                vad.pop()

        for i in range(0, len(a), w):
            vad.accept_waveform(a[i:i + w])
            drain()
        vad.flush()
        drain()
        return spans


# ----------------------------------------------------------------------------- several mics in one room
HOP = 0.02                      # seconds per loudness frame
HOP_N = int(HOP * SR)
TABLE_MIC = {"table", "middle", "center", "centre", "room"}  # a mic nobody owns


def track_name(stem: str) -> str:
    """The person a track belongs to: "1-preston", "Preston 2" and "Preston session 5" are all Preston."""
    n = re.sub(r"^\d+-", "", stem).replace("_", " ")
    n = re.sub(r"(?i)\b(?:session|sess)\s*#?\d+", " ", n)
    n = re.sub(r"(?i)(?:[\s\-]+(?:part\s*)?\(?\d{1,3}\)?)+\s*$", "", n)
    n = " ".join(n.split()).strip(" -")
    return n or stem


def loudness(a: np.ndarray) -> np.ndarray:
    """Level in dB of every 20 ms frame."""
    n = len(a) // HOP_N
    out = np.empty(n, np.float32)
    for i in range(0, n, 50_000):  # in blocks, to keep memory low
        x = a[i * HOP_N:min(n, i + 50_000) * HOP_N].reshape(-1, HOP_N)
        out[i:i + len(x)] = 10 * np.log10(np.mean(np.square(x, dtype=np.float32), axis=1) + 1e-9)
    return out


def best_lag(ref: np.ndarray, x: np.ndarray):
    """Where does x sit inside ref? (lag, correlation): the lag with the highest Pearson correlation."""
    m, n = len(x), len(ref)
    if m < 50 or n < m:
        return 0, 0.0
    x = x.astype(np.float64) - x.mean()
    y = ref.astype(np.float64) - ref.mean()
    size = 1 << int(np.ceil(np.log2(n + m)))
    num = np.fft.irfft(np.fft.rfft(y, size) * np.conj(np.fft.rfft(x, size)), size)[: n - m + 1]
    c1 = np.concatenate([[0.0], np.cumsum(y)])
    c2 = np.concatenate([[0.0], np.cumsum(y * y)])
    var = (c2[m:] - c2[:-m]) - (c1[m:] - c1[:-m]) ** 2 / m
    corr = num / np.sqrt(np.maximum(var, 1e-6) * max(float(x @ x), 1e-6))
    i = int(np.argmax(corr))
    return i, float(corr[i])


def align(ref: np.ndarray, env: np.ndarray, block: int = int(300 / HOP), slack: int = int(4 / HOP)):
    """Line one mic's loudness up with the reference mic's. Returns (correlation, offsets): the frame
    of this track heard at reference frame t is t - offset(t). The offset is followed in 5-minute
    blocks because two phones' clocks slowly drift apart."""
    probe = max(min(len(env), len(ref), 500), min(len(env) // 2, len(ref) // 2, int(600 / HOP)))
    found = []
    for at in (0.0, 0.25, 0.5, 0.75, 1.0):
        s = int((len(env) - probe) * at)
        lag, c = best_lag(ref, env[s:s + probe])
        found.append((c, lag - s))
    # One chance match is easy to find; the same mics at one table give the same answer all the way
    # through, so at least three stretches must agree on where this track sits.
    agree = [[j for j, (c, lag) in enumerate(found) if c >= 0.3 and abs(lag - found[i][1]) <= slack]
             for i in range(len(found))]
    anchor = max(range(len(found)), key=lambda i: (len(agree[i]), found[i][0]))
    first = found[anchor][1]
    corr = found[anchor][0] if len(agree[anchor]) >= 3 else 0.0
    points = []
    start = int((len(env) - probe) * (0.0, 0.25, 0.5, 0.75, 1.0)[anchor]) // block
    nb = max(1, int(np.ceil(len(env) / block)))
    for order in (range(start, nb), range(start - 1, -1, -1)):  # outwards from the surest place
        guess = first
        for b in order:
            x = env[b * block:(b + 1) * block]
            lo = max(0, b * block + guess - slack)
            hi = min(len(ref), b * block + guess + len(x) + slack)
            lag, c = best_lag(ref[lo:hi], x)
            if c >= 0.3 and len(x) >= int(30 / HOP):
                guess = lo + lag - b * block
                points.append((b * block + len(x) // 2, guess))
    if not points:
        return corr, lambda t: np.full(len(t), first, np.int64)
    points.sort()
    at = np.array([p + o for p, o in points], np.float64)  # block centres on the reference timeline
    off = np.array([o for _, o in points], np.float64)
    return corr, lambda t: np.rint(np.interp(t, at, off)).astype(np.int64)


def mic_gains(levels: np.ndarray, speech: np.ndarray) -> np.ndarray:
    """How much hotter or quieter each mic records than the average, in dB. Estimated from every
    person's speech weighted equally, so the one who talks most does not skew it."""
    heard = np.where(np.isfinite(levels), levels, np.nan)[:, speech]
    heard = heard[:, np.isfinite(heard).all(axis=0)]  # moments every mic was recording
    g = np.zeros(len(levels))
    if heard.shape[1] < 100:
        return g
    rel = heard - heard.mean(axis=0)
    g = np.median(rel, axis=1)
    for _ in range(8):
        win = np.argmax(heard - g[:, None], axis=0)
        med = [np.median(rel[:, win == j], axis=1) for j in range(len(g)) if (win == j).sum() >= 100]
        if not med:
            break
        g = np.mean(med, axis=0)
        g -= g.mean()
    return g


class Room:
    """Recordings of one table from several mics, lined up on one timeline."""

    def __init__(self, files, envs, work: Path):
        self.files, self.work = files, work
        names = [track_name(f.stem) for f in files]
        table = [i for i, n in enumerate(names) if n.lower() in TABLE_MIC]
        ref = table[0] if table else max(range(len(files)), key=lambda i: len(envs[i]))
        self.n = len(envs[ref])
        self.duration = self.n * HOP
        t = np.arange(self.n)
        self.tracks = []  # (file index, name, index into the file for every reference frame, level)
        for i, env in enumerate(envs):
            if i == ref:
                corr, src = 1.0, t.copy()
            else:
                corr, offset = align(envs[ref], env)
                src = t - offset(t)
            if corr < 0.3:
                log(f"  ! {files[i].name} does not sound like the same game as {files[ref].name}: left out")
                continue
            ok = (src >= 0) & (src < len(env))
            level = np.full(self.n, -np.inf, np.float32)
            level[ok] = env[src[ok]]
            src[~ok] = -1
            if i != ref:
                mid = int(src[self.n // 2])
                log(f"  {files[i].name}: lined up ({'starts' if mid < 0 else f'{(self.n // 2 - mid) * HOP:+.1f} s'},"
                    f" match {corr:.2f})")
            self.tracks.append((i, names[i], src, level))
        self.people = list(dict.fromkeys(n for _, n, _, _ in self.tracks if n.lower() not in TABLE_MIC))
        if len(self.people) < 2:
            sys.exit("Need recordings from at least two people's mics that sound like the same game")

    def judge(self):
        """Per person loudness with each mic's own gain taken out."""
        L = np.full((len(self.people), self.n), -np.inf, np.float32)
        for _, name, _, level in self.tracks:
            if name in self.people:
                k = self.people.index(name)
                L[k] = np.maximum(L[k], level)
        top = L.max(axis=0)
        floor = np.percentile(top[np.isfinite(top)], 10)
        self.speech = top > floor + 10
        self.gain = mic_gains(L, self.speech)
        self.level = L - self.gain[:, None].astype(np.float32)

    def best_audio(self) -> np.ndarray:
        """One recording made of whichever mic hears the current speaker best."""
        w = np.argmax(self.level, axis=0)
        idx = np.where(self.speech, np.arange(self.n), 0)
        w = w[np.maximum.accumulate(idx)]  # keep the same mic through silences
        smooth = np.stack([np.convolve((w == k).astype(np.float32), np.ones(25, np.float32) / 25, mode="same")
                           for k in range(len(self.people))])
        w = np.argmax(smooth, axis=0)  # no flickering between mics
        out = np.zeros(self.n * HOP_N, np.float32)
        centres = (np.arange(self.n) + 0.5) * HOP_N
        for i, name, src, level in self.tracks:
            if name not in self.people:
                continue
            k = self.people.index(name)
            audio = np.memmap(self.work / f"{i}.pcm", np.int16, "r")
            gain = float(10 ** (-self.gain[k] / 20)) / 32767
            use = (w == k) & (src >= 0)
            for b in range(0, self.n, 3000):  # one minute at a time
                e = min(self.n, b + 3000)
                if not use[b:e].any():
                    continue
                weight = np.interp(np.arange(b * HOP_N, e * HOP_N), centres[max(0, b - 1):e + 1],
                                   use[max(0, b - 1):e + 1].astype(np.float32)).astype(np.float32)
                shift = np.where(src[b:e] >= 0, src[b:e] - np.arange(b, e), 0)
                shift = np.repeat(shift, HOP_N) * HOP_N
                at = np.clip(np.arange(b * HOP_N, e * HOP_N) + shift, 0, len(audio) - 1)
                out[b * HOP_N:e * HOP_N] += weight * audio[at].astype(np.float32) * gain
        return np.clip(out, -1.0, 1.0, out=out)

    def who(self, words, eng, a, use_voices: bool):
        """A speaker for every word, one per sentence: the mic that heard the sentence loudest. When two
        mics are nearly equal, the voice itself decides."""
        sents, picks, sure = sentences(words), [], {p: [] for p in self.people}
        for idx in sents:
            frames = np.concatenate([np.arange(int(words[i][0] / HOP), int(words[i][1] / HOP) + 1) for i in idx])
            frames = frames[(frames >= 0) & (frames < self.n)]
            if not len(frames):
                frames = np.array([self.n - 1])
            loud = frames[self.speech[frames]]
            frames = loud if len(loud) else frames
            power = np.mean(10 ** (self.level[:, frames] / 10), axis=1)
            db = 10 * np.log10(power + 1e-12)
            order = np.argsort(-db)
            margin = float(db[order[0]] - db[order[1]])
            span = (words[idx[0]][0], words[idx[-1]][1])
            picks.append([int(order[0]), int(order[1]), margin, span])
            if margin >= 6:
                sure[self.people[order[0]]].append(span)
        if use_voices:
            prints = {p: eng.voiceprint(a, spans, budget=90.0) for p, spans in sure.items() if spans}
            for pick in picks:
                first, second, margin, (s, e) = pick
                x, y = prints.get(self.people[first]), prints.get(self.people[second])
                if margin < 3 and e - s >= 1.5 and x is not None and y is not None:
                    v = eng.voiceprint(a, [(s, e)])
                    if v is not None and float(v @ y) > float(v @ x) + 0.1:
                        pick[0] = second
        labels = [None] * len(words)
        for idx, pick in zip(sents, picks):
            for i in idx:
                labels[i] = self.people[pick[0]]
        return labels


def write_audio(a: np.ndarray, out: Path, src: Path):
    """Save the best-mic recording to listen along with in the app."""
    if not shutil.which("ffmpeg"):
        log("  (no ffmpeg: skipped the combined file for listening along)")
        return None
    name = f"{src.stem if src.suffix else src.name} - mix.m4a"
    with subprocess.Popen(["ffmpeg", "-nostdin", "-v", "error", "-y", "-f", "f32le", "-ar", str(SR), "-ac", "1",
                           "-i", "pipe:0", "-c:a", "aac", "-b:a", "64k", str(out / name)],
                          stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL) as proc:
        for i in range(0, len(a), SR * 60):
            proc.stdin.write(a[i:i + SR * 60].tobytes())
        proc.stdin.close()
    if proc.returncode:
        log("  (could not write the combined file for listening along)")
        return None
    log(f"  Wrote {out / name} to listen along with in the app")
    return name


def same_room(envs) -> bool:
    """Mics at one table all hear everyone, so their loudness rises and falls together.
    Discord tracks do the opposite: one is silent while another talks."""
    order = sorted(range(len(envs)), key=lambda i: -len(envs[i]))
    ref, others = envs[order[0]], [envs[i] for i in order[1:]]
    scores = [align(ref, e)[0] for e in others]
    return float(np.median(scores)) >= 0.3


def transcribe_room(src: Path, files, envs, work: Path, eng: Engines, args):
    log(f"Room mode: {len(files)} recordings of the same table")
    room = Room(files, envs, work)
    room.judge()
    log("  mics: " + ", ".join(f"{p} {g:+.0f} dB" for p, g in zip(room.people, room.gain)))
    a = room.best_audio()
    wins = [w for s, e in eng.vad_spans(a) for w in split_long(a, s, e)]
    words = eng.transcribe_words(a, wins)
    labels = room.who(words, eng, a, not args.no_voiceprints)
    raw, spans, cur = [], {}, None
    for (ws, we, w), k in zip(words, labels):
        if cur and cur["k"] == k and ws - cur["e"] < 1.5:
            cur["t"] += " " + w
            cur["e"] = we
        else:
            cur = {"s": ws, "e": we, "k": k, "t": w}
            raw.append(cur)
    for ln in raw:
        ln["t"] = ln["t"][:1].upper() + ln["t"][1:]
        spans.setdefault(ln["k"], []).append((ln["s"], ln["e"]))
    args.listen = write_audio(a, Path(args.out), src)
    args.room = True
    return finish(src, room.duration, raw, spans, eng, lambda k: a, args,
                  f"local · {args.asr} · one mic per person")


# ----------------------------------------------------------------------------- transcript building
def flatten(segs):
    """Make diarization segments non-overlapping: an interjection takes its moment, then the
    earlier speaker resumes. segs: [(start, end, speaker)] sorted by start."""
    bounds = sorted({x for s, e, _ in segs for x in (s, e)})
    out = []
    for a, b in zip(bounds, bounds[1:]):
        if b - a < 0.05:
            continue
        live = [(s, k) for s, e, k in segs if s <= a and e >= b]
        if not live:
            continue
        k = max(live)[1]  # the most recent starter holds the floor
        if out and out[-1][2] == k and abs(out[-1][1] - a) < 1e-6:
            out[-1] = (out[-1][0], b, k)
        else:
            out.append((a, b, k))
    return out


def sentences(words, gap: float = 0.8, max_words: int = 45):
    """Group word indexes into sentences: end at . ? ! or at a real pause."""
    out, cur = [], []
    for i, (ws, we, w) in enumerate(words):
        if cur and (ws - words[cur[-1]][1] >= gap or len(cur) >= max_words):
            out.append(cur)
            cur = []
        cur.append(i)
        if w.endswith((".", "?", "!")):
            out.append(cur)
            cur = []
    if cur:
        out.append(cur)
    return out


def by_sentence(words, labels):
    """One speaker per sentence, so a sentence is never split between two people. For every word,
    returns the index of the word whose label it takes: the first word of whoever said most of it."""
    take = list(range(len(words)))
    for idx in sentences(words):
        share, first = {}, {}
        for i in idx:
            share[labels[i]] = share.get(labels[i], 0.0) + max(words[i][1] - words[i][0], 0.05)
            first.setdefault(labels[i], i)
        winner = max(share, key=share.get)
        for i in idx:
            take[i] = first[winner]
    return take


def words_to_lines(words, segs):
    """Give each word the speaker whose diarization segment covers it, smooth out one- and
    two-word islands inside someone else's sentence, and group words into lines."""
    if not segs:
        return []
    starts = np.array([s for s, _, _ in segs])
    labels = []
    for ws, we, _ in words:
        mid = (ws + we) / 2
        i = int(np.searchsorted(starts, mid, side="right")) - 1
        best, dist = None, 1e9
        for j in (i, i + 1):
            if 0 <= j < len(segs):
                s, e, k = segs[j]
                d = 0.0 if s <= mid <= e else min(abs(mid - s), abs(mid - e))
                if d < dist:
                    best, dist = k, d
        labels.append(best if dist <= 1.0 else None)
    for i, k in enumerate(labels):  # words in silence the diarizer skipped: keep the neighbour's speaker
        if k is None:
            labels[i] = labels[i - 1] if i else next((x for x in labels if x is not None), segs[0][2])
    labels = [labels[i] for i in by_sentence(words, labels)]
    lines, cur = [], None
    for (ws, we, w), k in zip(words, labels):
        if cur and cur["k"] == k and ws - cur["e"] < 1.5:
            cur["t"] += " " + w
            cur["e"] = we
        else:
            cur = {"s": ws, "e": we, "k": k, "t": w}
            lines.append(cur)
    for ln in lines:
        t = ln["t"].strip()
        ln["t"] = t[0].upper() + t[1:] if t else t
    return lines


def merge_turns(lines, gap: float = 1.2, max_len: float = 75.0):
    """Join consecutive lines of the same speaker into readable turns."""
    out = []
    for ln in lines:
        if not ln["t"]:
            continue
        p = out[-1] if out else None
        if p and p["k"] == ln["k"] and ln["s"] - p["e"] <= gap and ln["e"] - p["s"] <= max_len:
            p["e"] = ln["e"]
            p["t"] = (p["t"] + " " + ln["t"]).strip()
        else:
            out.append(dict(ln))
    for ln in out:
        ln["s"], ln["e"] = round(ln["s"], 2), round(ln["e"], 2)
        ln["t"] = ln["t"][:1].upper() + ln["t"][1:]
    return out


def load_voices(path: str | None):
    if not path:
        return None, []
    data = json.loads(Path(path).read_text())
    if isinstance(data, list):
        data = {"voices": data}
    voices = [v for v in data.get("voices", []) if v.get("embedding")]
    return data.get("model"), voices


def match_voices(speakers, voices, threshold: float, margin: float = 0.05, keep_names: bool = False):
    """Greedy best-first assignment of diarized speakers to enrolled voiceprints."""
    if not voices:
        return
    V = np.array([np.asarray(v["embedding"], np.float32) / (np.linalg.norm(v["embedding"]) + 1e-9) for v in voices])
    pairs = []
    for i, sp in enumerate(speakers):
        if sp.get("_vec") is None:
            continue
        sims = V @ sp["_vec"]
        sp["candidates"] = [{"name": voices[j]["name"], "score": round(float(sims[j]), 3)}
                            for j in np.argsort(-sims)[:3]]
        pairs += [(float(sims[j]), i, j) for j in range(len(voices))]
    taken_s, taken_v = set(), set()
    for score, i, j in sorted(pairs, reverse=True):
        if score < threshold or i in taken_s or j in taken_v:
            continue
        taken_s.add(i)
        taken_v.add(j)
        v, sp = voices[j], speakers[i]
        runner_up = max([c["score"] for c in sp["candidates"] if c["name"] != v["name"]] or [0.0])
        if keep_names and sp.get("name") and sp["name"].lower() != v["name"].lower():
            continue  # the mic is the person; a different-sounding voice does not rename it
        sp["match"] = {"name": v["name"], "score": round(score, 3)}
        if score - runner_up < margin:  # two voices fit almost equally well: let the DM confirm
            sp["match"]["unsure"] = True
            continue
        sp["name"] = v["name"]
        for k in ("playerId", "character"):
            if v.get(k):
                sp[k] = v[k]


def finish(src: Path, duration: float, raw_lines, spk_spans, eng: Engines, a_by_key, args, engine_note: str):
    """Common tail for both modes: speaker table, voiceprints, matching, files."""
    lines = merge_turns(sorted(raw_lines, key=lambda x: x["s"]))
    talk = {}
    for k, spans in spk_spans.items():
        talk[k] = sum(e - s for s, e in spans)
    keys = sorted(talk, key=lambda k: -talk[k])
    speakers = []
    for n, k in enumerate(keys, 1):
        sp = {"key": f"S{n}", "src": k, "name": None, "talk": round(talk[k], 1),
              "turns": sum(1 for ln in lines if ln["k"] == k)}
        if isinstance(k, str):  # multi-track: the track name is the person
            sp["name"] = k
        vec = eng.voiceprint(a_by_key(k), spk_spans[k]) if not args.no_voiceprints else None
        sp["_vec"] = vec
        if vec is not None:
            sp["embedding"] = [round(float(x), 5) for x in vec]
        speakers.append(sp)
    model, voices = load_voices(args.voices)
    if voices:
        if model and model != eng.emb_name:
            log(f"  ! voices.json was made with {model}, this run uses {eng.emb_name}: skipping voice matching")
        else:
            thr = args.match_threshold if args.match_threshold is not None else EMBEDDERS[eng.emb_name][3]
            match_voices(speakers, voices, thr, keep_names=getattr(args, "room", False))
    total = sum(talk.values()) or 1
    if speakers and not speakers[0]["name"] and talk[keys[0]] / total > 0.33:
        speakers[0]["guess"] = "DM"  # whoever talks most is usually the one behind the screen
    remap = {sp["src"]: sp["key"] for sp in speakers}
    for ln in lines:
        ln["k"] = remap[ln["k"]]
    for sp in speakers:
        sp.pop("_vec", None)
        sp.pop("src", None)
    doc = {
        "format": FORMAT,
        "source": {"file": src.name, "duration": round(duration, 1), "engine": engine_note,
                   "created": dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds"),
                   **({"listen": args.listen} if getattr(args, "listen", None) else {})},
        "voiceprintModel": None if args.no_voiceprints else eng.emb_name,
        "speakers": speakers,
        "segments": lines,
    }
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    (out / "transcript.json").write_text(json.dumps(doc, ensure_ascii=False, separators=(",", ":")))
    names = {sp["key"]: sp["name"] or (f"{sp['key']} (DM?)" if sp.get("guess") else sp["key"]) for sp in speakers}
    md = [f"# Transcript: {src.name}", "", f"Duration {hms(duration)} · {len(speakers)} speakers · {engine_note}", ""]
    md += [f"**[{hms(ln['s'])}] {names[ln['k']]}:** {ln['t']}" for ln in lines]
    (out / "transcript.md").write_text("\n\n".join(md) + "\n")
    log(f"\nWrote {out / 'transcript.json'} and transcript.md")
    for sp in speakers:
        m = sp.get("match")
        log(f"  {sp['key']}: {sp['talk'] / 60:5.1f} min talk, {sp['turns']} turns"
            + (f"  -> {m['name']}{'?' if m.get('unsure') else ''} (voice match {m['score']:.2f}"
               + (", close call: confirm in the app)" if m.get("unsure") else ")") if m
               else (f"  -> {sp['name']}" if sp["name"] else ""))
            + ("  [probably the DM]" if sp.get("guess") else ""))
    return doc


def cmd_transcribe(args):
    t0 = time.time()
    src = Path(args.input)
    threads = args.threads or os.cpu_count() or 4
    eng = Engines(args.asr, args.embedder, threads)
    files = []
    if src.is_dir():
        files = sorted(p for p in src.iterdir() if p.suffix.lower() in AUDIO_EXT)
    elif src.suffix.lower() == ".zip":
        import zipfile
        dest = Path(args.out) / "_tracks"
        with zipfile.ZipFile(src) as z:
            z.extractall(dest)
        files = sorted(p for p in dest.rglob("*") if p.suffix.lower() in AUDIO_EXT)
    if len(files) > 1 and args.tracks != "separate":  # ------------- several mics at one table?
        work = Path(args.out) / "_work"
        work.mkdir(parents=True, exist_ok=True)
        envs = []
        for i, f in enumerate(files):  # decoded to disk, so four 5-hour tracks fit in memory
            log(f"Reading {f.name} ...")
            a = load_audio(f)
            envs.append(loudness(a))
            (np.clip(a, -1, 1) * 32767).astype(np.int16).tofile(work / f"{i}.pcm")
            del a
        try:
            if args.tracks == "room" or same_room(envs):
                doc = transcribe_room(src, files, envs, work, eng, args)
                log(f"Done in {time.time() - t0:.0f}s")
                return doc
        finally:
            shutil.rmtree(work, ignore_errors=True)
    if len(files) > 1:  # ---------------------------------------- one file per speaker (Discord / Craig)
        log(f"Multi-track mode: {len(files)} tracks, one person each")
        tracks, raw, spans, dur = {}, [], {}, 0.0
        for f in files:
            name = re.sub(r"^\d+-", "", f.stem).replace("_", " ").strip() or f.stem
            a = load_audio(f)
            dur = max(dur, len(a) / SR)
            vs = eng.vad_spans(a)
            if not vs:
                continue
            log(f"  {name}: {sum(e - s for s, e in vs) / 60:.1f} min of speech")
            wins = [w for s, e in vs for w in split_long(a, s, e)]
            texts = eng.transcribe_windows(a, wins)
            raw += [{"s": s, "e": e, "k": name, "t": t} for (s, e), t in zip(wins, texts)]
            spans[name] = vs
            tracks[name] = a
        args.listen = write_mix(files, Path(args.out), src)
        return finish(src, dur, raw, spans, eng, lambda k: tracks[k], args,
                      f"local · {args.asr} · one track per speaker")
    if files:
        src = files[0]
    log(f"Reading {src.name} ...")
    a = load_audio(src)
    dur = len(a) / SR
    log(f"  {hms(dur)} of audio, using {threads} CPU threads")
    segs = flatten(eng.diarize(a, args.speakers, args.threshold, args.shift))
    spans = {}
    for s, e, k in segs:
        spans.setdefault(k, []).append((s, e))
    # words come from natural pauses (not speaker boundaries), so a diarization slip can
    # mislabel a word but never cut one in half
    wins = [w for s, e in eng.vad_spans(a) for w in split_long(a, s, e)]
    raw = words_to_lines(eng.transcribe_words(a, wins), segs)
    doc = finish(src, dur, raw, spans, eng, lambda k: a, args,
                 f"local · {args.asr} · pyannote-seg-3.0 + {args.embedder}")
    log(f"Done in {time.time() - t0:.0f}s ({dur / max(time.time() - t0, 1e-6):.1f}x faster than real time)")
    return doc


# ----------------------------------------------------------------------------- pack for the app's database
def slug(s: str) -> str:
    return re.sub(r"[^a-z0-9]+", "-", s.lower()).strip("-")[:40] or "x"


def ribbon(lines, keys, total, n: int = 180):
    """Who held the floor in each of n slices of the session, as one character per slice
    (the speaker's index in keys, base 36; '.' for silence). The app draws it as a coloured strip."""
    digits = "0123456789abcdefghijklmnopqrstuvwxyz"
    T = total or (lines[-1]["e"] if lines else 0) or 1
    acc = [dict() for _ in range(n)]
    for ln in lines:
        a, b = max(0, int(ln["s"] / T * n)), min(n - 1, int(ln["e"] / T * n))
        for i in range(a, b + 1):
            ov = min(ln["e"], (i + 1) * T / n) - max(ln["s"], i * T / n)
            if ov > 0:
                acc[i][ln["k"]] = acc[i].get(ln["k"], 0) + ov
    s = "".join(digits[keys.index(max(o, key=o.get))] if o and max(o, key=o.get) in keys[:36] else "." for o in acc)
    # w: every speaker's share of each slice in tenths (len(keys) base-36 digits per slice), so a long session,
    # where the DM holds the floor in nearly every slice, still shows when the players talked.
    # Largest remainders make each slice's digits sum to 10; the app mirrors this exactly.
    w = []
    for o in acc:
        tot = sum(o.get(k, 0) for k in keys)
        if tot <= 0:
            w.append("0" * len(keys))
            continue
        raw = [o.get(k, 0) / tot * 10 for k in keys]
        base = [math.floor(r) for r in raw]
        for j in sorted(range(len(keys)), key=lambda j: (-(raw[j] - base[j]), j))[:10 - sum(base)]:
            base[j] += 1
        w.append("".join(digits[b] for b in base))  # 0-9, and "a" for a slice one person had alone
    return {"keys": keys, "s": s, "w": "".join(w)}


def cmd_pack(args):
    """Turn transcript.json into the documents the Session Scribe app stores:
    campaigns/<c>/sessions/<s> plus campaigns/<c>/sessions/<s>/chunks/<n> (about 30 minutes each)."""
    doc = json.loads(Path(args.transcript).read_text())
    if doc.get("format") != FORMAT:
        sys.exit("Not a scribe transcript")
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    day = (args.date or dt.date.today().isoformat()).replace("-", "")
    sid = args.session or f"s{day}-{os.urandom(2).hex()}"  # same shape as ids the app makes
    base = f"campaigns/{args.campaign}/sessions/{sid}"
    segs, chunks, cur, size = doc["segments"], [], [], 0
    limit = args.chunk_minutes * 60
    start = segs[0]["s"] if segs else 0
    for ln in segs:
        row = {"s": ln["s"], "e": ln["e"], "k": ln["k"], "t": ln["t"]}
        n = len(json.dumps(row))
        if cur and (ln["s"] - start >= limit or size + n > 180_000):
            chunks.append(cur)
            cur, size, start = [], 0, ln["s"]
        cur.append(row)
        size += n
    if cur:
        chunks.append(cur)
    speakers = []
    for sp in doc["speakers"]:
        d = {k: sp[k] for k in ("key", "name", "talk", "turns", "guess", "match", "candidates", "embedding",
                                 "playerId", "character") if sp.get(k) is not None}
        speakers.append(d)
    session = {
        "id": sid, "no": args.number, "title": args.title or "", "date": args.date or dt.date.today().isoformat(),
        "duration": doc["source"]["duration"], "file": doc["source"]["file"], "engine": doc["source"]["engine"],
        **({"listen": doc["source"]["listen"]} if doc["source"].get("listen") else {}),
        "voiceprintModel": doc.get("voiceprintModel"), "speakers": speakers, "chunks": len(chunks),
        "lines": len(segs), "status": "transcribed", "created": int(time.time() * 1000), "transcribed": doc["source"]["created"],
        "ribbon": ribbon(segs, [sp["key"] for sp in doc["speakers"]], doc["source"]["duration"]),
    }
    if session["no"] is None:
        session.pop("no")  # the app numbers it if the caller did not
    files = [(f"{base}", "session.json", session)]
    files += [(f"{base}/chunks/{i:03d}", f"chunk-{i:03d}.json", {"i": i, "lines": c}) for i, c in enumerate(chunks)]
    manifest = []
    for path, name, data in files:
        (out / name).write_text(json.dumps(data, ensure_ascii=False, separators=(",", ":")))
        manifest.append({"op": "set", "path": path, "file_path": str((out / name).resolve())})
    (out / "manifest.json").write_text(json.dumps(manifest, indent=1))
    # db_write_files takes at most 50 files and 960 KiB of documents a call: chunks first, the session
    # document last, so the app never lists a session whose transcript is still on its way
    batches, cur, size = [], [], 0
    for m in manifest[1:] + manifest[:1]:
        n = Path(m["file_path"]).stat().st_size
        if cur and (len(cur) == 50 or size + n > 900 * 1024):
            batches.append(cur)
            cur, size = [], 0
        cur.append(m)
        size += n
    batches.append(cur)
    (out / "batches.json").write_text(json.dumps(batches, indent=1))
    log(f"Packed {len(segs)} lines into {len(chunks)} chunk documents + 1 session document in {out}")
    log(f"Upload in {len(batches)} db_write_files call(s): {out / 'batches.json'}")
    print(json.dumps(manifest, indent=1))


def cmd_models(args):
    for k in ("segmentation", "vad", args.asr, args.embedder):
        log(f"{k}: {model_path(k)}")


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    t = sub.add_parser("transcribe", help="recording -> transcript.json + transcript.md")
    t.add_argument("input", help="audio/video file, a folder or .zip of per-speaker tracks")
    t.add_argument("--out", required=True, help="output folder")
    t.add_argument("--speakers", type=int, help="how many people talk (DM + players), if you know it")
    t.add_argument("--tracks", default="auto", choices=["auto", "room", "separate"],
                   help="for several files: room = mics at one table, separate = Discord/Craig (default: detected)")
    t.add_argument("--voices", help="voices.json exported from the app, to name known speakers")
    t.add_argument("--asr", default="parakeet-v2", choices=["parakeet-v2", "parakeet-v3"],
                   help="parakeet-v2: English (default); parakeet-v3: 25 European languages")
    t.add_argument("--embedder", default=DEFAULT_EMBEDDER, choices=list(EMBEDDERS))
    t.add_argument("--threshold", type=float, help="clustering threshold when --speakers is not given")
    t.add_argument("--shift", type=float, default=0.25,
                   help="diarization window step as a share of 10 s: smaller is slower and a little finer (0.1-0.5)")
    t.add_argument("--match-threshold", type=float, help="minimum voiceprint similarity to auto-name a speaker")
    t.add_argument("--threads", type=int)
    t.add_argument("--no-voiceprints", action="store_true")
    t.set_defaults(fn=cmd_transcribe)
    p = sub.add_parser("pack", help="transcript.json -> app database documents")
    p.add_argument("transcript")
    p.add_argument("--campaign", required=True, help="campaign id, shown on the app's Table page")
    p.add_argument("--session", help="session id (default s<YYYYMMDD>-<4 hex>)")
    p.add_argument("--number", type=int, help="session number")
    p.add_argument("--title")
    p.add_argument("--date", help="YYYY-MM-DD the game was played")
    p.add_argument("--chunk-minutes", type=int, default=30)
    p.add_argument("--out", required=True)
    p.set_defaults(fn=cmd_pack)
    m = sub.add_parser("models", help="download models now")
    m.add_argument("--asr", default="parakeet-v2", choices=["parakeet-v2", "parakeet-v3"])
    m.add_argument("--embedder", default=DEFAULT_EMBEDDER, choices=list(EMBEDDERS))
    m.set_defaults(fn=cmd_models)
    args = ap.parse_args()
    args.fn(args)


if __name__ == "__main__":
    main()
