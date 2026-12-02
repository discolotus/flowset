#!/usr/bin/env python3
"""Start the loopback backend for an owner-only Flowset Tailscale Serve pilot."""

import argparse
import json
import os
import subprocess
import sys
from pathlib import Path

from playlist_optimizer.external_storage import require_on_volume, require_volume, set_external_runtime


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--library", required=True, type=Path)
    parser.add_argument("--data", required=True, type=Path)
    parser.add_argument("--volume", type=Path, help="Require all analysis data to be on this mounted volume")
    parser.add_argument("--semantic-cache", type=Path)
    parser.add_argument("--library-analysis", type=Path)
    parser.add_argument("--log-to-state", action="store_true")
    parser.add_argument("--listen-port", default=8765, type=int)
    parser.add_argument("--https-port", default=8443, type=int)
    parser.add_argument("--tailscale", default="tailscale")
    args = parser.parse_args()

    library = args.library.resolve(strict=True)
    data = args.data.resolve()
    if args.volume is not None:
        volume = require_volume(args.volume)
        require_on_volume(volume, library)
        require_on_volume(volume, data)
        require_on_volume(volume, args.semantic_cache or data / "semantic.sqlite3")
        require_on_volume(volume, data / "jobs.sqlite3")
        require_on_volume(volume, data / "saved-playlists.sqlite3")
        require_on_volume(volume, data / "dj-sets")
        if args.library_analysis is not None:
            require_on_volume(volume, args.library_analysis)
        set_external_runtime(volume, data)
    if args.semantic_cache is not None:
        os.environ["FLOWSET_TAILNET_SEMANTIC_CACHE"] = str(args.semantic_cache.resolve())
    if args.library_analysis is not None:
        os.environ["FLOWSET_LIBRARY_ANALYSIS_DB"] = str(args.library_analysis.resolve())
    if args.log_to_state:
        data.mkdir(mode=0o700, parents=True, exist_ok=True)
        for descriptor, name in ((1, "launchd.stdout.log"), (2, "launchd.stderr.log")):
            destination = data / name
            if args.volume is not None:
                require_on_volume(volume, destination)
            with destination.open("ab") as log:
                os.dup2(log.fileno(), descriptor)
    command = [args.tailscale, "status", "--json"]
    status = json.loads(subprocess.check_output(command, timeout=10))
    node = status.get("Self") or {}
    user = (status.get("User") or {}).get(str(node.get("UserID")), {})
    login = user.get("LoginName")
    hostname = (node.get("DNSName") or "").rstrip(".")
    if not login or not hostname.endswith(".ts.net"):
        parser.error("The Mac needs a Tailscale account and its tailnet DNS name.")
    if not 1 <= args.listen_port <= 65535 or not 1 <= args.https_port <= 65535:
        parser.error("Both ports must be between 1 and 65535.")
    origin = f"https://{hostname}"
    if args.https_port != 443:
        origin += f":{args.https_port}"

    repo = Path(__file__).resolve().parents[1]
    os.chdir(repo)
    os.environ.update(
        {
            "FLOWSET_TAILNET_LIBRARY": str(library),
            "FLOWSET_TAILNET_DATA": str(data),
            "FLOWSET_TAILNET_LOGIN": login,
            "FLOWSET_TAILNET_ORIGIN": origin,
            "HF_MODULES_CACHE": str(data / "hf-modules"),
            "NUMBA_CACHE_DIR": str(data / "numba"),
            "DJ_SET_CACHE_PATH": str(data / "dj-sets"),
        }
    )
    os.environ.setdefault("OMP_NUM_THREADS", "4")
    os.execv(
        sys.executable,
        [
            sys.executable,
            "-m",
            "uvicorn",
            "playlist_optimizer.tailnet_pilot:create_app",
            "--factory",
            "--host",
            "127.0.0.1",
            "--port",
            str(args.listen_port),
            "--no-proxy-headers",
            "--no-access-log",
        ],
    )


if __name__ == "__main__":
    main()
