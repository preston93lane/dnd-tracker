# Session Scribe: plan and research

Goal: a session scribe that works well for one DM first, costs nothing to run, and could
later grow into a product in the space of SessionKeeper, Archivist and GM Assistant.

## Why it is built this way

The budget was zero: no paid APIs and no credits, only free tiers and the Claude and Gemini
subscriptions the DM already has. That rules out the usual design of a server that sends
audio to a paid speech API and then to a paid LLM. The work is split three ways instead:

1. **Ears: local and free.** [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx) runs open
   models on the CPU, with no GPU, account or key:
   - NVIDIA Parakeet TDT 0.6B for speech-to-text;
   - pyannote segmentation 3.0 for who spoke when;
   - NeMo TitaNet for voiceprints;
   - Silero for voice activity.

   There is no usage limit, and recordings never leave the machine.
2. **Brain: Claude, on the DM's own plan.** The app is a Claude artifact. Its `sample`
   capability calls Claude on the viewer's subscription, with no API key. It writes the
   recap, extracts lore changes, guesses speakers, and answers questions.
3. **Memory: the artifact's database.** Campaign data persists across devices. Claude Code
   can write to it directly, which is how the skill uploads transcripts.

### Free speech APIs that were considered and set aside

- **Groq's hosted Whisper (free tier).** 20 requests a minute, 2,000 a day, 7,200 audio
  seconds an hour, 28,800 a day, and files up to 25 MB. It has no speaker labels, so a
  4-hour session would use two hours' worth of quota, need splitting, and still not say who
  spoke. ([Groq speech-to-text docs](https://console.groq.com/docs/speech-to-text),
  [Groq rate limits](https://console.groq.com/docs/rate-limits),
  [comparison](https://dev.to/build996/free-whisper-api-groq-deepgram-assemblyai-compared-562m))
- **Gemini API free tier.** Recent reports put Flash at about 5 requests a minute and 20 a
  day, and Flash-Lite at about 15 a minute and 500 a day. Google no longer publishes the
  numbers, so they can change without notice. The artifact also cannot call outside hosts.
  ([aiplug.work](https://aiplug.work/en/blog/gemini-free-tier-limits),
  [imisofts.com](https://imisofts.com/blog/gemini-api-free-tier-limits/),
  [aifreeapi.com](https://aifreeapi.com/en/posts/google-gemini-api-free-tier))
- **The Gemini app, on the DM's subscription.** It still works as a manual fallback: upload
  the recording, ask for a transcript with speaker names and timestamps, and paste it into
  **Add a session**. Speaker names from it are guesses, and long recordings may need
  splitting.
- **Whisper models run locally** (faster-whisper small.en, distil-large-v3, large-v3-turbo).
  They were 2–7× slower than Parakeet on CPU and no more accurate on the test sessions.

## Where it stands against the paid tools

| | SessionKeeper | Archivist | GM Assistant | Session Scribe today |
|---|---|---|---|---|
| Price | $3.99–$39.99/mo, unlimited sessions | $10–60/mo, session quotas | credits, 60 per audio hour | free |
| Recording | Discord bot, mobile and web recorder, upload | Discord, Foundry, Roll20, upload | upload | phone file, Craig (Discord), Drive/Dropbox link, any transcript |
| Speaker identification | voice identification | voice profiles | — | voiceprints learned per player; close calls flagged |
| Recap and insights | recaps, Story Insights, feedback | Key Moments, Cast Analysis | recaps, scene outlines, memorable moments | recap, "previously on", beats, highlights, spotlight and pacing |
| Awards | achievements | Hero Awards | — | an award for each player |
| Living wiki | Living Wiki | Compendium, Timeline, Quest Log, Character Arcs | NPCs, locations, items | Codex with per-entry history and statuses, attitudes, levels, holders, quests |
| Updating notes from play | automatic | review, edit, approve | Smart Edit (fix once, fixed everywhere) | DM callouts sealed and proposed; apply, edit, dismiss, undo; misheard-name fixes |
| Q&A over the campaign | — | Ask Archivist | — | Ask, with session references |
| Notes in and out | — | Obsidian import, MCP | — | Obsidian vault export; Claude imports notes |
| Extras | portraits, podcast-style analysis, DM and player emails, 13 languages | WikiLinks | — | 25 European languages (`--asr parakeet-v3`) |

Sources: [sessionkeeper.ai/pricing](https://www.sessionkeeper.ai/pricing),
[myarchivist.ai](https://www.myarchivist.ai), [gmassistant.app](https://gmassistant.app/).
lorefy.ai did not resolve when checked.

What sets this one apart: **DM callouts as the source of truth.** The scribe listens for
rulings you say out loud and puts them first in the review queue, marked with a seal. Every
codex change links back to the moment it was said.

## Roadmap

Do these first, while it is just one table:

1. Run it on real sessions, and tune the speaker count and thresholds on real audio. A real
   phone recording with cross-talk is the test that matters.
2. Hands-free intake: a scheduled Claude Code task that checks a Dropbox or Drive folder after
   game night, transcribes any new recording, and uploads it. It is free on the same plan.
3. Player view: done. A spoiler-free party copy behind database rules, player Ask, private notes
   and journal entries (see the README). Next: notes that sync for Viewers too, which needs the
   platform to let Viewers write their own space.
4. Vault sync: done. Notes import as entries, changed notes are read again, and each linked
   note gets a "From the table" block (desktop app). Next: write the block on a schedule from
   Claude Code too, for DMs who stay in the browser.
5. Codex views: a timeline, a quest log, and character arcs. The data is already in each
   entry's history.
6. Recap email drafts to players, through the Gmail connector, from Claude Code.

Before selling it:

- **Transcription cost at scale.** Hosting transcription for others is the only real running
  cost. There are three ways to keep it low:
  - keep it on the customer's machine, in a desktop app wrapping the same pipeline, so the
    marginal cost stays at zero;
  - run Parakeet on rented GPUs, where it is many times faster than real time;
  - use a hosted speech API that includes diarization.
- **LLM cost.** The artifact's `sample` calls run on each viewer's own Claude plan. A product
  for people without Claude needs its own API budget, priced per session.
- **Live mode.** Catch callouts during play, not after. The artifact platform's `dictation`
  capability (Chromium only) could listen for "for the record…" in real time.
- **Portraits and maps**, which competitors charge for, would need an image model. None is free
  at volume.
