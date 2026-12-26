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
    i = 0
    while i < len(labels):  # an island of <=2 words between the same speaker, mid-sentence, belongs to them
        j = i
        while j < len(labels) and labels[j] == labels[i]:
            j += 1
        if 0 < i and j < len(labels) and j - i <= 2 and labels[i - 1] == labels[j] \
                and not words[i - 1][2].endswith((".", "?", "!")) and words[j][0] - words[j - 1][1] < 0.6:
            for x in range(i, j):
                labels[x] = labels[j]
        i = j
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


def match_voices(speakers, voices, threshold: float, margin: float = 0.05):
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
            match_voices(speakers, voices, thr)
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
