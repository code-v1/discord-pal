# Discord Pal

Pal is a voice-first Discord friend built for Fly.io Hacksgiving. The bot and its persistent memory live on a Fly Sprite, and a scoped OpenRouter Sprites connector powers speech recognition, dialogue, web lookup, and voice synthesis.

[Watch the 39-second demo](demo/discord-pal-demo.mp4). Three scripted voice prompts go through Pal’s live Sprite pipeline to demonstrate “Hey Pal” activation, web search with sources, and Unhinged dialogue.

## Discord voice friend

Pal joins a regular voice channel on request and talks back over Discord. By default, Scribe transcribes the turn, Llama 3.3 70B writes the reply, and Fish Audio Drama 3 streams the speech through the OpenRouter connector using the Adrian voice. Set `PAL_DISCORD_FISH_VOICE` to another Fish Audio voice ID, or `PAL_DISCORD_REPLY_MODEL` to try another writer. Group calls transcribe each opted-in speaker separately before Pal decides when to answer. Set `PAL_VOICE_MODE=direct` to stream GPT Audio Mini replies, or `PAL_VOICE_MODE=cascade` for Claude Haiku and ElevenLabs. The voice service runs on the Sprite with its own persisted memory.

- **`/pal join`** joins your current channel. Say **“Hey Pal, leave the call”** or use **`/pal leave`** to disconnect. Pal also leaves when you move away.
- Start every spoken request and follow-up with **“Hey Pal”**. In a group, friends first run **`/pal opt-in`**. **`/pal opt-out`** stops Pal listening to that person.
- **`/pal voices`** browses Fish Audio’s live catalog. Add **`name`** to search or **`page`** to see more results. Use the links to hear previews, or say **“Hey Pal, find a Sarah voice”** to hear some matches. The person who starts the call can pick a voice from the menu or say **“Hey Pal, use the Sarah voice.”** Pal saves the choice for future calls. Pick **Default voice** to restore the configured voice.
- Ask **“Hey Pal, can you tell me what’s new in theaters this weekend?”**, **“Hey Pal, find me a pizza place in Austin”**, or **“Hey Pal, look up when the next Steam sale starts.”** Pal searches for public information and reads a short answer aloud. **`/pal sources`** gives you the links privately while you’re in the call. Pal sends the new question with the current date to OpenRouter web search. Personal memory and previous turns stay out of the lookup request. Set `PAL_DISCORD_TIME_ZONE` to override the default of `America/Chicago`.
- **`/pal vibe style:Short, dry banter`** adjusts how Pal talks with you one-on-one. It keeps a bounded recent conversation and learns preferences and ongoing topics from what you explicitly share. **`/pal forget confirm:True`** clears the app's private memory.
- **`/pal mode`** shows the current dialogue mode. **`/pal mode style:Unhinged`** uses GPT-4.1 mini for absurd banter in solo and group calls. The setting carries over between calls. Use **`/pal mode style:Normal`** to switch back.

Discord input is buffered in memory for each turn. Only opted-in speakers are transcribed. Private one-on-one text memory is stored under `artifacts/discord-memory/` on the Sprite. Group context stays in memory for that call and does not use private conversation history. Discord voice receive behavior is provided by `@discordjs/voice` and needs a live smoke test when changing library versions.

### Deployment

Install the private Discord app on each server where you want to use it, with `bot` and `applications.commands`, plus View Channel, Connect, and Speak. Pal registers `/pal` when it joins a server and serves one active voice call at a time. The authenticated Sprite URL collects the bot token on first setup and stores it at `~/.config/discord-pal/voice.env`. It also has a **Keep Pal online for 30 minutes** button for waking the Discord service between calls. Pal holds the Sprite awake during an active call. Keep the Sprite URL restricted to authenticated organization members. The service infers the app owner by default and serves all installed servers. Set `DISCORD_OWNER_ID` to override the owner or `DISCORD_GUILD_ID` to limit Pal to a single server. The bot token goes to the Discord gateway. The separate **OpenRouter** connector handles the voice models.

Run `npm run discord -- --doctor` to check the audio and DAVE libraries. The voice service was developed for Node 24 on the Sprite. For local development, create an ignored `.env.discord` with the Discord token and optionally set `PAL_TRANSPORT=direct` and `OPENROUTER_API_KEY`. This boots a live bot when you run `npm run discord`.

