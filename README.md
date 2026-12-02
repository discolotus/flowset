# Flowset

**Flowset** is a local-first app that turns one or more source
playlists into clearly defined output playlists using musical-feature distributions, nested
groups, and scoped sorting—without modifying the originals.

## How organization works

![Top-down Flowset workflow showing twelve analyzed tracks split into low, medium, and high energy playlists, grouped into danceability sections, and sorted by BPM inside each section](docs/assets/playlist-organization-pipeline.png)

This fictional example conserves all 12 tracks while making each operation visible: energy creates
three separate basis playlists, danceability creates contiguous sections inside each playlist,
and BPM sorting happens independently inside every section. The
[editable draw.io source](docs/assets/playlist-organization-pipeline.drawio) is included.

## Demo

![Flowset demo showing fictional source selection, recipe editing, distribution analysis, and ordered playlist previews](docs/assets/sequence-demo.gif)

The demo uses fictional fixture playlists. It changes the energy split from three to four basis
playlists, then shows the destination choices and complete ordered-track preview.

## Core organization workflow

Flowset treats playlist organization as a visible, composable pipeline:

1. **Select inputs:** choose one or multiple source playlists to form a working track pool.
2. **Inspect a distribution:** choose a feature such as energy or danceability and see its
   distribution before deciding how to organize the tracks.
3. **Split into basis playlists:** partition the working pool into levels or bins. Each bin
   becomes a separate proposed output playlist.
4. **Optionally subgroup:** divide the tracks inside each basis playlist into contiguous chunks
   using another feature. Subgrouping retains every track in the same playlist; it creates
   visible sections, not additional output playlists.
5. **Sort at the smallest scope:** choose BPM, key, metadata, or another feature for ordering.
   When subgroups exist, each subgroup is sorted independently so tracks never cross a subgroup
   boundary. Without subgroups, the basis playlist itself is the sort scope.
6. **Preview full track lists:** inspect every proposed playlist and its group boundaries before
   export.

For example, a user can combine two source playlists, split the combined energy distribution
into three basis playlists, subgroup each one into danceability levels, and sort tracks by BPM
inside each danceability group. [ADR 0002](docs/decisions/0002-organization-pipeline-semantics.md)
defines these operation boundaries as product invariants.

## What is working

- React + TypeScript organization workspace with a responsive Tailwind UI
- Multi-playlist input selection and a distribution-first factor-grid, subgroup, and sort workflow
- Full-factorial segmentation across as many as three independently binned parameters
- Proposed-playlist previews with full track lists, visible group boundaries, and a remembered
  comfortable/compact row-density control
- FastAPI service with typed request/response models and OpenAPI docs
- Explicit ReccoBeats and Essentia audio-feature provider choices
- ReccoBeats bulk resolution with partial-coverage reporting and per-track provenance
- Optional, sandboxed Essentia analysis of separately supplied, user-authorized audio
- Metadata-first import of local directories, M3U, and M3U8 files as input playlists
- Persistent, per-playlist Essentia caches that resume partial analysis after reopening and can
  reuse content after a local file is renamed
- Live Essentia progress with current-track timing, whole-run ETA, per-track status, and truthful
  native-DSP versus TensorFlow phase boundaries
- On-demand inline playback of local tracks without preloading the library
- Per-playlist and one-folder batch M3U8 export with no audio-file copying or overwrites
- Native Apple Music batch delivery with a non-mutating dry run and explicit confirmation
- Spotify PKCE connection, reviewed local-to-catalog matching, and create-new playlist delivery
  that is private by default with an explicit public option
- Portable DJ bundles containing ordered M3U8 playlists, Rekordbox XML, and compatibility reports
- Portable MP3-folder export with recipe-ordered folders, track-ordered filenames, normalized
  metadata without MP3 audio re-encoding, and high-quality conversion of other local formats
- Deterministic equal-width binning, scoped sorting, Camelot key ordering, and missing-data retention
- Camelot key conversion, constraint reporting, explicit-track filtering, and demo fixtures
- Unit tests for the API, strategies, frontend helpers, and native export safety boundaries
- CI for web build/type-check/tests, API lint/tests, native Rust tests, a real loopback API-process
  smoke test, and real FFmpeg/FFprobe codec smoke tests

