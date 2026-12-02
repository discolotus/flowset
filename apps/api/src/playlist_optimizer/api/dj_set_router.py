from threading import Event

from fastapi import APIRouter, Depends, HTTPException, Request

from playlist_optimizer.api.router import _require_loopback
from playlist_optimizer.dj_set_service import SetMedia, executable, get_set_store
from playlist_optimizer.dj_sets import SetInput, SetJobInput


def local_only(request: Request):
    _require_loopback(request)


router = APIRouter(prefix="/api/v1/dj-sets", dependencies=[Depends(local_only)])


@router.get("/capabilities")
def capabilities():
    return {
        "youtube": bool(executable("yt-dlp")),
        "audio": bool(executable("ffmpeg") and executable("ffprobe")),
        "recognition": get_set_store().recognizer.available(),
        "recognition_retry_after": get_set_store().recognizer.cooldown_seconds(),
        "models": get_set_store().analyzer.capabilities(),
    }


@router.post("/inspect")
def inspect(payload: SetInput):
    try:
        return SetMedia().inspect(payload, Event())
    except (ValueError, RuntimeError) as exc:
        raise HTTPException(422, str(exc)) from exc


@router.get("/jobs")
def list_jobs():
    return get_set_store().list()


@router.post("/jobs", status_code=202)
def create_job(payload: SetJobInput):
    return get_set_store().create(payload)


@router.get("/jobs/{job_id}")
def get_job(job_id: str):
    return get_set_store().get(job_id)


@router.post("/jobs/{job_id}/cancel")
def cancel_job(job_id: str):
    return get_set_store().cancel(job_id)
