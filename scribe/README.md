# Session Scribe

A free session scribe for tabletop games. Record the session, get a transcript that knows
who spoke, and let Claude write the recap, pull out highlights, and propose changes to your
campaign notes from the moments you call out, such as "the party gains favor with Lady
Seraphine" or "Brother Aldric is now dead". You approve each change, and you can undo it.

It costs nothing to run:

| Part | Runs on | Cost |
|---|---|---|
| Speech-to-text and speaker labels | your computer, or a Claude Code session ([pipeline](pipeline/scribe.py)) | free, open models, no account |
| The app: chronicle, codex, lore changes, Q&A | a Claude artifact ([app](app/)) | free; its database comes with the artifact |
| Recap, insights, lore extraction, Q&A answers | Claude, from inside the app | your existing Claude plan |

**Open the app:** https://claude.ai/artifact/3Vg8y2x8WKc5ZNypvnUSBW (private to you until you share it).

**Working on the app:** the published artifact is what players use, and it can be newer than
[`app/`](app/). Before editing, copy `app.js` and `index.html` from the artifact into `app/`, and
after publishing, commit them here.

## How a session gets in

```
recording ──► pipeline (local, free) ──► transcript.json ──► app ──► Claude writes recap + lore changes ──► you approve ──► codex
  phone mic       voice activity                                Who's who: confirm names
  Craig zip       speech-to-text (Parakeet)                     (voices are remembered)
  Drive/Dropbox   who-spoke-when (pyannote)
                  voiceprints (TitaNet)
```

