"""Tests for the CAD add-in's routes (endpoints/cad.py) that need no database:
who a device token works for and where, what is refused before anything is
stored, and what is never written to a log.

Pairing, matching, retries and races are SQL; tests/test_cad_postgres.py runs
them against a real Postgres.
"""

import hashlib
import json
import logging
import uuid
from datetime import datetime, timezone
from unittest.mock import AsyncMock

import pytest
from fastapi import FastAPI, HTTPException
from fastapi.routing import APIRoute
from fastapi.testclient import TestClient

import db
import endpoints
from core import account_state, storage
from core.security import issue_jwt
from endpoints import cad

TOKEN = "the-device-token-abcdefghijklmnopqrstuvwxyz"
DEVICE = {"id": uuid.uuid4(), "user_id": "cad-1"}
BODY = {
    "submission_id": str(uuid.uuid4()), "part_number": "3473-27-100", "name": "Gearbox plate",
    "material": "6061", "process": None, "qty_needed": 2, "fingerprint": "a" * 64,
    "files": [{"filename": "3473-27-100.pdf", "size_bytes": 9}],
}
SUBMISSION_ROUTES = {"/cad/submissions", "/cad/submissions/{submission_id}/complete"}


def _hash(value: str) -> str:
    return hashlib.sha256(value.encode()).hexdigest()


@pytest.fixture
def account(monkeypatch):
    """The device and its owner's account, both changeable by a test."""
    state = {"banned_at": None, "role": "cad_member", "approved_by": None, "onboarding_complete": True,
             "revoked": False}

    async def get_cad_device(token_hash):
        return DEVICE if token_hash == _hash(TOKEN) and not state["revoked"] else None

    async def current(sub, onboarded=False):
        return state

    async def assert_active(sub):
        account_state._assert_entry_active(state)

    monkeypatch.setattr(db, "get_cad_device", get_cad_device)
    monkeypatch.setattr(db, "touch_cad_device", AsyncMock())
    monkeypatch.setattr(account_state, "current", current)
    monkeypatch.setattr(account_state, "assert_active", assert_active)
    monkeypatch.setattr(storage, "enabled", lambda: True)
    return state


@pytest.fixture
def client():
    app = FastAPI()
    app.include_router(endpoints.router)
    return TestClient(app, raise_server_exceptions=False)


def _bearer(token=TOKEN):
    return {"Authorization": f"Bearer {token}"}


def _send(client, headers, **changes):
    return client.post("/cad/submissions", json={**BODY, **changes}, headers=headers)


# ── Who a token works for, and where ────────────────────────────────────────


def _routes():
    app = FastAPI()
    app.include_router(endpoints.router)
    return [r for r in app.routes if isinstance(r, APIRoute)]


def _calls(dependant):
    for d in dependant.dependencies:
        yield d.call
        yield from _calls(d)


def test_only_the_submission_routes_read_a_device_token():
    using = {r.path for r in _routes() if cad.require_cad_device in _calls(r.dependant)}
    assert using == SUBMISSION_ROUTES


def test_a_device_token_changes_nothing_on_any_other_route(account, client, monkeypatch):
    """Every other route answers a token exactly as it answers nobody, whether it
    comes as a header or pushed in as the session cookie."""
    async def unreachable(*args, **kwargs):
        raise HTTPException(status_code=500, detail="no database here")

    # Routes open to anyone may query; they all fail the same way here.
    for name in db.__dict__:
        if callable(getattr(db, name)) and name.islower() and name not in ("get_cad_device", "touch_cad_device"):
            monkeypatch.setattr(db, name, unreachable)
    checked = 0
    for route in _routes():
        if route.path in SUBMISSION_ROUTES or route.path.endswith("stream") or route.path == "/auth/login":
            continue
        path = route.path
        for name in route.param_convertors:
            path = path.replace("{" + name + "}", str(uuid.uuid4()))
        for method in route.methods:
            plain = client.request(method, path, follow_redirects=False)
            for extra in ({"headers": _bearer()}, {"headers": {"Cookie": f"auth_token={TOKEN}"}}):
                client.cookies.clear()
                sent = client.request(method, path, follow_redirects=False, **extra)
                if "Cookie" in extra["headers"] and plain.status_code == 401:
                    assert sent.status_code == 401, f"{method} {route.path}"
                else:
                    assert sent.status_code == plain.status_code, f"{method} {route.path}"
            checked += 1
    assert checked > 100


def test_a_signed_in_cookie_is_refused_on_submission_routes(account, client):
    session = issue_jwt({"id": "cad-1", "email": "c@example.com", "role": "captain", "onboarding_complete": True})
    client.cookies.set("auth_token", session)
    assert _send(client, {}).status_code == 401
    assert client.post(f"/cad/submissions/{uuid.uuid4()}/complete").status_code == 401
    assert _send(client, _bearer(session)).status_code == 401


