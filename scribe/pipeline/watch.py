#!/usr/bin/env python3
"""Watch a folder (such as one in Google Drive) and transcribe each new session recording.

Name each recording with its session number, for example "Session 12.m4a", "12.m4a" or
"session12 craig.zip". Or make a folder per session ("Session 12") and put one recording per person
in it, named for them ("Brin.m4a", "DM.m4a"). The watcher checks the folder every minute. When a recording has
finished arriving, it runs scribe.py transcribe on it and writes the result to

    <folder>/Transcripts/Session 12/transcript.json

which you then drop into Session Scribe's "Add a session". A recording is transcribed once:
delete its Transcripts folder to do it again. A session folder is also done again when its recordings
change, so a late upload is picked up on the next check. If one fails, the reason is saved in that folder
as error.txt, and it is tried again only when the recording changes.

Examples
  python scribe/pipeline/watch.py "G:\\My Drive\\DnD Recordings" --speakers 5          # keep watching
  python scribe/pipeline/watch.py "G:\\My Drive\\DnD Recordings" --speakers 5 --once   # check once (for a daily task)

Known voices: put voices.json (exported from the app's Table page) in the watched folder or in
the repository folder, or pass --voices. It is used when it is there.
"""
from __future__ import annotations

import argparse
import datetime as dt
import re
import subprocess
import sys
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
SCRIBE = HERE / "scribe.py"
REPO = HERE.parent.parent
RECORDING_EXT = {".wav", ".mp3", ".m4a", ".aac", ".ogg", ".oga", ".opus", ".flac", ".webm", ".mp4",
                 ".mkv", ".wma", ".aiff", ".aif", ".caf", ".amr", ".3gp", ".zip"}
OUT_DIR = "Transcripts"


def log(msg: str) -> None:
    print(f"[{dt.datetime.now():%H:%M:%S}] {msg}", flush=True)


def session_number(path: Path) -> int | None:
    """The session number in a file name: the number after "session" or "s", else the first number."""
    stem = path.stem
    m = re.search(r"(?:session|sess|s)[\s_\-#.]*(\d{1,4})(?!\d)", stem, re.I) or re.search(r"(?<!\d)(\d{1,4})(?!\d)", stem)
    return int(m.group(1)) if m else None


def out_folder(root: Path, rec: Path) -> Path:
    n = session_number(rec)
    return root / OUT_DIR / (f"Session {n}" if n is not None else rec.stem)


def find_voices(root: Path, given: str | None) -> Path | None:
    if given:
        p = Path(given)
        return p if p.is_file() else None
    for p in (root / "voices.json", REPO / "voices.json"):
        if p.is_file():
            return p
    return None


def settled(path: Path, seen: dict[Path, tuple[int, float]], wait: float) -> bool:
    """True once a file's size and time have not changed for `wait` seconds (it has finished syncing)."""
    try:
        st = path.stat()
    except OSError:
        return False
    sig = (st.st_size, st.st_mtime)
    now = time.monotonic()
    prev = seen.get(path)
    if prev is None or prev[0] != sig:
        seen[path] = (sig, now)
        return False
    return now - prev[1] >= wait


def tracks(rec: Path) -> list[Path]:
    """The recordings that make up one session: the file itself, or everyone's files in a session folder."""
    if not rec.is_dir():
        return [rec]
    return sorted(p for p in rec.iterdir() if p.is_file() and p.suffix.lower() in RECORDING_EXT - {".zip"}
                  and not p.name.startswith((".", "~")))


def listing(rec: Path) -> str:
    return "".join(f"{p.name}\t{p.stat().st_size}\n" for p in tracks(rec))


def is_session(p: Path) -> bool:
    if p.name.startswith((".", "~")):
        return False
    if p.is_dir():  # at least two people, and a number, so other folders are left alone
        return p.name != OUT_DIR and session_number(p) is not None and len(tracks(p)) >= 2
    return p.is_file() and p.suffix.lower() in RECORDING_EXT


def needs_work(rec: Path, out: Path) -> bool:
    if rec.is_dir() and (out / "sources.txt").is_file():
        if (out / "sources.txt").read_text(encoding="utf-8") != listing(rec):
            return True  # someone's recording arrived or changed since last time
        return not ((out / "transcript.json").is_file() or (out / "error.txt").is_file())
    if (out / "transcript.json").is_file():
        return False
    err = out / "error.txt"
    if err.is_file() and err.stat().st_mtime >= rec.stat().st_mtime:
        return False  # failed before and the recording has not changed since
    return True


