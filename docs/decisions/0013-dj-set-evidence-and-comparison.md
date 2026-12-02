# DJ-set song discovery and model comparisons

DJ sets are a separate read-only workspace. A URL identifies the source recording, not an input
playlist, a Spotify identity, or permission to change a source. Import, recognition, local model
analysis, and report download are distinct actions. This feature does not create Spotify playlists.

## Evidence

The importer canonicalizes HTTPS YouTube watch/live/shorts/embed and youtu.be URLs to one video ID.
It rejects other hosts, credentials, ports, active live streams, and recordings over four hours.
yt-dlp reads only the title, uploader, duration, description, chapters, and live status. It ignores user
configuration and does not load browser cookies. Timestamped metadata is unverified; a supplied
tracklist can override it. Invalid ordering, duplicate times, and out-of-range timestamps fail visibly.
An unlisted introduction remains an unidentified passage.

Metadata inspection exposes archive readiness. YouTube's `post_live` state means processing is
unfinished, so jobs stop before downloading. The UI offers a metadata-only recheck and the existing
local-recording route. A duration check still rejects mismatched audio after any allowed download.

Recognition is an explicit opt-in. ShazamIO generates fingerprints from 12-second excerpts and
queries Shazam's unofficial service. Samples are spaced 30–300 seconds apart (90 by default).
Only consecutive matching catalog IDs merge. Unknown samples remain visible and do not connect two
matches across a gap; a song that returns later remains a separate occurrence. Each candidate keeps
its observation timestamps. There is no fabricated confidence percentage, exact boundary, catalog
version guarantee, or promise of complete song coverage. A rate limit stops recognition immediately;
three consecutive other service failures stop recognition and retain remaining passages as unknown.

Requests are paced at least five seconds apart across jobs and API restarts. A provider rate limit
persists its Retry-After deadline (or a ten-minute fallback). New recognition jobs during cooldown
fail before media access with HTTP 429 and Retry-After. Local analysis can still run independently.
Exact decoded-excerpt SHA-256 hashes key cached positive matches (seven days) and no-match results
(one day); provider errors are never cached as no-matches. The cache contains metadata only, has a
2,000-entry bound, and lives under `DJ_SET_CACHE_PATH/recognition`. No network call is made for a
cache hit. Status queries do not wait for recognition network calls.

ShazamIO 0.8.1 requires NumPy 2; Flowset's pinned CLAP requires NumPy 1. A separate Python 3.12
recognition environment avoids modifying the model runtime. Each sample runs in a bounded worker
process. `make setup-dj-sets` installs that environment; `DJ_SET_RECOGNITION_PYTHON` overrides it.
The desktop sidecar carries the worker script, but the optional recognition environment and yt-dlp /
FFmpeg executables are operator-installed, not bundled. No model weights are downloaded by this flow.

## Analysis

The models analyze up to 30 seconds inside each resulting passage, anchored at a recognized
observation when possible. The report exposes the exact excerpt. These are measurements of mixed,
potentially pitch-shifted audio, not whole-track studio recording features or direct measurements of
the transition/crossfade. Short passages may not provide enough evidence for some models.

Essentia exposes every available scalar, raw units, analyzer version, and mood-worker warnings.
CLAP and MuQ-MuLan expose all requested text-description scores plus embeddings. MERT supplies
embeddings without text scores. JSON reports include complete vectors, dimensions, norms, and model /
representation identity. Existing content-addressed semantic caching and the inference concurrency
gate are reused. Unavailable/failed/partial models stay explicit; no fixture or Spotify features are
substituted. A successful native-DSP result with missing mood outputs is partial.

Adjacent comparisons report raw BPM delta, an explicitly labeled half/double-time alternative,
playback-speed change, Camelot relationships, all shared scalar deltas, and per-model cosine
similarity. Missing or incompatible representations yield null. Cosine scales are never averaged
into a purported mix-quality percentage. There is no beat-grid, phrasing, stem, or crossfade analysis.

## Lifecycle

Jobs survive browser navigation and reports reopen from disk. Each report is atomically replaced
under `DJ_SET_CACHE_PATH`; API restart marks unfinished work interrupted. One set job runs at a time.
Stop kills a media/recognition subprocess or waits for the current local-model call, then retains
completed evidence. A report can be downloaded as JSON even when incomplete. Retrying creates a
new report. Temporary downloaded audio and decoded excerpts are removed at job exit; source files
are untouched. A hard process crash may leave an OS temporary directory to clean up.

All DJ-set endpoints are loopback-only. Local recordings resolve beneath the configured semantic /
Essentia audio root and cannot escape through relative paths or symlinks. Download is capped at
500 MB and 15 minutes. Missing fragments abort the download rather than shifting timestamps; metadata, probing, decoding, and recognition have bounded timeouts. External
provider errors are kept distinct from unknown matches. The UI is available in both browser and
desktop builds, with capability messages for missing external tools.
