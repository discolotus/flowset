# Flowset on OrbStack

OrbStack serves the compiled browser app. The macOS LaunchAgent runs Flowset's API and audio models, verifies the Tailscale identity, and serves the same browser build if OrbStack is unavailable. The container receives only the compiled web files. Tailscale Serve continues to proxy to the macOS backend.

From the repository root, build and stage the browser app, then start the container.

```sh
make build
mkdir -p output/tailnet-pilot/web
rsync -a apps/web/dist/ output/tailnet-pilot/web/
docker --context orbstack compose -f deploy/orbstack/compose.yaml up -d --wait
```

Set `FLOWSET_TAILNET_WEB_ORIGIN=http://127.0.0.1:8767` and `FLOWSET_TAILNET_WEB_DIST` to the absolute path of `output/tailnet-pilot/web` in the Flowset LaunchAgent. Reload the agent for environment changes to take effect. The container uses `restart: unless-stopped` once OrbStack is running. The Mac serves the browser app from the staged files during OrbStack restarts.

Requests to the normal Tailscale address show `X-Flowset-Web: orbstack` on pages and assets served by the container. The library and semantic API continue through the authenticated macOS service.

## Analyze a library on a mounted drive

Set `ESSENTIA_MODEL_DIR`, `CLAP_CHECKPOINT`, `MERT_CHECKPOINT`, and `MUQ_MULAN_CHECKPOINT`
to the already-provisioned weights. Put the checkpoints and `SEMANTIC_CACHE_PATH` on the
same mounted volume as the audio. For example, with `/Volumes/MusicDrive` mounted:

```sh
export SEMANTIC_CACHE_PATH=/Volumes/MusicDrive/Flowset/semantic-index.sqlite3
apps/api/.venv/bin/python -B apps/api/scripts/index_local_library.py \
  --volume /Volumes/MusicDrive --library /Volumes/MusicDrive/Music \
  --state /Volumes/MusicDrive/Flowset/analysis --model all
```

Audio files are the only input. The supervisor runs one model at a time and logs to the
state directory. Rerunning the command skips successful path, file version, and model
matches. Changed files, failed decodes, and partial measurements are eligible for retry.
Essentia measurements and per-model progress are in `library-analysis.sqlite3`. The
semantic embeddings are shared with the existing SQLite index. The library scan excludes
hidden files and symlinks and records the number of unreadable entries in the log.

For the Tailnet launcher, pass the same `--volume` and `--library`, set `--data` to a state
directory on that volume, and pass `--semantic-cache` and `--library-analysis` with the two
SQLite paths. `--log-to-state` directs launcher logs to the external state directory.
The launcher refuses the storage configuration if the volume is missing. The static
OrbStack web bundle is hosted independently from the analysis data.