## Recorded gameplay experiment

A recorded-gameplay experiment for Fly.io Hacksgiving. Give it a normal video file; get an MP4 with occasional spoken reactions at the corresponding moments, original game audio underneath, and an auditable decision log. No annotations or event feed are required for a real run.

The replay path is **timestamped frames → Gemini observations → deterministic silence rules → Jev typed speak/quiet judgment → Haiku (or Gemini) → ElevenLabs speech → mixed replay**, all billed through **one OpenRouter account**. Separate native providers remain available with `PAL_BACKEND=native`.

## WARDOGS roadmap

### OBS live camera trial

The OBS trial reads OBS Virtual Camera in a local browser page. **Sprite only** is the default. It checks the heart HUD, explicit downed and redeploy prompts, return to play, the gold HZ distance marker, and centered kill-confirmation and assist banners. A distance read requires visible HZ letters and a meter value plus two compatible readings. Combat banners need two readable observations, and a lingering or shrinking stack stays quiet. Unreadable fields remain unknown. Jev, Haiku and ElevenLabs handle decision, dialogue and speech through the existing connector. Decision History includes the Sprite HUD check count even on a quiet run. Watching stops after five minutes and reactions older than twelve seconds are discarded.

Choose **Gemini + Sprite HUD** or **Original Gemini comparison** to add full-scene analysis for cues such as scores, contacts and Hot Zone presence. Those modes switch to Sprite-only HUD checks after 30 cloud frames and continue for the rest of the trial. Cloud analysis removes its temporary images when each request finishes. The prerecorded replay still uses its existing pipeline.

The downed HUD is corroborated by the paired **Give Up** and **Call for Help** prompts. Pal can suggest the on-screen Call for Help option once or make a brief revive joke. It can reference the total bribe when two reads agree. Blue heartbeat circles on the minimap mark downed teammates. A dollar amount beside one is that teammate's revive bribe. Sprite-only speech uses the paired prompts for the player's own downed state. Teammate callouts still need a reliable minimap icon read. Other live guidance and shoutouts use the selected event and visible evidence.

During an OBS trial, click **Talk to Pal**, allow microphone access, then click **Send voice message** when done. Each message records at most twelve seconds. You can also type a message and hear the reply. Whisper transcribes the recording through the existing OpenRouter connector, Haiku answers using recent turns and verified game cues, and ElevenLabs voices the reply. The receiver keeps a short conversation in memory for the trial. Decision History continues to record gameplay reactions.

Confirmed Sprite HUD events can go straight to dialogue and voice. The cooldown still spaces reactions. After a lull, Pal can make a short check-in from a verified health or Hot Zone reading.

Select your team color in the capture page to enable nearby red minimap contact comments for blue or green. Unknown and red selections suppress those contact callouts. Contacts require evidence of red pips close to the player arrow on two consecutive readings; exact range and world direction remain unknown. Redeploy and return-to-play transitions are tracked separately. Hot Zone presence can use explicit status text or a corroborated active `CONTROL ZONE PRESENCE` indicator, while the green FOB outline stays excluded. Corroborated distance updates are eligible every thirty seconds as well as at milestones. These visual interpretations still need live accuracy checks across sessions.

For eligible live events, Jev's decision and Haiku's draft run concurrently. Quiet decisions discard the draft before speech synthesis. This can add a short writing request for an event that stays quiet, in exchange for removing a serial round trip from spoken reactions. The capture page displays preparation, vision, judgment, writing, and synthesis times. The next frame is sent immediately after vision finishes; actual sampling speed depends on inference time. Timers use local elapsed time on each device, avoiding PC/Sprite clock differences.

The browser requests asynchronous reactions using `X-Async-Reaction: 1`. Cloud frame requests return after vision and state tracking while judgment, writing, and synthesis continue separately. The browser holds a request open for completed speech and starts playback as soon as audio arrives. It measures capture to playback using its own clock. Stop and life-state changes invalidate pending speech, and stale audio is discarded. The synchronous HTTP mode remains available for diagnostics.

