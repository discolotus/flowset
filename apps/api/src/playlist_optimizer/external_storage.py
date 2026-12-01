"""Shared storage validation for jobs on a removable volume."""

import os
from pathlib import Path


def require_volume(volume: Path) -> Path:
    volume = volume.resolve(strict=True)
    if not volume.is_mount():
        raise ValueError(f"Analysis volume is not mounted: {volume}")
    return volume


def require_on_volume(volume: Path, path: Path) -> Path:
    path = path.resolve()
    if not path.is_relative_to(volume):
        raise ValueError(f"Analysis path is outside the mounted volume: {path}")
    parent = next(candidate for candidate in (path, *path.parents) if candidate.exists())
    if parent.stat().st_dev != volume.stat().st_dev:
        raise ValueError(f"Analysis path is on a different filesystem: {path}")
    return path


def set_external_runtime(volume: Path, state: Path) -> None:
    for name, directory in {
        "TMPDIR": "tmp",
        "XDG_CACHE_HOME": "runtime",
        "HF_HOME": "huggingface",
        "HF_MODULES_CACHE": "hf-modules",
        "NUMBA_CACHE_DIR": "numba",
        "TORCH_HOME": "torch",
    }.items():
        destination = require_on_volume(volume, state / directory)
        destination.mkdir(mode=0o700, parents=True, exist_ok=True)
        os.environ[name] = str(destination)
    os.environ["PYTHONDONTWRITEBYTECODE"] = "1"
