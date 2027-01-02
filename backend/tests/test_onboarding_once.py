"""POST /auth/onboarding sets a role once; it can't be sent again for a better one.

The update's real SQL runs (on SQLite), since the rule lives in its WHERE clause.
"""

import time

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from core import account_state
from core.security import issue_jwt
from db import users as users_db
from endpoints.auth import router as auth_router
from sqlite_db import SqliteConn

SCHEMA = """
CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT, name TEXT, given_name TEXT, display_name TEXT, role TEXT,
    grade TEXT, team_year TEXT, first_program TEXT, first_team_number INTEGER,
    onboarding_complete BOOLEAN NOT NULL DEFAULT false, approved_by TEXT, banned_at TEXT);
"""


@pytest.fixture
def conn(monkeypatch):
    conn = SqliteConn(SCHEMA)
    monkeypatch.setattr(users_db, "db_connection", conn.connection())
    monkeypatch.setattr(account_state, "_state", {})
    monkeypatch.setattr(account_state, "_loaded_at", time.monotonic())
    return conn


def _user(conn, *, role, approved_by, onboarded):
    conn.raw.execute("INSERT INTO users (id, email, role, approved_by, onboarding_complete) VALUES ('u1', 'u1@example.com', ?, ?, ?)",
                     (role, approved_by, onboarded))
    return dict(conn.raw.execute("SELECT * FROM users").fetchone())


def _send(row, role):
    app = FastAPI()
    app.include_router(auth_router, prefix="/auth")
    client = TestClient(app)
    client.cookies.set("auth_token", issue_jwt(row))
    return client.post("/auth/onboarding", json={"display_name": "Ava", "role": role})


def test_an_approved_member_cannot_send_it_again_as_a_mentor(conn):
    row = _user(conn, role="cad_lead", approved_by="captain-1", onboarded=True)
    resp = _send(row, "mentor")
    assert resp.status_code == 409
    assert "auth_token" not in resp.cookies
    assert dict(conn.raw.execute("SELECT * FROM users").fetchone()) == row


def test_an_old_cookie_from_before_onboarding_does_not_reopen_it(conn):
    row = _user(conn, role="cad_lead", approved_by="captain-1", onboarded=True)
    assert _send({**row, "role": None, "onboarding_complete": False}, "mentor").status_code == 409


def test_an_approval_given_before_a_role_was_picked_does_not_cover_it(conn):
    row = _user(conn, role=None, approved_by="captain-1", onboarded=False)
    assert _send(row, "mentor").status_code == 200
    after = conn.raw.execute("SELECT role, approved_by FROM users").fetchone()
    assert tuple(after) == ("mentor", None)


def test_an_approval_for_the_same_role_is_kept(conn):
    row = _user(conn, role="mentor", approved_by="captain-1", onboarded=False)
    assert _send(row, "mentor").status_code == 200
    assert conn.raw.execute("SELECT approved_by FROM users").fetchone()[0] == "captain-1"