@pytest.mark.parametrize("change, code", [
    ({"revoked": True}, 401),
    ({"banned_at": datetime.now(timezone.utc)}, 403),
    ({"role": "programming_member"}, 403),
    ({"role": "alumni"}, 403),
    ({"role": None}, 403),
    ({"role": "cad_lead", "approved_by": None}, 403),
])
def test_the_owner_is_checked_on_every_call(account, client, monkeypatch, change, code):
    monkeypatch.setattr(db, "get_cad_submission", AsyncMock(return_value=None))
    url = f"/cad/submissions/{uuid.uuid4()}/complete"
    assert client.post(url, headers=_bearer()).status_code == 404
    account.update(change)
    assert client.post(url, headers=_bearer()).status_code == code
    assert _send(client, _bearer()).status_code == code


@pytest.mark.parametrize("header", [None, "", "Bearer", "Bearer ", f"Token {TOKEN}", TOKEN, "Bearer wrong"])
def test_anything_but_a_known_bearer_token_is_401(account, client, header):
    assert _send(client, {} if header is None else {"Authorization": header}).status_code == 401


def test_someone_elses_submission_is_404(account, client, monkeypatch):
    monkeypatch.setattr(db, "get_cad_submission", AsyncMock(return_value={"user_id": "other", "result": None}))
    assert client.post(f"/cad/submissions/{uuid.uuid4()}/complete", headers=_bearer()).status_code == 404


# ── Refused before anything is stored ───────────────────────────────────────


@pytest.mark.parametrize("changes, code", [
    ({"part_number": "  "}, 400),
    ({"name": " "}, 400),
    ({"name": "x" * 201}, 400),
    ({"process": "welding"}, 400),
    ({"qty_needed": 0}, 422),
    ({"fingerprint": "abc"}, 400),
    ({"files": []}, 422),
    ({"files": [{"filename": "a.exe", "size_bytes": 1}]}, 400),
    ({"files": [{"filename": "a.pdf", "size_bytes": 0}]}, 400),
    ({"files": [{"filename": "a.pdf", "size_bytes": 50 * 1024 * 1024 + 1}]}, 400),
    ({"files": [{"filename": "a.step", "size_bytes": 1}, {"filename": "b.stp", "size_bytes": 1}]}, 400),
    ({"stage": "ready"}, 422),
    ({"submission_id": "1"}, 422),
])
def test_bad_submissions(account, client, monkeypatch, changes, code):
    create = AsyncMock()
    monkeypatch.setattr(db, "create_cad_submission", create)
    assert _send(client, _bearer(), **changes).status_code == code
    create.assert_not_called()


def test_without_storage_submissions_are_503_but_pairing_works(account, client, monkeypatch):
    monkeypatch.setattr(storage, "enabled", lambda: False)
    monkeypatch.setattr(db, "create_cad_pairing", AsyncMock())
    assert _send(client, _bearer()).status_code == 503
    assert client.post("/cad/pairings", json={"device_name": "SHOP-PC"}).status_code == 200


def test_the_files_order_doesnt_change_a_submission():
    files = [{"filename": "a.pdf", "size_bytes": 1}, {"filename": "a.step", "size_bytes": 2}]
    one = cad.payload_hash(cad.Submission(**{**BODY, "files": files}))
    assert one == cad.payload_hash(cad.Submission(**{**BODY, "files": files[::-1], "submission_id": uuid.uuid4()}))
    assert one != cad.payload_hash(cad.Submission(**{**BODY, "files": files, "qty_needed": 3}))


# ── Codes, secrets and tokens ───────────────────────────────────────────────


def test_codes_avoid_lookalikes_and_are_read_however_typed():
    codes = {cad.new_code() for _ in range(500)}
    assert len(codes) == 500
    for code in codes:
        left, right = code.split("-")
        assert len(left) == len(right) == 4
        assert set(left + right) <= set(cad.CODE_ALPHABET)
    assert not set("01OIL") & set(cad.CODE_ALPHABET)
    assert cad.code_hash("abcd-2345") == cad.code_hash(" ABCD2345 ") == cad.code_hash("AbCd 2345")