The Sprite also checks the lower HUD on a separate capture loop targeting 400 ms between frames. Two fresh reads of a large health drop or an explicit life-state transition can send an event straight to Jev and Haiku while Gemini continues watching the match. Heart bar values are approximate unless matching health digits support them. The decision history labels these events `sprite-hud` and shows their local processing time. To benchmark the same detector on a recording, run `node scripts/benchmark-live-hud.js "artifacts/shotty example.mp4" 2`. The three available recordings cover four large health drops. Respawn transitions have controlled test coverage and still need a live example.

The Gemini comparison uses a compact response and a targeted crop sheet containing minimap, centered kill confirmation, player status and scores, plus a 960-pixel overview. It expands the abbreviated response back into the existing observation representation. The capture page requests up to 1080p from OBS to preserve HUD digits before cropping. Choose **Original Gemini comparison** to use the prior prompt and images. A paired check on three recorded moments measured mean vision time of 3.81 s for the original and 2.93 s for compact, with matching kill/health/armor/bandage results on those frames. This small check does not establish accuracy on other events.

The independent `/hud` path runs Tesseract OCR and red-component detection on the Sprite CPU, without an AI-provider request. The browser requests it roughly every 750 ms after the previous local read finishes. Numeric OCR requires the helmet/armor/heart layout, per-number confidence, and two agreeing reads. Unreadable fields remain unknown. Minimap components are candidates for Gemini to verify; they do not independently establish enemies, exact ranges or bearings. Recent confirmed OCR values feed Gemini as fallible hints and appear in the page between vision results. OCR took 158–215 ms on the Sprite benchmark, correctly reading some frames and declining others. Model validation still gates spoken gameplay claims. OCR language data is downloaded and cached at startup under `node_modules/.cache/pal-ocr`.

Open **Decision history** beneath the reactions to inspect or download a trial. The receiver keeps the latest ten trials in `artifacts/live-history.json` on the Sprite. A row includes the observation, selected candidate, timings, Jev decision when called, outcome, and any browser playback report. A line can be generated before the browser receives or plays it. The matching delivery status shows where it stopped. History retains only diagnostic text and structured readings, with no images or audio.

The `pal-obs-trial` service runs the receiver inside the configured Sprite and brings it back when the Sprite wakes. If the local tunnel is closed, run this from the project on Windows:

```powershell
& .\.tools\sprites\bin\sprite.exe proxy -o e-t -s discord-pal-replay 4187
```

Open `http://localhost:4187`. Start OBS Virtual Camera, choose the game's source in its output settings, then use **Find OBS camera**, **Connect preview**, and **Start watching**. Camera enumeration may ask for browser camera permission. Inspect the preview before starting. **Stop** releases the camera and cancels pending playback. Reconnect the preview to watch again, or reload after reaching the frame cap. The local Sprite CLI tunnel authenticates access, and the receiver binds only to loopback on the Sprite. It is intended for a single local trial.

### Live Discord phase plan

The next milestone is a bot that joins one Discord voice channel, observes one player's live gameplay, and speaks timely, entertaining reactions. Recorded clips remain regression inputs for recognition, tone, and timing experiments.