1. **Record.** A phone in the middle of the table works. If you play on Discord, the free
   [Craig](https://craig.chat) bot records one track per person, so every line is named for
   certain.
   **Around one table, a phone or mic per person is the most reliable.** Everyone records their own
   file, named for them (`Preston.m4a`, `John.m4a`), and you zip the files as `Session 6.zip`. The
   pipeline lines them up by sound (no clap needed), evens out louder and quieter phones, and gives
   each sentence to the person whose mic heard it loudest. A middle mic can go in too, as
   `table.m4a`. If a phone was interrupted, name the pieces `Aaron.m4a` and `Aaron 2.m4a`.
2. **Transcribe**, either way:
   - **Claude Code (nothing to install):** start a Claude Code session on this repository and
     paste the prompt from the app's Table page, with a link to the recording. The
     [`session-scribe` skill](../.claude/skills/session-scribe/SKILL.md) downloads it,
     transcribes it, and puts the session straight into the app.
   - **Your own computer** (Python 3.10+; ffmpeg optional):
     ```bash
     pip install -r scribe/pipeline/requirements.txt
     python scribe/pipeline/scribe.py transcribe session.m4a --speakers 5 --voices voices.json --out out
     ```
     Then open the app, press **Add a session**, and drop in `out/transcript.json`.
   - **Hands-free from a Google Drive folder** (Windows, with Google Drive for desktop): name each
     recording with its session number ("Session 12.m4a", or a Craig zip such as
     "session12 craig.zip") and put it in a Drive folder. Double-click [`pipeline/watch-drive.bat`](pipeline/watch-drive.bat) once: it asks for the folder
     and how many people talk, remembers them (`watch-drive.bat setup` asks again), and checks the
     folder. Then run it from Task Scheduler every night. A folder per session works too: make "Session 12", have everyone upload their own
     recording into it (`Brin.m4a`, `DM.m4a`), and it is transcribed with no zipping. If a late upload
     arrives after that, the next run transcribes the folder again. It skips recordings still syncing (changed in the last
     10 minutes), logs to `Session Scribe log.txt` in the folder, and writes
     `Transcripts/Session 12/transcript.json` next to it. Each recording is transcribed once (delete
     its Transcripts folder to redo it); a failure leaves `error.txt` there. Put `voices.json` in the
     folder to name known players. On other systems:
     `python scribe/pipeline/watch.py "<folder>" --speakers 5 --once` from cron, or without
     `--once` to keep watching.
     `voices.json` comes from the app's Table page once you have named speakers once.
     The first run downloads about 700 MB of models. A 4-hour recording needs about 4.5 GB of free memory.
   - **Already have a transcript?** Paste it into **Add a session**: "Name: line" text,
     `[0:12:03] Name: line`, WebVTT/SRT subtitles, or JSON with speaker segments (Otter,
     Zoom, Discord bots and Gemini all produce one of these).
3. **Who's who.** Match each voice to a player once. The app learns their voiceprints, and
   the pipeline names them by itself next time. When two voices are close, the app pre-selects
   the likely player and flags it for you to confirm.
4. **Write the recap with Claude.** Claude reads the transcript in parts, then writes:
   - a player-facing recap and a "previously on" to read aloud;
   - DM beats with timestamps;
   - highlights, quotes, and an award for each player;
   - open threads and prep ideas for next session;
   - notes on spotlight and pacing.

   It also proposes **lore changes**: statuses, attitudes, levels, who holds an item, quest
   progress, new people, places and facts. Your spoken rulings carry a red seal. Apply them
   one at a time, or all DM callouts at once.

## The app

- **Chronicle**: one chapter per session, with a ribbon showing who spoke when.
- **Session page**, in four tabs:
  - **Recap.**
  - **Transcript**: search it and filter by speaker or callouts. Press **Edit** on a line (or
    the speaker's name) to fix who said it or what was said. You can also give the next lines
    by the same voice to the right person in one go, or split a line where two people were
    merged. Talk time, the ribbon, and quotes in the recap and lore changes follow your fixes.
    **Find & replace** fixes a misheard name everywhere, and Claude suggests those fixes.
  - **Lore changes.**
  - **Insights**: talk time, how the session's time was spent, and scenes.
- **Codex**: characters, NPCs, places, factions, items, quests and lore. Each entry keeps a
  history linking back to the session and moment it came from. Your Obsidian vault can feed
  it (see below), and **Import notes with Claude** turns any other text into entries.
- **Lore changes**: everything waiting for your nod, and recently applied changes with undo.
- **Ask**: questions about the campaign, answered from the codex, recaps and transcripts, with
  session references.
- **Table**: players and their voiceprints, campaign settings, and which Claude model answered last. The session recap runs on Claude Opus 5.5 (medium effort to read the transcript, high to write); every other Claude feature runs on Claude Haiku 5.5, for the DM and players alike, so it uses as little of anyone's Claude plan as possible.
  Exports: an Obsidian vault (.zip), a full backup (.json), and voices.json for the pipeline.

Everything lives in the artifact's database, under `campaigns/<id>/…`. (The sample campaign
from the pipeline's test run has been deleted. To delete any campaign, use **Delete campaign**
on its Table page.)

## Callouts that change numbers

Some rulings are numbers. Say them at the table, ideally after "for the record", and Claude
proposes each one with the recap, on the Lore changes page, for you to apply or undo:

- **Favor**: "plus one favor with Clara", "minus three with the Blackstones". The score is
  kept on the NPC's or faction's entry, from -10 to 10, with a history line for each change.
- **The party's counts**: "the party gains 200 gold", "you spend 50 gold".
- **Clocks**: "the ritual clock moves to 4 of 6". A clock you name at the table that isn't set
  up yet is added when you apply the change.
- **What the party carries**: "you find two healing potions", "Babbo drinks one". Nobody can use
  more than the party has.
- **Notes for next session**: "note for next session: Babbo owes the innkeeper". These are for
  you only, on the Chronicle page, where you tick them off.

The Chronicle shows the party's counts, clocks, gear and your notes. The **Tracks** card on the
Table page renames tracks, adds new ones, sets values by hand, and chooses which tracks players
see. Favor can also be set on each entry. Undo reverses only that one change, and **Apply all**
goes in the order things happened. Players see only the tracks you show them, never your notes.

## Listening along

Press **Listen along** on a session and pick its recording. Every timestamp gets a ▶: it
plays from two seconds before that moment, and the transcript marks the line being heard,
scrolling with it if **Follow along** is on. The recording never leaves your computer.
Nothing is uploaded, and the app doesn't slow down, because a picked file plays straight
from disk. It must be the file that was transcribed: the app warns you when the length doesn't
match. In the desktop app, set a **recordings folder** on the Table page once. Then Listen along
finds each session's file there by name, in any subfolder (`session3.m4a`, or the same name
with another extension). The app reads that file into memory, so a very large one may be faster
to pick. For a Discord (Craig) recording, the pipeline also writes `<name> - mix.m4a`, all
tracks mixed into one file to listen along with.

## Open it as an app on your laptop

Session Scribe is a Claude artifact, so it can be installed as a desktop app. It gets its own
window, dock icon and app-menu entry, and it can read your Obsidian vault on disk. Install it
from the artifact's menu in the Claude desktop app, or with **Install as app** in the page's
header. Nothing moves: it is the same page, database and sharing. Claude still runs on your
plan, and it is still free.

Reading your files needs the app's full-access permission. Claude allows that only for an
artifact that nobody outside your organization has written to, so invite players as Viewers,
not Editors.

## Your Obsidian vault

Connect your vault on the Table page, so sessions build on your lore instead of starting from
scratch.

- **Import**: each note becomes a codex entry under your name for it. Its type comes from
  frontmatter (`type:`), a tag or its folder (People, Places, Factions…), and Claude can sort
  the rest. Aliases come from `aliases:`. The summary is the first paragraph, and the rest of
  the note is kept as DM notes. Lines in a `> [!spoiler]` (or `> [!secret]`) callout become
  spoilers. Templates, `.obsidian`, attachments and session-note folders are skipped. Notes you
  leave unticked are not asked about again.
- **Players**: imported entries stay hidden from players until they come up at the table, so
  the players' codex is still only what was said in sessions. Frontmatter `players: known`
  shows one from the start.
