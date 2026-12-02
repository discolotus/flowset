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