1. **Verify transport before building the live loop.** Create the Discord application and use `discord.js` with `@discordjs/voice` to join a private test channel and play one generated line from the Sprite. Verify UDP connectivity, DAVE support, reconnection, and the runtime version required by the selected library release. Discord's documented bot voice support establishes audio transport. Direct Go Live video ingestion remains an unresolved dependency until a supported bot flow is demonstrated. [Discord voice documentation](https://docs.discord.com/developers/topics/voice-connections) and [voice library documentation](https://discord.js.org/docs/packages/voice/main).
2. **Choose the live visual input.** Proposed first implementation uses a small local browser capture page. The player selects the game window, pairs with the Sprite session, and explicitly starts or stops sending frames. Start with one image per second and a small recent-frame buffer. Capture acquisition can run faster locally for later short combat bursts. The player can screenshare the same game in Discord. This proposal needs agreement because the visual input comes from the capture page. Direct Discord screenshare ingestion remains a separate investigation.
3. **Reuse the existing interpretation stages.** Keep Node.js, the Fly Sprite, the scoped OpenRouter connector, Gemini vision, Jev typed decisions, Haiku writing, and ElevenLabs voice. Extract a shared event-processing function from the offline loop. Feed it either recorded frames paced in real time or live capture frames. Keep timestamped HUD readings, elimination deduplication, recent events, and the full session's recent spoken lines. Reset state on session or match changes.
4. **Schedule for the present moment.** Hold only the latest pending frame while inference runs. Use monotonic capture times, sequence numbers, a bounded event queue, and a final freshness check before voice playback. Cancel pending lines on disconnect, pause, scene change, or a superseding event. Start with five-second minimum spacing and one spoken line at a time. Prioritize a new multikill, major damage, or a clear close call over routine score and zone information. Make chatter and comic intensity separate controls. Measure capture-to-first-audible-speech latency. A provisional target is under five seconds for most combat reactions, subject to measured provider latency. Drop combat reactions older than six seconds initially and tune from tests.
5. **Controls and access.** Provide `/pal join`, `/pal pause`, `/pal resume`, `/pal leave`, and a chatter setting. Pair capture to the invoking player and channel with a short-lived session credential. Keep the bot token in secure runtime configuration and provider credentials in the connector. Show capture and connection status. Start with View Channel, Connect, Speak, and application-command permissions. Save timing and event logs for tests, with frame retention explicitly enabled when needed.
6. **Acceptance sequence.** First run a recording at real-time speed through the live scheduler and Discord output. Then play WARDOGS for ten minutes with live capture, followed by a thirty-minute stability session. Record missed events, unsupported claims, repeated jokes, unwanted interruptions, discarded stale lines, provider usage, and median/p95 audible latency. Verify pause/leave stop playback and disconnect/reconnect never replays old reactions. Test close calls and rapid kill stacks against held-out clips as well as live play.

The first deliverable is live gameplay reactions in a Discord channel. Addressed conversation follows with voice activity detection, speaker attribution, transcription, conversational memory, and interruption handling. Discord audio receive stability and turn-taking need a dedicated spike before promising full conversation. Current replay timing is offline scheduling and does not establish live latency.

1. **Recorded HUD and events.** Node.js and FFmpeg sample MP4 or MKV and send the current image, the previous image, and enlarged current bottom-left and bottom-right HUD crops to Gemini through the existing OpenRouter connector. The same request looks for gameplay events and reads heart, body armor, visible bandage count, score slots, zone control, and a clearly labeled Hot Zone marker. The green minimap outline marks the player team's FOB. Read zone control from the separate `CONTROL` label, distance from a visible `HZ` marker with a meter reading, and Hot Zone position from explicit status text. The `100M` by the rifle ammunition display is weapon zeroing. Unreadable fields stay unknown. The game has three teams and a 100-point win condition. [Official game listing](https://store.steampowered.com/app/1867240/WARDOGS/)
2. **Track state before speaking.** JavaScript compares HUD readings and logs damage, critical health, depleted armor, close impacts, healing, distinct elimination notifications, score progression and milestones, Control Zone changes, and Hot Zone distance milestones. Score and control changes use consecutive matching reads. Hot Zone distances use two nearby readings, and both must be on the far side of a milestone before a crossing can trigger a reaction. The default recap interval is two minutes. Jev decides when a candidate is worth saying, the cooldown and reaction cap keep the replay sparse, and Haiku can use reliable HUD numbers in a relevant line. ElevenLabs renders speech for the mixed replay. Review `hud.json` even when a read never becomes a spoken reaction.
3. **Validate across recordings.** Collect short examples of critical health, an armor break, repeated close impacts, distance marker approaches, and all three score colors before measuring accuracy. Start with one frame per second for short clips and sample more densely in short windows around suspected events if brief cues are missed. Add region-specific OCR or color analysis only for fields the current model repeatedly misreads. Scores use color-slot names until the team mapping is verified on the recording. A lower-right shield percentage of zero is depletion. Missing armor or bandage information remains unknown.
4. **Magazine fullness later.** Separate rifles with individual ammunition readouts from magazine-fed weapons. For magazine-fed weapons, start with full, above half, around half, below half, empty, and unknown. Validate reload transitions and suppress repeated low-ammo comments before enabling speech. Persistent match history and live Discord voice follow the recorded tests. Discord capture and transport stay separate from the OpenRouter interpretation and speech stages, so measured recovery, recognition, and speech times can be evaluated before committing to a real-time design.

