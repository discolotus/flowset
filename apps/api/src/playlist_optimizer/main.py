from contextlib import asynccontextmanager

from fastapi import FastAPI
from fastapi.concurrency import run_in_threadpool
from fastapi.middleware.cors import CORSMiddleware

from playlist_optimizer import __version__
from playlist_optimizer.api.dj_set_router import router as dj_set_router
from playlist_optimizer.api.router import router
from playlist_optimizer.api.saved_playlists import router as saved_playlists_router
from playlist_optimizer.api.spotify_router import router as spotify_router
from playlist_optimizer.config import get_settings
from playlist_optimizer.library_jobs import resume_automatic_jobs
from playlist_optimizer.library_jobs import router as jobs_router

settings = get_settings()


@asynccontextmanager
async def lifespan(_app: FastAPI):
    await run_in_threadpool(resume_automatic_jobs, get_settings().essentia_audio_root)
    yield


app = FastAPI(
    title="Flowset API",
    summary="Provider-neutral playlist analysis and optimization service.",
    version=__version__,
    lifespan=lifespan,
)
app.add_middleware(
    CORSMiddleware,
    allow_origins=[settings.app_origin, "tauri://localhost", "http://tauri.localhost"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)
app.include_router(router)
app.include_router(dj_set_router)
app.include_router(jobs_router)
app.include_router(saved_playlists_router)
app.include_router(spotify_router)


@app.get("/", include_in_schema=False)
def root() -> dict[str, str]:
    return {"name": app.title, "docs": "/docs"}
