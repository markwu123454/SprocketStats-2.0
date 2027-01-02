"""What signing in with Google again may overwrite. The real SQL, on SQLite."""

import asyncio

import pytest

from db import users
from tests.sqlite_db import SqliteConn

SCHEMA = """CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT, name TEXT, given_name TEXT,
    picture TEXT, last_login TEXT, onboarding_complete INTEGER NOT NULL DEFAULT 0);"""


@pytest.fixture
def sign_in(monkeypatch):
    conn = SqliteConn(SCHEMA)
    conn.raw.create_function("now", 0, lambda: "2027-01-01")
    monkeypatch.setattr(users, "db_connection", conn.connection())

    def run(**google):
        info = {"sub": "u1", "email": "u1@example.com", **google}
        return asyncio.run(users.upsert_user(info))

    run.conn = conn
    return run


def test_a_name_corrected_on_the_roster_survives_the_next_sign_in(sign_in):
    sign_in(name="google name", given_name="google")
    sign_in.conn.raw.execute("UPDATE users SET onboarding_complete = 1, name = 'Zoe Corrected'")

    row = sign_in(name="google name", given_name="google")

    assert row["name"] == "Zoe Corrected"


def test_a_missing_google_name_never_clears_the_stored_one(sign_in):
    sign_in(name="Ava Chen", given_name="Ava")
    row = sign_in()
    assert (row["name"], row["given_name"]) == ("Ava Chen", "Ava")


def test_google_name_is_followed_until_sign_up_is_finished(sign_in):
    sign_in(name="Old Name")
    assert sign_in(name="New Name")["name"] == "New Name"
