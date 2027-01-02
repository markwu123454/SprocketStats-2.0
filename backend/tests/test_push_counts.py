"""A push's card and its own page count the same people the same way.

Both real queries run (on SQLite), and the card's tallies are compared with the
page's summary.
"""

import uuid

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from core import account_state
from core.security import get_current_user
from db import push as push_db
from endpoints.push import router as push_router
from sqlite_db import SqliteConn

SCHEMA = """
CREATE TABLE users (id TEXT PRIMARY KEY, display_name TEXT, banned_at TEXT);
CREATE TABLE push_messages (id TEXT PRIMARY KEY, title TEXT, body TEXT, target_roles TEXT, sent_count INTEGER,
    created_by TEXT, created_at TIMESTAMP);
CREATE TABLE push_delivery_logs (id TEXT PRIMARY KEY, push_message_id TEXT, user_id TEXT, endpoint TEXT, status TEXT,
    created_at TIMESTAMP, updated_at TIMESTAMP);
"""


class _Time(str):
    """A timestamp column's value, with the one datetime method the endpoints call."""
    def isoformat(self):
        return str(self)


@pytest.fixture
def counts(monkeypatch):
    conn = SqliteConn(SCHEMA)
    fetch = conn.fetch

    async def fetch_with_times(sql, *args):
        return [{k: _Time(v) if k in ("created_at", "updated_at") else v for k, v in r.items()} for r in await fetch(sql, *args)]

    async def assert_active(_uid):
        return None

    conn.fetch = fetch_with_times
    monkeypatch.setattr(push_db, "db_connection", conn.connection())
    monkeypatch.setattr(account_state, "assert_active", assert_active)
    app = FastAPI()
    app.include_router(push_router, prefix="/push")
    app.dependency_overrides[get_current_user] = lambda: {"sub": "cap", "role": "captain"}
    client = TestClient(app)

    def run(devices, banned=()):
        """``devices`` is (user id or None, status, minutes ago) per device; returns (card, page) tallies."""
        push_id = str(uuid.uuid4())
        for uid in {u for u, _, _ in devices if u}:
            conn.raw.execute("INSERT INTO users VALUES (?, ?, ?)", (uid, uid, "2026-01-01" if uid in banned else None))
        conn.raw.execute("INSERT INTO push_messages VALUES (?, 'T', 'B', '', ?, 'cap', datetime('now'))", (push_id, len(devices)))
        for uid, status, ago in devices:
            conn.raw.execute("INSERT INTO push_delivery_logs VALUES (?, ?, ?, 'e', ?, datetime('now', ?), datetime('now'))",
                             (str(uuid.uuid4()), push_id, uid, status, f"-{ago} minutes"))
        (card,) = client.get("/push").json()
        page = client.get(f"/push/{push_id}/deliveries").json()["summary"]
        return {k: card[f"{k}_count"] for k in page}, page

    return run


@pytest.mark.parametrize("devices, expected", [
    # The reported case: one working and one failed device is one person, partly reached.
    ([("a", "delivered", 0), ("a", "failed", 0)], {"delivered": 0, "partial": 1, "failed": 0, "pending": 0}),
    ([("a", "delivered", 0), ("a", "delivered", 0)], {"delivered": 1, "partial": 0, "failed": 0, "pending": 0}),
    ([("a", "sent", 1), ("a", "failed", 0)], {"delivered": 0, "partial": 0, "failed": 0, "pending": 1}),
    # No receipt after 10 minutes reads as failed.
    ([("a", "sent", 11), ("a", "failed", 0), ("b", "sent", 1)], {"delivered": 0, "partial": 0, "failed": 1, "pending": 1}),
    # Devices of deleted members can't be grouped.
    ([(None, "delivered", 0), (None, "failed", 0)], {"delivered": 1, "partial": 0, "failed": 1, "pending": 0}),
    ([], {"delivered": 0, "partial": 0, "failed": 0, "pending": 0}),
])
def test_card_and_page_agree(counts, devices, expected):
    card, page = counts(devices)
    assert card == page == expected


def test_banned_members_are_left_out_of_both(counts):
    card, page = counts([("a", "delivered", 0), ("gone", "failed", 0)], banned=("gone",))
    assert card == page == {"delivered": 1, "partial": 0, "failed": 0, "pending": 0}