Spotify access and refresh tokens currently live only in the loopback API process, so the user must
connect again after restarting the backend or desktop app. Durable account persistence remains a
later milestone. Fictional demo playlists stay on a separate tab; fixture values are never
relabeled as provider results or sent through an external provider.

## Run locally

Requirements: Node.js 22+, Python 3.12+, and [uv](https://docs.astral.sh/uv/).

```bash
cp .env.example .env
make setup
# Optional: install the pinned Essentia analyzer
make setup-essentia
make dev
```

Then open:

- Web app: <http://localhost:5173>
- API docs: <http://127.0.0.1:8000/docs>

Spotify connection uses Authorization Code with PKCE and only `SPOTIFY_CLIENT_ID`; no client secret
belongs in this local app. In the [Spotify developer dashboard](https://developer.spotify.com/dashboard),
register the browser-development redirect URI exactly as
`http://127.0.0.1:8000/api/v1/spotify/auth/callback`. Development Mode also requires the app owner
to have Spotify Premium and, under Spotify's February 2026 rules, normally allows at most five
authorized users per new app.

Useful checks:

```bash
make test
make lint
make build
# Launch the API as a separate process and exercise recipes and local files over HTTP
make test-api-runtime-smoke
# Real FFmpeg/FFprobe smoke for MP3 export and Rekordbox-compatible conversion
make test-audio-export-smoke
```

## Run as a macOS app

The Tauri 2 desktop shell packages the React build and a PyInstaller-frozen FastAPI/Essentia
sidecar into one local `.app`. The native app owns port `8001`, leaving the browser development
stack on ports `5173` and `8000`. It also exposes a real macOS folder picker; choosing a library
updates the sidecar's authorized music root, and only an explicitly added playlist reads track
files.

The desktop Spotify redirect must be separately registered exactly as
`http://127.0.0.1:8001/api/v1/spotify/auth/callback`. The sidecar sets that value automatically.
The webview delegates authorization to a native command that accepts only the app's complete HTTPS
`accounts.spotify.com/authorize` request: the exact desktop redirect, `response_type=code`, the
known playlist scopes, a client ID with the backend's expected shape, and bounded URL-safe `state`
and S256 challenge values. Duplicate, missing, or unexpected query fields are rejected; the command
is intentionally not a general URL opener. Native shape validation cannot independently identify
the configured client ID, so the exact loopback callback and the sidecar's one-time `state` binding
remain authoritative.

Requirements: Rust 1.88+, Xcode command-line tools, macOS 15.2 or newer, and network access during
the first desktop build so the pinned Essentia runtime and official model artifacts can be
provisioned. Portable MP3 transcoding additionally requires an `ffmpeg` executable with the
`libmp3lame` encoder. The current development Mac uses Homebrew FFmpeg.

```bash
npm run desktop:build
open "src-tauri/target/release/bundle/macos/Flowset.app"
```

`desktop:build` installs the locked TensorFlow-enabled Essentia dependency, provisions all nine
model/metadata artifacts, and bundles them under the app's Resources directory. The installed app
configures the model path automatically and performs no model download at startup or analysis time.

The portable MP3 exporter invokes FFmpeg for both stream-copying existing MP3 audio into a freshly
tagged container and converting supported non-MP3 sources. The current build checks
`FLOWSET_FFMPEG_PATH` (plus the legacy `SEQUENCE_FFMPEG_PATH` and
`PLAYLIST_OPTIMIZER_FFMPEG_PATH` aliases), an app-resource location, the Apple Silicon and Intel
Homebrew locations, and finally the app's `PATH`. The Homebrew preview declares `ffmpeg` as a
formula dependency, but
the `.app` is not self-contained. A future notarized release must select a pinned,
architecture-appropriate FFmpeg distribution and complete its source, checksum, codec-license,
signing, and notarization audit.

### Install the unsigned Homebrew preview

The current Apple-silicon package is an explicitly unsigned, non-commercial preview for macOS 15.2
or newer. It is ad-hoc signed for internal bundle integrity but is not signed by an Apple Developer
ID or notarized. After the Flowset preview release is published:

```bash
brew tap discolotus/tap
brew install --cask playlist-optimizer
```

On first launch, macOS will block the app because Apple Developer Program credentials are not yet
available. Open **System Settings → Privacy & Security**, confirm that the blocked app is Flowset,
and choose **Open Anyway** only after reviewing the public source, release checksum, and
[third-party notices](THIRD_PARTY_NOTICES.md) before opening it. Essentia and the bundled model
files add non-commercial terms to the packaged preview even though this repository's original
source is MIT licensed.

The full [macOS and Homebrew release protocol](docs/macos-homebrew-release.md) documents the CI
checks, clean-install test, tap update, and the remaining Developer ID, hardened-runtime,
notarization, FFmpeg, and commercial-license gates.

The first Apple Music import requests macOS Automation access. Flowset always validates the
complete batch first, creates a uniquely named Music folder, never deletes or replaces an existing
playlist, and reads the resulting Music track IDs back to verify each playlist's order.

PostgreSQL is reserved for the persistence milestone and can be started with
`docker compose up -d postgres`.

## Repository layout

```text
apps/
  api/    FastAPI routes, domain models, strategies, and tests
  web/    React preview experience and visualization components
docs/
  decisions/  Architecture, product-semantics, and platform decisions
  PRD.md      Product requirements
```

The optimizer accepts provider-neutral `Track` objects. Spotify metadata, ReccoBeats catalog
matches, Essentia analysis, or another approved source can all map into the same model. Every
external result keeps its provenance, and missing descriptors remain missing.

## Audio-feature providers

The UI makes the provider choice explicit:

- **ReccoBeats** is the default first test. It looks up catalog features using Spotify track IDs
  or ISRCs, needs no API key, and may return only a subset of a playlist. Unmatched tracks stay in
  the playlist and are reported as unresolved.
- **Essentia** analyzes audio files the user is authorized to provide. Install a compatible
  Essentia Python build with `make setup-essentia`, set `ESSENTIA_AUDIO_ROOT`, and submit only
  relative file paths beneath that root. The app does not obtain or analyze Spotify audio.

Provider discovery and feature resolution are available at
`GET /api/v1/audio-features/providers` and `POST /api/v1/audio-features/resolve`. Feature
resolution happens before recipe preview so repeated split, subgroup, and sort changes do not
repeat external analysis.

The initial ReccoBeats check against the supplied 90-unique-track playlist matched 47 tracks
(52.2%). See the [evaluation](docs/reccobeats-evaluation.md) and
[provider decision](docs/decisions/0003-selectable-audio-feature-providers.md).

Essentia currently returns BPM, key/mode and key strength, normalized native danceability,
integrated LUFS, EBU R128 dynamic range, onset rate, beat strength, dynamic complexity,
spectral-centroid brightness, and spectral flux. All are available as distribution, split,
subgroup, sort, and track-inspection parameters. Native raw scores retain their real units and are
not presented as percentages.

The same controls expose model-backed arousal, valence, aggressiveness, party, and relaxed fields.
The desktop build bundles and activates the complete model set automatically. Browser development
can activate it with `make setup-essentia`, `make setup-essentia-models`, and
`ESSENTIA_MODEL_DIR=apps/api/.models/essentia`. Without a complete, separately licensed model
bundle, those fields remain visibly unavailable. The app does not guess them. Arousal is
energy-adjacent but is never relabeled as Spotify energy. See the
[Essentia feature map](docs/essentia-feature-map.md).

Every TensorFlow inference runs in a fresh, single-use worker process. The API supervises one mood
worker at a time, kills it after its result or after a configurable timeout, and retains the native
BPM, key, danceability, loudness, and spectral descriptors if the model worker fails. This process
boundary prevents Essentia's graph lifecycle state from surviving into the next track. ReccoBeats
is unaffected.

The initial external-library smoke test imported a 13-track M3U without skips and analyzed three full
tracks in 67.9 seconds. See the [Essentia evaluation](docs/essentia-evaluation.md).

### Semantic model setup

The macOS app includes the CLAP, MuQ-MuLan, and MERT runtimes but does not put their roughly 9 GB
of checkpoints in the release archive. In **Semantic Lab**, the one-time **Install local semantic
models** action downloads exact pinned revisions into Flowset's Application Support directory.
MuQ-MuLan and MERT require explicit confirmation of their CC-BY-NC-4.0 restrictions, and MERT
separately requires approval to execute its pinned, checksummed checkpoint code.

Provisioning records a verified manifest only after each backend's required files pass size and
SHA-256 checks. Partial downloads remain unavailable. The installer then runs real generated-audio
inference through CLAP, MuQ-MuLan, and MERT before reporting success; normal inference remains
offline-only and reads only explicitly authorized local tracks. Browser development retains the
operator commands `make setup-semantic-models` and `make test-semantic-models-smoke`.

CLAP, MuQ-MuLan, and MERT audio embeddings use a shared persistent, content-addressed SQLite
cache. `GET /api/v1/semantic/cache` reports its database size, location and embedding counts,
active vector-search engine, and every model/representation/preprocessing/segment-policy space
with creation and last-access timestamps.

Cache deletion is a loopback-only, preview-and-confirm operation at
`POST /api/v1/semantic/cache/prune`. A preview such as
`{"model":"m-a-p/MERT-v1-95M"}` returns the exact affected counts and a confirmation token.
Deleting those rows requires resubmitting the same filters with
`{"dry_run":false,"confirm":true,"confirmation_token":"..."}`. Filters may select backend,
model, representation, preprocessing version, segment policy, `created_before`, or
`last_accessed_before` (timezone-bearing ISO 8601 timestamps). Clearing everything requires the
separate `all_spaces: true` selector. Optional orphan-location cleanup defaults on; `compact: true`
also runs SQLite `VACUUM` after deletion. If the cache changes after preview, confirmation fails
and a new preview is required.

## DJ set discovery and comparisons

Open **DJ sets** to inspect a public YouTube set, identify song candidates, and compare consecutive
passages with the configured local models. The supplied HÖR/Josi Miller link is prefilled as a
starting point. **Read public tracklist** retrieves only metadata. Audio download, external Shazam
fingerprint recognition, and local model inference are separately disclosed controls.

Install `yt-dlp`, `ffmpeg`, and `ffprobe` (for example, `brew install yt-dlp ffmpeg` on macOS), then:

```bash
make setup-dj-sets
```

This creates a separate Python 3.12 recognition environment because ShazamIO and CLAP require
different NumPy versions. It does not replace the model runtime. Installed desktop builds can point
`DJ_SET_RECOGNITION_PYTHON` to that environment's absolute `bin/python` path. Existing semantic and
Essentia setup still controls which models are available.

Recently ended streams must finish YouTube's archive processing before download. **Read public
tracklist** checks readiness; **Recheck archive** refreshes it without fetching audio. A complete
local recording bypasses this wait. Downloaded duration must still agree with the advertised set.

Recognition requests run at least five seconds apart. A Shazam rate limit stops the scan and
persists a cooldown across API restarts (the provider's Retry-After, or ten minutes if absent).
Successful responses are cached by exact excerpt content, including no-match responses, so a
repeat scan can reuse work. The cache retains no audio and keeps at most 2,000 results; positive
matches expire after seven days, no-matches after one day. Local models remain usable during a
recognition cooldown with identification turned off.

A timestamped tracklist or a library-relative local recording can be supplied under analysis
settings. Recognition keeps unknown passages, repeated song occurrences, and sample timestamps;
it does not claim exact song boundaries or calibrated confidence. The report includes all Essentia
measurements, CLAP/MuQ-MuLan description scores, MERT/CLAP/MuQ embeddings, and adjacent BPM, Camelot,
scalar-delta, and cosine-similarity comparisons. These describe excerpts of the mixed set, not the
full original tracks, beat alignment, or crossfade quality. Missing models stay unavailable.

Jobs continue across browser navigation. Reports persist under `DJ_SET_CACHE_PATH`, can be reopened,
and can be downloaded as JSON with complete vectors and provenance. Temporary audio is cleaned up
when the job exits; an API restart retains partial results as interrupted. Source playlists remain
untouched. See [ADR 0013](docs/decisions/0013-dj-set-evidence-and-comparison.md).

## Local folders and playlist files

Use **Create playlist** in Library to save the selected tracks in **My playlists**. From there,
inspect and preview tracks, rename or delete a playlist, or open a copy in **Find & curate**.
Save a curated output explicitly from its preview. The Tailnet service stores these lists in its
configured external state directory so browsers on the private site share them.

New imports are queued for background analysis by default. The queue measures the local audio and
warms available model caches while you browse. See **Jobs & results** for progress, or use
**Analyze loaded tracks** for previously imported folders. Turn off **Analyze new imports
automatically** to skip queueing future imports. Interrupted automatic jobs resume when the app
restarts with the same music source available.

The frontend defaults to a local-source workspace when `ESSENTIA_AUDIO_ROOT` is available. It
offers two read-only sourcing methods. Folder playlists expose the chosen library's immediate
subfolders as importable crates. Playlist-file discovery searches the chosen parent and every
nested folder for `.m3u` and `.m3u8` files, then lets the user import only the candidates they want.
Both methods feed the same multi-playlist selector and can be combined before analysis. Imported
tracks retain their local path mapping, so the selected provider can analyze them explicitly from
the same screen. A demo-playlist tab remains available for UI development.

The playlist-file parent must be a common ancestor of both the playlist files and the audio paths
they reference. Discovery returns only root-relative paths, ignores hidden folders and symlinks,
and does not parse or modify playlist contents. `GET /api/v1/local-library/playlists?path=...`
performs this bounded recursive scan; parsing remains deferred until the user adds a candidate.

`POST /api/v1/local-library/import` turns a directory, `.m3u`, or `.m3u8` beneath
`ESSENTIA_AUDIO_ROOT` into an `InputPlaylist`. Import reads tags and duration without running
audio analysis, preserves M3U order, and returns the relative-path map expected by the Essentia
resolver. Unsafe, missing, unsupported, and duplicate entries are reported rather than hidden.
Local-library import and Essentia resolution are restricted to loopback clients. The synchronous
Essentia endpoint accepts at most five tracks per request; the frontend processes an explicitly
started playlist analysis in sequential five-track batches. While it runs, the UI polls a
short-lived loopback progress record and shows the current file, overall and per-track timing,
estimated remaining time, and the two real execution boundaries: combined native decode/DSP and
the isolated TensorFlow mood worker. Every completed batch is atomically
merged into `.sequence/analysis-cache.json` inside the source playlist folder. Re-importing that
folder restores matching measurements immediately, and the frontend analyzes only missing or
changed tracks. The cache stores relative file references, size and modification-time
fingerprints, a SHA-256 content fingerprint for rename recovery, the pinned analysis-profile
version, features, and provenance—never audio bytes or absolute library paths. Metadata matches
remain the instant path; content hashing is only needed for new writes or rename recovery. This
shortcut intentionally cannot detect a content replacement that preserves both size and
modification time. Rename matches write a corrected path entry for later instant restores,
concurrent app instances coordinate cache merges with a filesystem lock, and incomplete TensorFlow
mood results remain retryable instead of being stored under the full-model profile. A cancellable
background-job flow remains the scalability follow-up for large libraries.

Track-row play controls request audio only after the user presses Play. The loopback-only
`GET /api/v1/local-library/audio` route re-resolves each relative path beneath the currently
selected root and supports byte ranges for playback and seeking. Playback stops when its output
playlist disappears, and starting another track stops the previous preview.

This enables two complementary workflows:

1. Use a local folder or playlist file directly in place of a Spotify playlist.
2. Import Spotify metadata, review Spotify-to-local matches, and analyze the confirmed local files.

The first workflow has a backend vertical slice now. Spotify-to-local matching remains a
reviewable next step because DJ edits, remasters, live versions, and extended mixes make
filename-only automatic matching unsafe. See
[ADR 0004](docs/decisions/0004-local-library-inputs.md).

## Spotify catalog matching and delivery

Spotify can receive catalog items, not audio files from the local drive. A local track therefore
must first be matched to a Spotify catalog identity. Flowset prefers an exact ISRC, then reviews
normalized title, artist, duration, and version qualifiers. An ambiguous or unmatched track blocks
confirmation until the user selects a candidate or explicitly excludes that position. Flowset
never makes that choice silently, and local audio bytes are never uploaded.

Connection uses Authorization Code with PKCE, the public client ID, a one-time `state`, and an
S256 code challenge. Tokens and pending PKCE records are currently in memory, so restarting
requires a fresh connection. Importing Spotify playlists as source material is separate follow-up
scope; that reader must use paginated `GET /me/playlists` and
`GET /playlists/{playlist_id}/items`, and can retrieve contents only for eligible owned or
collaborative playlists under the current Development Mode rules.

Spotify export is a reviewed two-step operation. The first step reports every proposed playlist,
ordered catalog match, ambiguity, and omission without changing Spotify. Only a second explicit
confirmation creates new playlists, private by default unless the user explicitly chooses public.
Spotify's Web API cannot create or retrieve playlist
folders, so Flowset preserves output-playlist order with zero-padded names such as
`01 - Low Arousal`, `02 - Medium Arousal`, and so on. It appends catalog URIs to
`POST /playlists/{playlist_id}/items` in canonical preview order, in chunks of no more than 100,
then reads the playlist items back to compare URI order and count. Any rejected or unverifiable
playlist is reported as a partial failure; source playlists are never changed and a partial result
is never labeled complete. A stable UUID binds each confirmed plan to an in-memory replay record,
so a lost desktop response or concurrent retry returns the original result instead of creating a
duplicate batch. The export accepts the recipe builder's full 216-playlist factor grid and safely
truncates numbered Spotify names to 100 Unicode code points. See
[ADR 0008](docs/decisions/0008-spotify-catalog-playlist-delivery.md).

## Apple Music, Rekordbox, and djay Pro delivery

The desktop app offers four deliberate delivery paths after preview:

1. **Apple Music:** first run a filesystem-only dry run, then explicitly create a new, uniquely
   named folder containing every output playlist. Tracks are added sequentially in canonical
   preview order; the result reports every file Music accepts or rejects and verifies the resulting
   order by reading Music's database IDs back. Existing Music data is never overwritten. This is
   the most convenient bridge to djay Pro because djay can browse the Music source and batch-add
   Music playlists to My Collection.
2. **DJ bundle:** save one new folder containing a multi-playlist Rekordbox XML file, one UTF-8
   M3U8 per output, a JSON conservation manifest, and a readable compatibility report. Unsupported
   or unverified extensions are warned about but never silently removed from an otherwise valid
   playlist file.
3. **M3U8 folder:** retain the simple, broadly compatible one-file-per-playlist fallback.
4. **Portable MP3 folders:** create one new export root whose playlist folders are numbered in
   recipe-output order. Inside each folder, MP3 filenames are numbered in canonical preview order,
   so Finder, Rekordbox, djay Pro, and other filename-sorted tools see the intended sequence.
   Every output receives explicit title, artist, album, and playlist-position tags from the
   inspected preview. Existing MP3 audio frames are stream-copied without re-encoding; supported
   non-MP3 audio is converted with LAME's highest-quality algorithm mode and a 320 kbps target.
   Standard MP3 limits lower-rate inputs to a lower legal maximum, so the result is **up to**
   320 kbps. Source files are never moved, renamed, replaced, retagged, or edited.

The import-and-MP3-export path accepts AAC/ADTS, AC-3/E-AC-3, AIFF/AIFC, Monkey's Audio,
DFF/DSDIFF, DSF, FLAC, M4A/M4B (including ALAC in those containers), MP2, MP3, Musepack,
Ogg/Opus/Speex, TAK, True Audio, WAV, WMA, and WavPack. Native export defensively rejects other
extensions before starting FFmpeg. Import/export support does not imply that WebKit can preview
every codec inline, and any file that its metadata parser or FFmpeg cannot read is reported rather
than silently claimed as converted.

The app uses the 320 kbps ceiling to conservatively estimate the transcoded portion at about
2.4 MB per minute before tags and filesystem overhead. Stream-copied MP3s retain their encoded
audio and are reported separately rather than folded into that estimate. A complete total/free-space
preflight is still a release follow-up.

Transcoding a lossless source produces a convenient high-bitrate MP3, but transcoding an already
lossy AAC, Opus, or similar file cannot restore information and may introduce generation loss.
The bitrate target describes the output, not an improvement over the source.

An MP3 export writes a machine-readable manifest and a readable text report that preserve every
playlist and track position plus the requested copy/transcode operation. If an individual operation
fails, the exporter continues with the remaining tracks, retains successful files, and reports the
failed source, requested operation, and position; it never claims a partial folder is complete.
Re-running creates a new numbered export root rather than overwriting the earlier attempt.

Apple's manual XML import only retains songs already present in the Music library, which is why
the native sequential importer is the primary local-file workflow. Rekordbox supports importing
M3U/M3U8 playlist files, while its XML is useful for handing off several playlists together.
See the [Apple Music playlist guide](https://support.apple.com/en-vn/guide/music/-mus27cd5060f/mac),
[Rekordbox 7.2.14 manual](https://cdn.rekordbox.com/files/20260409151936/rekordbox7.214_manual_EN.pdf),
and [djay Pro collection guide](https://help.algoriddim.com/user-manual/djay-pro-mac/music-library/my-collection).
The detailed portable-copy contract is recorded in
[ADR 0007](docs/decisions/0007-portable-mp3-folder-export.md).

## Important Spotify platform constraint

The PRD assumes new apps can request Spotify Audio Features. That is no longer generally true.
Spotify announced in November 2024 that new Web API apps and development-mode apps would not
have access to Audio Features or Audio Analysis. In February 2026, Spotify also tightened
development mode to five users, required the app owner to have Premium, renamed playlist
`tracks` fields/endpoints to `items`, and limited playlist contents to owned or collaborative
playlists. The Web API also cannot add local files or represent Spotify playlist folders.

This skeleton therefore separates Spotify metadata/OAuth from musical-feature ingestion. It now
offers ReccoBeats and Essentia as disclosed provider options while keeping demo fixtures visibly
separate. See [ADR 0001](docs/decisions/0001-audio-feature-provider.md) for the boundary and
[ADR 0003](docs/decisions/0003-selectable-audio-feature-providers.md) for the implementation.

Official references:

- [November 2024 Web API changes](https://developer.spotify.com/blog/2024-11-27-changes-to-the-web-api)
- [February 2026 migration guide](https://developer.spotify.com/documentation/web-api/tutorials/february-2026-migration-guide)
- [Authorization Code with PKCE](https://developer.spotify.com/documentation/web-api/tutorials/code-pkce-flow)
- [Get Current User's Playlists](https://developer.spotify.com/documentation/web-api/reference/get-a-list-of-current-users-playlists)
- [Get Playlist Items](https://developer.spotify.com/documentation/web-api/reference/get-playlists-items)
- [Add Items to Playlist](https://developer.spotify.com/documentation/web-api/reference/add-items-to-playlist)
- [Playlist local-file and folder limitations](https://developer.spotify.com/documentation/web-api/concepts/playlists)
- [Spotify rate limits](https://developer.spotify.com/documentation/web-api/concepts/rate-limits)

## Delivery roadmap

1. **Foundation (this repository):** provider-neutral optimizer, fixtures, distribution-first
   organization workspace, full track-list previews, and tests.
2. **Spotify catalog delivery:** Authorization Code with PKCE, in-memory loopback session, reviewed
   local-to-catalog matching, create-new playlist export with private-by-default visibility, order
   verification, and partial-failure reporting. Spotify-source playlist import via current
   paginated endpoints and
   durable encrypted account persistence remain follow-up work.
3. **Feature-source hardening:** cache ReccoBeats matches, measure coverage, harden the existing
   per-playlist Essentia cache, and never manufacture unavailable values.
4. **Local identity matching:** review Spotify-to-local candidates using ISRC, title, artist,
   duration, and version qualifiers before analyzing confirmed files.
5. **Organization pipeline:** persist multi-input working sets, configurable distribution bins,
   custom or equal-count bin boundaries, manual membership changes, and saved recipes.
6. **Safe export:** explicit preview confirmation, create-new-playlist default, idempotency,
   chunked writes, and an audit record. Original playlists remain read-only.
7. **Advanced solver:** hard constraints plus beam search/simulated annealing with benchmarks
   against 500-track playlists.

## Product guardrails

- Never modify a source playlist.
- Use Spotify PKCE with the public client ID; do not configure or expose a client secret. Never
  expose access/refresh tokens to the browser.
- Never upload local audio to Spotify. Only explicitly reviewed Spotify catalog URIs may be written.
- Treat album artwork and Spotify metadata according to Spotify attribution policy.
- Do not imply fixture, estimated, or externally sourced features came from Spotify.
- Export is a separate, explicit action after preview—not a side effect of optimization.
- A proposed output is not previewed as a summary card alone; its complete track list remains
  inspectable before export.
- Subgrouping never drops tracks or silently creates more playlists, and sorting never moves a
  track across an established subgroup boundary.