- **Linking**: a note links to the entry a session made when a name or alias matches. Then the
  entry takes your name for it, and the session's name becomes an alias. For misheard names
  ("Serapine"), **Match session entries to your notes** asks Claude to pair them, and you
  confirm each pair before the entries are merged.
- **Your vault leads**: when a linked note changes, its name, type, aliases, summary, notes and
  spoilers are read again. What the table settled (history, status, attitude, revealed
  spoilers) stays.
- **The table writes back** (desktop app only): each linked note gets a **From the table**
  section at its end, between `<!-- session-scribe:start -->` and
  `<!-- session-scribe:end -->` markers. It holds status, attitude and a line for each session
  moment. Nothing else in your notes is ever written. **Add session finds as notes** creates
  notes for new people and places, but only the ones you tick. They go in your folder for
  that type, or `Session Scribe/<Type>/`.
- **Session notes and backlinks** (desktop app only): each session with a recap gets a note
  with the recap, what happened, highlights, open threads, prep, and who and what came up. It
  goes in your `Sessions` (or `Session Notes`) folder if you have one, else
  `Session Scribe/Sessions/`. If you already have a note named "Session 3", the recap goes at
  its end instead. Names of your notes become `[[links]]` (the first mention in each
  paragraph), and each "From the table" line links to its session note. So Obsidian's
  backlinks show every session an NPC appeared in. You can turn session notes off on the Table
  page.
- **When**: the app syncs when it opens and after you apply lore changes. **Sync now** does it
  on demand. In a browser tab you can still import by picking the vault folder, one way only.

## Sharing with players, without spoilers

Turn on **Share with your players** on the Table page, share sessions from their pages, then
invite players with the artifact's Share menu. Each player signs in with their own Claude
account, and anything they ask Claude runs on their own plan.

- **What players get**: the recaps you share (and their transcripts, unless you turn that
  off), a codex of everyone and everything the party has met with what they learned and when,
  an **Ask** page, and **My notes** for private notes and a one-click journal entry in their
  character's voice. Names in recaps and notes link to the codex. Notes download as Markdown
  or an Obsidian vault.
- **What stays with you**: your summaries and DM notes, entries the party has not met,
  spoilers, prep ideas, beats, insights and voiceprints.
- **Spoilers**: each codex entry has a list of spoilers (a twist, a true name, the next step of
  a plan). After each session Claude checks, in a separate DM-only question, which ones the party
  learned at the table, and proposes lifting the tag as a lore change. You can also lift a tag
  yourself, hide a single fact, or write a summary for players.
- **How it is kept safe**: your records stay under `campaigns/`, which the database rules let
  only you, the owner, read. While sharing is on, your open page copies the party's view to
  `party/`, which every viewer can read. A player's page, and the Claude it asks, read only that
  copy, so there is nothing secret for them to find. **See it as a player** shows you that copy.
- **Viewers or Editors**: invite players as Viewers. Their notes stay in their own browser.
  Editors get notes that follow them to every device, but an Editor can also change the page
  itself, so make someone an Editor only if you would trust them with your notes.

## How well it works

All numbers below come from test recordings with five synthetic voices, echo and background
noise, not from a real table:

| Check | Result |
|---|---|
| Speaking time given to the right person (one mic, 5 voices) | 92% |
| Word error rate | 7.9%, inflated by how numbers are written ("19 plus 4") and by words the synthetic voices slurred |
| Known voices named in a new session | 3 of 4 named correctly; the 4th flagged as a close call (correct guess, for you to confirm) |
| Craig multi-track | every line named correctly (each track is one person) |
| A 4-hour session (the test scene repeated for 3 h 59 m) | right speaker 92% and word error rate 8.7%, steady from the first 20 minutes to the last; all five voices named from their voiceprints |
| Speed and memory, 4 CPU cores | 8.5× faster than real time: the 4-hour session took 28 minutes and at most 4.2 GB of memory |

Real tables are harder: people talk over each other, players do voices, and a phone far
from a quiet player hears little. Craig avoids most of that. Fantasy names are often
misheard. Claude prefers your codex spellings, and the app offers one-click name fixes.

Parakeet was chosen over Whisper models (small.en, distil-large-v3, large-v3-turbo): it is
2–7× faster on CPU and was no worse on these tests. `--asr parakeet-v3` covers 25 European
languages.

## Files

- `app/index.html`, `app/app.js`: the artifact, written in plain JavaScript with no build step.
- `pipeline/scribe.py`: has three commands.
  - `transcribe` turns audio, a Craig zip or a folder of tracks into `transcript.json` and `transcript.md`.
  - `pack` turns `transcript.json` into the app's database documents, plus upload batches.
  - `models` downloads the models ahead of time.
- `../.claude/skills/session-scribe/SKILL.md`: the end-to-end skill for Claude Code.
- `PLAN.md`: research, free-tier limits, competitors, and the roadmap.