Use `--sample 1` for a short clip with fast changes. `--sample 0.2` or `--sample 0.1` can inspect a short excerpt at five or ten frames per second within the 120-frame cap. `--score-every 30` asks Jev to consider a recap sooner in a demo. Use `--cooldown` and `--max-reactions` to set how often generated speech is allowed.

For a livelier replay, use `--cooldown 5 --max-reactions 10`. The writer now uses an animated friend tone with playful exaggeration grounded in visible events. Jev favors fresh developments while the scheduler prevents overlapping speech. Growing centered kill-confirmation skull stacks can produce new elimination events while earlier notifications remain on screen. Missing or ambiguous stack counts stay unknown. A shrinking stack alone does not establish a new elimination.

## Current connected setup — November 27, 2026

The official Sprite CLI is installed and checksum-verified locally at `.tools/sprites/bin/sprite.exe`. The authenticated organization is **`e-t`** (the Fly CLI's `personal` alias does not work as a Sprite organization slug). A dedicated **`discord-pal-replay`** Sprite has been created, with Node 24. The local `.sprite` selection is ignored by git.

The project and WARDOGS recording are on the Sprite at `/home/sprite/discord-pal`. The uploaded video SHA-256 matches the local recording. The scoped install-script approval for `ffmpeg-static@5.3.0` is recorded in `package.json`.

The `discord-pal-openrouter` Custom API connector has successfully routed all four stages. The first automatic replay is in `artifacts/wardogs-openrouter/`. The expanded HUD replay, the timestamped HUD log, and separate score and bandage audio samples are in `artifacts/wardogs-hud/`.

## One-account OpenRouter setup

Create an API key in your existing [OpenRouter account](https://openrouter.ai/settings/keys), using its existing credit balance. In the [e-t connector dashboard](https://fly.io/dashboard/e-t/sprites/connectors/new), create one **Custom API** connector:

- Name: `discord-pal-openrouter`
- Base URL: `https://openrouter.ai` (without `/api`)
- Authentication: `Authorization` header, prefix `Bearer`; token is your OpenRouter key.
- Access: Allow all sprites **off**, name prefix `discord-pal-replay`.
- Endpoint allowlist: `/api/v1/chat/completions`, `/api/v1/systemone`, `/api/v1/audio/speech`, `/api/v1/audio/transcriptions`.

Custom API provides the three distinct HTTP surfaces required by this pipeline. Discovery also supports the native **OpenRouter** connector if its gateway forwards all three paths. If both matching connections exist, discovery asks you to choose rather than silently selecting a billing credential. Use **your own key**, not Sprites-managed OpenRouter credits, to spend the existing OpenRouter balance. Do not paste keys into chat or copy provider credentials to the Sprite.

Defaults, verified against OpenRouter's current documentation/public catalogs:

- Vision: `google/gemini-3.8-flash`, with timestamped images and JSON-schema output.
- Typed judgment: `typesafe/jev-1.14` through `/api/v1/systemone`, preserving Choice probabilities/confidence.
- Dialogue: `anthropic/claude-haiku-5.5`; `--writer gemini` remains a comparison option.
- Speech: `elevenlabs/eleven-flash-v2.5`, voice `george`, MP3. Inworld TTS-2 Flash is absent from the public OpenRouter speech catalog, so the user selected an OpenRouter-listed voice instead. This does not establish listening quality or account-specific model access.

For the normal CLI, copy `.env.example` to `.env` and set only `OPENROUTER_GATEWAY_URL` to the exact connector base URL. The connected runner below discovers it automatically. `PAL_BACKEND=openrouter` is the default, and `OPENROUTER_VOICE`/`OPENROUTER_TTS_MODEL` are configurable.

Run the connected replay with fresh visual observations, Haiku dialogue, and ElevenLabs audio:

```powershell
.\.tools\sprites\bin\sprite.exe exec -o e-t -s discord-pal-replay --dir /home/sprite/discord-pal -- node scripts/connected-replay.js --input media/wardogs.mp4 --duration 45 --sample 1 --max-reactions 1 --out artifacts/wardogs-connected
```

The runner refuses fixture mode and cached observations. Its smoke checks are recorded separately and never feed their test observations/lines into the acceptance run. It saves `artifacts/connector-check-*/report.json` with separate statuses for **VISION**, **JUDGMENT**, **DIALOGUE**, and **SPEECH**. Missing or ambiguous connections produce a setup report and exit code 2, without a simulated replay. In OpenRouter mode no native Google, TypeSafe, Anthropic or Inworld connector is required. Manifests record both physical OpenRouter request counts and per-stage call counts.

The connected replay chooses candidates and speaking times from sampled footage, with a general 0.35-second offline scheduling offset after each detected sample. `--sample 1` is a general choice for short combat clips; no timestamp or line from the manual preview is supplied. The visual prompt now explicitly recognizes **player-attributed elimination confirmations**, while rejecting unrelated kill-feed entries, recoil alone and unsupported headshot/distance claims. Dialogue is prompted to react briefly without reading HUD labels, money values, or forcing humor.

To upload subsequent project changes from Windows, use the contained helper:

```powershell
& ./scripts/upload-sprite.ps1 -InputPath 'artifacts/snipe example.mp4'
```

It uses exact remote file paths with `--parents`, which avoids rc48's Windows issue when pushing to an existing remote directory. The original clip and manual preview remain intact locally. The recording is uploaded as `/home/sprite/discord-pal/media/wardogs.mp4`.

## Try the verified fixture

Requires Node.js 22 or newer. FFmpeg/ffprobe are installed as package dependencies; system binaries can be supplied through `FFMPEG_PATH` and `FFPROBE_PATH`.

```powershell
npm ci
npm run demo
npm test
```

`demo` prints the absolute path to `artifacts/demo-*/replay/replay.mp4`. Open that file in a media player. You will hear two local synthetic speech lines over a quiet tone, starting at **4.35s** and **24.35s**, next to REDEPLOY and VICTORY fixture screens. The video labels itself SYNTHETIC FIXTURE throughout.

This is a controlled integration test: fixture observations, Jev responses, and dialogue are canned; voice recordings were generated with local Windows SAPI. The normal CLI and production HTTP adapters execute with an injected fetch implementation. **It does not test WARDOGS recognition, provider connectivity, Inworld voice quality, or Sprite execution.** No network calls or credentials are used by the fixture. Fixture audio is intentionally retained in `test/fixtures/` so the demo works on Linux too.

## Run your recording

1. Run `Copy-Item .env.example .env` and fill in the configuration below. The CLI loads `.env` automatically.
2. Select a short excerpt with something visible such as a redeploy or end-of-round screen.
3. Run:

```powershell
node src/cli.js --doctor
node src/cli.js --input "C:\Recordings\WARDOGS.mp4" --start 120 --duration 60 --out artifacts/wardogs-haiku
```

Defaults: one frame every four seconds, 20-second reaction cooldown, at most three spoken reactions per run. Options include `--sample 2`, `--cooldown 15`, `--max-reactions 2`, and `--writer gemini`. The excerpt is limited to five minutes, 120 frames, and ten reactions; start with 30–60 seconds. A default 60-second run makes at most 15 vision calls, 15 candidate judgments, three writer calls, and three speech calls. It can correctly produce zero reactions. No automatic retries are made, including after billed failures. A fresh output directory is required for every run.

Artifacts:

- `replay.mp4`: playback proof, speech mixed over game audio at 65% volume; no original audio is required.
- `clip.mp4`: the excerpt without reactions.
- `reaction-*.mp3` and `reactions.srt`: individual voice clips and matching captions.
- `frames/*.jpg`: the sampled evidence, relative to the excerpt.
- `manifest.json`: source timestamps, each silence reason, typed Jev choices/probabilities, reaction lines, call counts, models, voice, and per-stage processing times. Failed runs have `status: failed` when processing has begun.
- `observations.json`: reusable visual observations tied to a SHA-256 hash of the exact processed excerpt and sampling interval.
- `hud.json`: timestamped HUD reads, derived events, and a confirmed elimination count. `hud-frames/` holds the enlarged evidence used for fresh reads.

For a Gemini writing audition from the **same observations**, keep the video, start, duration and sample interval identical:

```powershell
node src/cli.js --input "C:\Recordings\WARDOGS.mp4" --start 120 --duration 60 --writer gemini --observations artifacts/wardogs-haiku/observations.json --out artifacts/wardogs-gemini
```

This skips Gemini vision calls and uses Gemini as the sole dialogue writer. Jev is called again with the new recent dialogue history; its decisions can differ between auditions. Compare the two MP4s at the same source moments. `.env` is ignored by git, and provider credentials/HTTP response bodies are never saved or logged. Replay artifacts contain your footage and model-derived text, so keep the output folder private unless you choose to share it.

## Optional native provider configuration

This section applies only to `PAL_BACKEND=native`, the earlier separate-account configuration. The default OpenRouter setup above needs one connector instead.

Create or select a Sprite named, for example, `discord-pal-replay`. In your Fly organization, open **Sprites → Connectors** and configure these connections. Grant access only to that Sprite using its name prefix or labels; turn off Allow all sprites. Set endpoint allowlists with the [Connectors API](https://docs.fly.io/sprites/api/connectors/list-connectors).

- **Google Gemini native connector**: your Gemini API key; permit `/v1beta/models/*` for generation. Set `GEMINI_GATEWAY_URL` to the exact gateway base URL from the connector detail page. The app defaults to `gemini-3.8-flash`, configurable through `GEMINI_MODEL`.
- **TypeSafeAI native connector**: your TypeSafe key; permit `/v1/systemone`. Set `JEV_GATEWAY_URL`. The model defaults to `jev-latest`. It receives text observations and recent state and returns a real typed `choice` with `speak`/`quiet`, confidence, and probabilities. No experimental image header is needed.
- **Anthropic native connector**: your Anthropic key; permit `/v1/messages`. Set `ANTHROPIC_GATEWAY_URL`. Dialogue defaults to `claude-haiku-5-5`, configurable through `ANTHROPIC_MODEL`. This connection is optional when `--writer gemini` is selected.
- **Custom API for Inworld**: base URL `https://api.inworld.ai`; inject the token in the `Authorization` header with prefix **`Basic`** (the gateway adds the separating space). Store the Portal's already-Base64 API key as the token; do not encode it again. Permit only `/tts/v1/voice`. Set `INWORLD_GATEWAY_URL` to this connector's exact gateway base URL. Set `INWORLD_VOICE_ID` to an actual catalog voice ID (the example uses `Ashley`) or your existing custom voice. Speech explicitly uses **`inworld-tts-2-flash`** with MP3 output through the non-streaming synthesis endpoint.

Gateway base URLs have this shape, without an appended provider endpoint:

```text
https://api.sprites.dev/v1/gateway/<provider>/<connection_id>
```

Copy the actual URLs from the dashboard rather than guessing provider slugs. The client appends the endpoint paths above. It sends **no provider Authorization/API key header in Sprite mode**: Fly authenticates the calling Sprite and injects stored credentials upstream. Local gateway requests will not work simply because `fly` is signed in. From inside the authorized Sprite, `curl -s https://api.sprites.dev/v1/gateway/list` discovers available connections. The dashboard Gateway Playground can verify access before the replay.

The Gemini gateway has an 8 MB body limit and does not forward the Files API. This implementation sends only the current and previous JPEG frames at up to 960px width per request, keeping ordinary gameplay samples well below the limit.

## Run on a Sprite

Install and authenticate the [Sprite CLI](https://docs.fly.io/sprites/cli/installation) first. `sprite login` uses a separate browser authorization from `fly auth`. Then select your authorized Sprite:

```powershell
sprite login
sprite list
sprite use discord-pal-replay
sprite exec -- mkdir -p /home/sprite/discord-pal/media
sprite file push package.json package-lock.json .env /home/sprite/discord-pal/
sprite file push -r src scripts test /home/sprite/discord-pal/
sprite file push "C:\Recordings\WARDOGS.mp4" /home/sprite/discord-pal/media/wardogs.mp4
sprite exec --dir /home/sprite/discord-pal -- npm ci
sprite exec --dir /home/sprite/discord-pal -- node src/cli.js --doctor
sprite exec --dir /home/sprite/discord-pal -- node src/cli.js --input media/wardogs.mp4 --start 120 --duration 60 --out artifacts/wardogs-haiku
sprite file pull -r /home/sprite/discord-pal/artifacts/wardogs-haiku ./sprite-wardogs-haiku
```

Use a gateway-only `.env` for that upload; provider secrets belong in the connectors. Ensure Node 22+ is available (`sprite exec -- node --version`). If needed, first create the dedicated Sprite with `sprite create discord-pal-replay`; creating a Sprite is separate from running this local demo. Once a real replay succeeds there through configured connectors, the project satisfies the two technical Hacksgiving requirements: running on a Sprite and using at least one Sprites connector. The local fixture alone does not establish either requirement.

## Direct local providers

For a local OpenRouter test, set `PAL_TRANSPORT=direct` and `OPENROUTER_API_KEY` in `.env`. All four stages use that single credential. Do not put it on the command line. Gateway settings are ignored in direct mode. To retain the earlier separate-account path, also set `PAL_BACKEND=native` and use the native provider settings described above.

`--doctor` only checks configuration shape; it makes no requests and cannot prove model availability, billing, voice access, or connector policy.

## What this proof measures

Each frame is processed chronologically using only the current/previous frame and past state. Ordinary frames stay quiet. Candidates need at least 0.8 visual confidence, a new event identity, and a clear Jev `speak` decision (probability ≥0.8, confidence ≥0.6). Persistent redeploy/result screens, repeated event keys, overlapping speech and cooldown violations stay quiet. The writer is asked for at most 18 grounded words; malformed or overlong results stop before synthesis. These rules reduce false triggers but cannot guarantee visual or dialogue accuracy.

This is **offline alignment**: speech starts 0.35 seconds after the sampled event timestamp. Saved provider processing times are actual wall-clock durations but are not added to playback delay. Short events between sampled frames can be missed. The result is suitable for checking whether reactions sound grounded against footage; it does not establish live responsiveness. Use held-out WARDOGS footage later to label false triggers, missed events, repeated reactions, tone and voice quality, and detection delay up to the sample interval. Measure full live latency separately when capture and streaming voice exist.

## Verification in this workspace

- `npm run demo` ran the normal CLI on a 32-second generated video: eight observations, two Jev choices, two Haiku fixture lines, two fixture speech clips, and two duplicate suppressions.
- `npm test` passed twelve tests covering HUD transitions, the OpenRouter adapters, gateway discovery, configuration, sampling bounds, silence rules, audio placement, observation reuse, and video without an original audio track. These tests use controlled responses and local test speech.
- The connected HUD replay made fresh OpenRouter calls for the real WARDOGS recording. It identified a confirmed elimination, a health drop from 92 to 53, a shield drop from 95% to 89%, score increases, the Control Zone label, and healing with six bandages shown. The yellow `HZ` marker reads 178–180 m near the end of the clip. The first HUD pass inferred Hot Zone entry from the green FOB outline. Current code requires explicit status text and keeps entry unknown on this recording. Critical health and armor break have controlled tests. The voice samples are separate demonstrations of the recorded HUD readings.

OpenRouter references: [Gemini model](https://openrouter.ai/google/gemini-3.8-flash), [Haiku model](https://openrouter.ai/anthropic/claude-haiku-5.5), [Jev and typed endpoints](https://openrouter.ai/docs/guides/community/jev), [speech API and catalog](https://openrouter.ai/docs/guides/overview/multimodal/tts).

Primary references checked November 27, 2026: [Sprites connectors](https://docs.fly.io/sprites/concepts/connectors), [native connector catalog](https://fly.io/sprites/ecosystem/#connectors), [Sprite CLI](https://docs.fly.io/sprites/cli/commands), [Hacksgiving requirements](https://fly.io/hacksgiving/), [Gemini generation reference](https://ai.google.dev/api/generate-content), [Gemini Flash model](https://aistudio.google.com/docs/models/gemini-3.8-flash), [TypeSafe Choice](https://docs.typesafe.ai/primitives/choice), [Haiku model ID](https://platform.claude.com/docs/en/models/haiku-5-5/migration-guide), [Inworld synthesis](https://docs.inworld.ai/api-reference/ttsAPI/texttospeech/synthesize-speech), [Inworld model IDs](https://docs.inworld.ai/tts/tts-models).
