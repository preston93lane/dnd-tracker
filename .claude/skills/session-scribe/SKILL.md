---
name: session-scribe
description: Transcribe a tabletop RPG session recording (a phone recording, a Craig multi-track zip from Discord, a Dropbox or Google Drive link, any URL or a local file) with free local speech-to-text and speaker labels, then add it to the Session Scribe app so Claude can write the recap and propose lore changes. Use when the user asks to transcribe, process, upload or add a game session or recording.
---

# Session Scribe: recording → transcript → app

Everything here is free: speech-to-text and speaker labelling run on this machine with
open models (no API key, no credits, no account). The recap and lore changes are written
later in the app, on the user's own Claude plan.

- App: the "Session Scribe" artifact, slug `143338dd-4c15-446c-878a-972da1ac81cd`
  (https://claude.ai/artifact/3Vg8y2x8WKc5ZNypvnUSBW). Its database holds
  `campaigns/<cid>/{players,entities,sessions,changes}`.
- Pipeline: `scribe/pipeline/scribe.py` (see `scribe/README.md`).

## What you need from the user

1. **The recording.** A local path, an https link, a Dropbox or Google Drive share link, or a
   Craig `.zip`. Craig (a free Discord bot) records one track per person, so every line is
   named for certain; prefer it when the table plays on Discord.
2. **The campaign id** (`c-…`). The app shows it on its Table page and puts it in the prompt it
   copies. If it is missing, list `campaigns` with `db_list` on the slug above and ask which.
3. Optional: the session number and the date the game was played. Default: the next number
   after the campaign's highest, and the recording's date (ask if unclear).

Do not ask for passwords or tokens. Recordings hold friends' voices: keep them local, never
upload them anywhere else, and delete the downloaded audio when done unless the user asks to keep it.

## Steps

All work files go in `.scribe-work/` at the repository root (it is gitignored). Never use
`/tmp` for files you upload: the database tool may refuse them.

1. **Set up once per machine or container.**
   ```bash
   python3 -m venv .scribe-work/venv
   .scribe-work/venv/bin/pip install -q -r scribe/pipeline/requirements.txt
   ```
   ffmpeg is used when installed; otherwise PyAV (in the requirements) decodes the audio.
   The first transcription downloads about 700 MB of models from GitHub releases into
   `~/.cache/session-scribe/models`.

2. **Fetch the recording** into `.scribe-work/<YYYYMMDD>/`, each download in its own new folder.
   - Dropbox: change `dl=0` to `dl=1` and `curl -L -o <file> '<link>'`. If that host is
     blocked, the Dropbox connector's `download_link` tool gives a temporary direct link.
   - Google Drive: `curl -L -o <file> 'https://drive.usercontent.google.com/download?id=<ID>&export=download&confirm=t'`.
     If that fails, try the Google Drive connector's `download_file_content`.
   - Craig: the link Craig sends; download the multi-track zip (FLAC or AAC).
   - If the network policy blocks a host, read the environment's network documentation
     (`read_documentation`, topic `environment.network`) and tell the user what to change.
   Check the file with `ffprobe` or `file` before going on.

3. **Known voices.** `db_list` the collection `campaigns/<cid>/players`. For every player whose
   `voice.embedding` is set, write `.scribe-work/<YYYYMMDD>/voices.json`:
   ```json
   {"model": "<voice.model>", "voices": [{"name": "<name>", "playerId": "<id>", "character": "<character>", "embedding": [...]}]}
   ```
   Skip the file if no player has a voice yet. The number of speakers is usually the DM plus
   the players present; ask if guests joined or someone was missing.

4. **Transcribe.** It runs at about 8.5× real time on 4 CPU cores (a 4-hour session takes
   about 30 minutes and up to 4.2 GB of memory), so start it with `run_in_background: true` and
   wait for it to finish:
   ```bash
   .scribe-work/venv/bin/python scribe/pipeline/scribe.py transcribe '<audio or Craig zip>' \
     --speakers <N> --voices .scribe-work/<YYYYMMDD>/voices.json --out .scribe-work/<YYYYMMDD>/out
   ```
   - Craig zip or folder of tracks: the same command; `--speakers` is not needed.
   - Not English: add `--asr parakeet-v3` (25 European languages).
   - Leave out `--voices` when there is no voices.json.
   - It needs about 4.5 GB of free memory for 4 hours of audio. If the machine has less, tell the user.
   The log ends with one line per speaker (`S1: … -> Morgan (voice match 0.97)`). A
   "close call" is fine: the DM confirms it in the app.

5. **Pack** the transcript into the app's documents:
   ```bash
   .scribe-work/venv/bin/python scribe/pipeline/scribe.py pack .scribe-work/<YYYYMMDD>/out/transcript.json \
     --campaign <cid> --number <n> --date <YYYY-MM-DD> --out .scribe-work/<YYYYMMDD>/pack
   ```
   It writes the documents and `batches.json`: a list of upload batches, chunks first and the
   session document last.

6. **Upload** each batch, in order, with `db_write_files` on the slug above: pass the batch's
   entries (`op`, `path`, `file_path`) as `files`, and an `idempotencyKey` such as
   `scribe-<session id>-<batch number>`. One call at a time; wait 2 seconds between calls.
   A whole session is usually one call.

7. **Check and hand over.** `db_get` the session document to confirm it is there, then tell
   the user, briefly: open Session Scribe, pick the session, confirm names in **Who's who**
   (voices they name are remembered for next time), then press **Write the recap with Claude**
   and review the proposed lore changes. To hear moments again, **Listen along** on the session
   plays the recording from any timestamp: it needs the file on their computer (the one they
   recorded, under the same name; in the desktop app, in their recordings folder).
   - Craig recording: the log names `<name> - mix.m4a` in the out folder, all tracks mixed into
     one file for listening along. If this session runs in the cloud, send that file to the user
     (it is small: about 30 MB per hour) and tell them to keep it with their recordings.

8. **Clean up**: delete the downloaded audio in `.scribe-work/` unless the user wants it kept
   (after sending a Craig mix file, if there is one).
   Never commit anything from `.scribe-work/`.
