import asyncio
import os
import time
from typing import Any
from urllib.parse import urlencode

import httpx
from fastapi import HTTPException


# How long a failed call is remembered, so requests don't queue up to repeat it.
FAILURE_TTL = 20.0


class ExternalAPICache:
    def __init__(self, base_url: str, ttl: int, headers: dict | None = None, timeout: float = 3.0):
        self._base_url = base_url
        self._ttl = ttl
        self._headers = headers or {}
        self._timeout = timeout
        self._failed: dict[str, tuple[float, HTTPException]] = {}
        self._cache: dict[str, tuple[float, Any]] = {}
        self._locks: dict[str, asyncio.Lock] = {}

    async def get(self, path: str, params: dict | None = None) -> Any:
        key = path + ("?" + urlencode(sorted(params.items())) if params else "")

        now = time.monotonic()
        cached = self._cache.get(key)
        if cached and now - cached[0] < self._ttl:
            return cached[1]

        if key not in self._locks:
            self._locks[key] = asyncio.Lock()

        async with self._locks[key]:
            now = time.monotonic()
            cached = self._cache.get(key)
            if cached and now - cached[0] < self._ttl:
                return cached[1]

            failed = self._failed.get(key)
            if failed and now - failed[0] < FAILURE_TTL:
                return self._last_good(key, failed[1])

            try:
                async with httpx.AsyncClient() as client:
                    resp = await client.get(
                        self._base_url + path,
                        headers=self._headers,
                        params=params,
                        timeout=self._timeout,
                    )
                    resp.raise_for_status()
                    data = resp.json()
            except httpx.HTTPStatusError as e:
                error = HTTPException(status_code=e.response.status_code, detail=str(e))
            except (httpx.RequestError, ValueError) as e:  # ValueError: a body that isn't JSON
                error = HTTPException(status_code=503, detail=f"External API unavailable: {e}")
            else:
                self._failed.pop(key, None)
                self._cache[key] = (time.monotonic(), data)
                return data

            self._failed[key] = (time.monotonic(), error)
            return self._last_good(key, error)

    def _last_good(self, key: str, error: HTTPException) -> Any:
        """The last data for `key` while the service is down; `error` if there is
        none, or if the service answered that the request itself is wrong."""
        if key in self._cache and error.status_code >= 500:
            return self._cache[key][1]
        raise error


tba = ExternalAPICache(
    "https://www.thebluealliance.com/api/v3",
    ttl=30,
    headers={"X-TBA-Auth-Key": os.environ.get("TBA_API_KEY", "")},
)
nexus = ExternalAPICache(
    "https://frc.nexus/api/v1",
    ttl=15,
    headers={"Nexus-Api-Key": os.environ.get("NEXUS_API_KEY", "")},
)
statbotics = ExternalAPICache("https://api.statbotics.io/v3", ttl=300, timeout=10.0)

if os.environ.get("MOCK_EXTERNAL") == "true":
    from .mock_data import apply_mocks
    apply_mocks(tba, nexus, statbotics)
    print("[dev] MOCK_EXTERNAL active — TBA and Nexus calls are mocked")
