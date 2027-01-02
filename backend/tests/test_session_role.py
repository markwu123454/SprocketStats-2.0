"""Whose role a request runs with: the account's current one, never the cookie's.

Real session cookies and the real ``get_current_user``; only the database reads
behind the account-state cache are faked.
"""

import time

import pytest
from fastapi import Depends, FastAPI
from fastapi.testclient import TestClient
from jose import jwt

import db
from core import account_state
from core.security import JWT_ALGORITHM, JWT_SECRET, get_current_user, issue_jwt, require_access
from endpoints import kiosk as kiosk_mod

UID = "user-1"


def _row(role, *, onboarded=True):
    return {"id": UID, "email": "user-1@example.com", "role": role, "approved_by": "captain-1",
            "onboarding_complete": onboarded, "banned_at": None}


@pytest.fixture
def users(monkeypatch):
    """The users table, and the cache: fresh, so only what a test puts in it is there."""
    table: dict[str, dict] = {}

    async def get_user(uid):
        return table.get(uid)

    monkeypatch.setattr(db, "get_user", get_user)
    monkeypatch.setattr(account_state, "_state", {})
    monkeypatch.setattr(account_state, "_loaded_at", time.monotonic())
    return table


@pytest.fixture
def client():
    app = FastAPI()

    @app.get("/who")
    async def who(user: dict = Depends(get_current_user)):
        return {"role": user["role"], "onboarded": user["onboarding_complete"]}

    @app.get("/manage")
    async def manage(_: dict = Depends(require_access(permissions="control_panel.members"))):
        return {}

    return TestClient(app)


def _sign_in(client, row):
    client.cookies.set("auth_token", issue_jwt(row))


def test_a_demotion_applies_to_a_cookie_issued_before_it(client, users):
    users[UID] = _row("captain")
    _sign_in(client, users[UID])
    assert client.get("/manage").status_code == 200

    users[UID] = _row("cad_member")
    account_state.apply(UID, users[UID])  # what PUT /members does

    assert client.get("/manage").status_code == 403
    assert client.get("/who").json()["role"] == "cad_member"


def test_a_promotion_applies_without_signing_in_again(client, users):
    users[UID] = _row("cad_member")
    _sign_in(client, users[UID])
    account_state.apply(UID, _row("captain"))
    assert client.get("/manage").status_code == 200


def test_someone_who_just_onboarded_on_another_server_is_not_sent_back(client, users):
    # This server's cache predates their onboarding; the cookie is newer.
    account_state.apply(UID, _row(None, onboarded=False))
    users[UID] = _row("cad_member")
    _sign_in(client, users[UID])
    assert client.get("/who").json() == {"role": "cad_member", "onboarded": True}


def test_a_deleted_account_has_no_role(client, users):
    _sign_in(client, _row("captain"))
    assert client.get("/who").json()["role"] is None
    assert client.get("/manage").status_code == 403


def test_a_kiosk_cookie_naming_a_person_is_not_their_session(client, users):
    users[UID] = _row("captain")
    client.cookies.set("auth_token", jwt.encode(
        {"sub": UID, "purpose": kiosk_mod.KIOSK_TOKEN_PURPOSE}, JWT_SECRET, algorithm=JWT_ALGORITHM))
    assert client.get("/who").status_code == 401