def transcribe(rec: Path, out: Path, speakers: int | None, voices: Path | None, extra: list[str]) -> bool:
    out.mkdir(parents=True, exist_ok=True)
    sources = listing(rec) if rec.is_dir() else None  # taken now, so a file that lands meanwhile counts as new
    cmd = [sys.executable, str(SCRIBE), "transcribe", str(rec), "--out", str(out)]
    if speakers and not rec.is_dir() and rec.suffix.lower() != ".zip":  # those have one track per person
        cmd += ["--speakers", str(speakers)]
    if voices:
        cmd += ["--voices", str(voices)]
    cmd += extra
    log(f"Transcribing {rec.name} -> {out}")
    if sources is not None:
        log("  recordings from: " + ", ".join(p.stem for p in tracks(rec)))
    if voices:
        log(f"  using known voices from {voices}")
    start = time.monotonic()
    tail: list[str] = []
    with subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
                          encoding="utf-8", errors="replace") as proc:
        for line in proc.stdout:  # type: ignore[union-attr]
            print("  " + line.rstrip(), flush=True)
            tail = (tail + [line.rstrip()])[-40:]
        code = proc.wait()
    if sources is not None:
        (out / "sources.txt").write_text(sources, encoding="utf-8")
    mins = (time.monotonic() - start) / 60
    if code == 0 and (out / "transcript.json").is_file():
        (out / "error.txt").unlink(missing_ok=True)
        log(f"Done in {mins:.0f} min: {out / 'transcript.json'}")
        log("  Next: in Session Scribe press 'Add a session' and drop in that file.")
        return True
    (out / "error.txt").write_text(
        f"Transcribing {rec.name} failed (exit code {code}) at {dt.datetime.now():%Y-%m-%d %H:%M}.\n"
        "It will be tried again when the recording changes, or delete this file to try now.\n\n"
        + "\n".join(tail) + "\n", encoding="utf-8")
    log(f"FAILED after {mins:.0f} min: see {out / 'error.txt'}")
    return False


def main() -> None:
    ap = argparse.ArgumentParser(description="Transcribe new session recordings as they appear in a folder.")
    ap.add_argument("folder", help="the folder recordings are put in, e.g. \"G:\\My Drive\\DnD Recordings\"")
    ap.add_argument("--speakers", type=int, help="how many people usually talk (DM + players); not used for Craig zips")
    ap.add_argument("--voices", help="voices.json from the app (default: voices.json in the folder or the repository)")
    ap.add_argument("--interval", type=int, default=60, help="seconds between checks (default 60)")
    ap.add_argument("--settle", type=int, default=60,
                    help="seconds a file must stay unchanged before it counts as fully synced (default 60)")
    ap.add_argument("--once", action="store_true", help="transcribe what is waiting now, then stop")
    ap.add_argument("--asr", choices=["parakeet-v2", "parakeet-v3"], help="parakeet-v3 for non-English tables")
    a = ap.parse_args()

    root = Path(a.folder).expanduser()
    if not root.is_dir():
        sys.exit(f"Folder not found: {root}\nIs Google Drive for desktop running, and is the path right?")
    extra = ["--asr", a.asr] if a.asr else []
    seen: dict[Path, tuple[int, float]] = {}
    warned: set[Path] = set()
    log(f"Checking {root} once." if a.once else f"Watching {root} (every {a.interval} s). Press Ctrl+C to stop.")

    while True:
        recs = sorted(p for p in root.iterdir() if is_session(p))
        waiting = []
        for rec in recs:
            out = out_folder(root, rec)
            if not needs_work(rec, out):
                continue
            if session_number(rec) is None and rec not in warned:
                warned.add(rec)
                log(f"No session number in '{rec.name}': its transcript goes in '{out.name}'.")
            # wait until a file has finished syncing: with --once, skip one that changed in the last
            # --settle seconds (the next run takes it); otherwise watch until it stops changing
            ready = [time.time() - f.stat().st_mtime >= a.settle if a.once else settled(f, seen, a.settle)
                     for f in tracks(rec)]
            if all(ready):
                waiting.append((rec, out))
        for rec, out in waiting:
            transcribe(rec, out, a.speakers, find_voices(root, a.voices), extra)
        if a.once:
            if not waiting:
                log("Nothing new to transcribe.")
            return
        time.sleep(a.interval)


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        log("Stopped.")