def test_only_hashes_reach_the_database_and_nothing_secret_reaches_the_log(account, client, monkeypatch, caplog):
    create = AsyncMock()
    claim = AsyncMock(return_value=("ok", "device-id"))
    check = AsyncMock(return_value=("ok", "SHOP-PC"))
    monkeypatch.setattr(db, "create_cad_pairing", create)
    monkeypatch.setattr(db, "claim_cad_pairing", claim)
    monkeypatch.setattr(db, "check_cad_code", check)
    session = issue_jwt({"id": "cad-1", "email": "c@example.com", "role": "cad_member", "onboarding_complete": True})
    with caplog.at_level(logging.DEBUG):
        started = client.post("/cad/pairings", json={"device_name": "SHOP-PC"}).json()
        client.cookies.set("auth_token", session)
        approved = client.post("/cad/pairings/approve", json={"code": started["code"]})
        client.cookies.clear()
        claimed = client.post("/cad/pairings/claim", json={"secret": started["secret"]})

    token = claimed.json()["token"]
    stored = f"{create.await_args} {check.await_args} {claim.await_args}"
    for value in (started["code"], started["secret"], token):
        assert value not in caplog.text and value not in stored
    assert _hash(started["secret"]) == create.await_args.args[1] == claim.await_args.args[0]
    assert _hash(token) == claim.await_args.args[1]
    assert create.await_args.args[0] == check.await_args.args[0] == cad.code_hash(started["code"])
    assert approved.json() == {"device_name": "SHOP-PC"}
    assert claimed.headers["cache-control"] == "no-store"


@pytest.mark.parametrize("role, code", [
    ("cad_member", 200), ("manufacturing_member", 200), ("captain", 200),
    ("programming_member", 403), ("alumni", 403), ("visitor", 403),
])
def test_approving_needs_part_editing(account, client, monkeypatch, role, code):
    monkeypatch.setattr(db, "check_cad_code", AsyncMock(return_value=("ok", "SHOP-PC")))
    account["role"] = role
    account["approved_by"] = "captain-1"
    client.cookies.set("auth_token", issue_jwt({"id": "cad-1", "email": "c@example.com", "onboarding_complete": True}))
    for route in ("lookup", "approve"):
        assert client.post(f"/cad/pairings/{route}", json={"code": "ABCD-2345"}).status_code == code


def test_approving_needs_a_session(account, client):
    assert client.post("/cad/pairings/approve", json={"code": "ABCD-2345"}).status_code == 401
    assert client.post("/cad/pairings/approve", json={"code": "ABCD-2345"}, headers=_bearer()).status_code == 401
    assert client.get("/cad/devices", headers=_bearer()).status_code == 401


def test_a_device_name_is_cleaned(account, client, monkeypatch):
    create = AsyncMock()
    monkeypatch.setattr(db, "create_cad_pairing", create)
    assert client.post("/cad/pairings", json={"device_name": " SHOP\u202e-PC\n" + "x" * 300}).status_code == 200
    name = create.await_args.args[2]
    assert name.startswith("SHOP-PCxx") and len(name) == 100
    assert client.post("/cad/pairings", json={"device_name": " \n "}).status_code == 400


def test_a_huge_device_name_is_refused_unread(account, client, monkeypatch):
    create, check = AsyncMock(), AsyncMock()
    monkeypatch.setattr(db, "create_cad_pairing", create)
    monkeypatch.setattr(cad, "check_text", check)
    assert client.post("/cad/pairings", json={"device_name": "x" * 3_000_000}).status_code == 400
    check.assert_not_called()
    create.assert_not_called()


@pytest.mark.parametrize("value", ["\\ud800", "\\ud800" * 200])
def test_half_a_character_in_a_code_or_secret_is_not_a_crash(account, client, monkeypatch, value):
    monkeypatch.setattr(db, "claim_cad_pairing", AsyncMock(return_value=("unknown", None)))
    monkeypatch.setattr(db, "check_cad_code", AsyncMock(return_value=("unknown", None)))
    client.cookies.set("auth_token", issue_jwt({"id": "cad-1", "email": "c@example.com", "onboarding_complete": True}))

    def send(url, field, headers=None):
        # Sent raw: the client can't encode half a character itself.
        return client.post(url, content=f'{{"{field}": "{value}"}}',
                           headers={"Content-Type": "application/json", **(headers or {})})

    assert send("/cad/pairings/claim", "secret").status_code == 404
    assert send("/cad/pairings/approve", "code").status_code == 404
    body = json.dumps(BODY).replace("a" * 64, value)
    assert client.post("/cad/submissions", content=body,
                       headers={"Content-Type": "application/json", **_bearer()}).status_code == 400


def test_an_ipv6_network_counts_as_one_address():
    group = cad._limit_group
    assert group("2001:db8:1:2::1") == group("2001:db8:1:2:ffff:ffff:ffff:ffff")
    assert group("2001:db8:1:2::1") != group("2001:db8:1:3::1")
    assert group("::ffff:1.2.3.4") == group("1.2.3.4") != group("1.2.3.5")
    assert group("unknown") == "unknown"
