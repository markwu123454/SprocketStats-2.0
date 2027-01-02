"""What the TBA/Nexus cache does while the service is down."""

import asyncio

import httpx
import pytest
from fastapi import HTTPException

from core import external


@pytest.fixture
def service(monkeypatch):
    state = {"up": True, "calls": 0, "status": 200}

    def handle(request):
        state["calls"] += 1
        if not state["up"]:
            raise httpx.ConnectTimeout("no answer", request=request)
        return httpx.Response(state["status"], json={"n": state["calls"]})

    real = httpx.AsyncClient
    monkeypatch.setattr(external.httpx, "AsyncClient", lambda: real(transport=httpx.MockTransport(handle)))
    return state


def test_waiting_requests_share_one_failure(service):
    service["up"] = False
    cache = external.ExternalAPICache("http://tba.test", ttl=30)

    async def four():
        return await asyncio.gather(*(cache.get("/x") for _ in range(4)), return_exceptions=True)

    results = asyncio.run(four())

    assert [r.status_code for r in results] == [503] * 4
    assert service["calls"] == 1


def test_last_good_data_is_served_while_down_and_refreshed_after(service, monkeypatch):
    cache = external.ExternalAPICache("http://tba.test", ttl=0)
    assert asyncio.run(cache.get("/x")) == {"n": 1}

    service["up"] = False
    assert asyncio.run(cache.get("/x")) == {"n": 1}
    assert asyncio.run(cache.get("/x")) == {"n": 1}
    assert service["calls"] == 2  # the failure is remembered, not repeated

    service["up"] = True
    monkeypatch.setattr(external, "FAILURE_TTL", 0)
    assert asyncio.run(cache.get("/x")) == {"n": 3}


def test_a_refusal_is_not_hidden_by_old_data(service):
    cache = external.ExternalAPICache("http://tba.test", ttl=0)
    asyncio.run(cache.get("/x"))
    service["status"] = 404
    with pytest.raises(HTTPException) as error:
        asyncio.run(cache.get("/x"))
    assert error.value.status_code == 404
