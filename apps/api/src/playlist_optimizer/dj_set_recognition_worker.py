"""Standalone ShazamIO worker, executed with its own NumPy-2 environment."""

import asyncio
import json
import sys
from datetime import UTC, datetime
from email.utils import parsedate_to_datetime


class RateLimited(Exception):
    def __init__(self, retry_after: str | None):
        self.retry_after = retry_after_seconds(retry_after)


def retry_after_seconds(value: str | None) -> int:
    """Honor a provider deadline, with a ten-minute fallback when none is supplied."""
    try:
        return max(1, int(value))
    except (ValueError, TypeError):
        try:
            deadline = parsedate_to_datetime(value)
            return max(1, int((deadline - datetime.now(UTC)).total_seconds()) + 1)
        except (ValueError, TypeError, OverflowError):
            return 600


class RecognitionHttpClient:
    """One bounded request; do not let ShazamIO retry a 429 twenty times."""

    async def request(self, method, url, **kwargs):
        import aiohttp

        async with (
            aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=20)) as session,
            session.request(method, url, **kwargs) as response,
        ):
            if response.status == 429:
                raise RateLimited(response.headers.get("Retry-After"))
            response.raise_for_status()
            return await response.json()


async def main():
    from shazamio import Shazam

    try:
        result = await asyncio.wait_for(
            Shazam(http_client=RecognitionHttpClient()).recognize(sys.argv[1]), timeout=35
        )
    except RateLimited as exc:
        print(json.dumps({"error": "rate_limited", "retry_after_seconds": exc.retry_after}))
        return
    track = result.get("track")
    if not track or not track.get("key") or not track.get("title"):
        print("null")
    else:
        print(
            json.dumps(
                {
                    "catalog_id": str(track["key"])[:100],
                    "title": str(track["title"])[:500],
                    "artist": str(track.get("subtitle", ""))[:500],
                }
            )
        )


if __name__ == "__main__":
    asyncio.run(main())
