"""Tests for the inventory (endpoints/inventory.py and db/inventory.py).

No database. The real endpoint and query code runs against `FakeDb`, which
answers the few statements db.inventory sends, with row locks, rollback and
the unique indexes, so locking and the counting rules are exercised rather than
re-implemented. Login is overridden per test, so the real role gates run.
"""

import asyncio
import inspect
import uuid
from contextlib import asynccontextmanager
from datetime import datetime, timezone
from unittest.mock import AsyncMock

import asyncpg
import pytest
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient

import db
from core import account_state, push_notify
from core.permissions import ROLE_DEFINITIONS, can, get_permissions_for_role
from core.security import get_current_user
from db import inventory as inventory_db
from db import parts as parts_db
from db import schema
from endpoints import router as api_router
from endpoints.inventory import router as inventory_router, spares_router
from endpoints.parts import row_to_part


def _user(role: str) -> dict:
    return {"sub": f"{role}-1", "role": role}


CAPTAIN = _user("captain")
PROGRAMMER = _user("programming_member")
SHOP_LEAD = _user("manufacturing_lead")


def _now():
    return datetime.now(timezone.utc)


def _violation(constraint: str):
    error = asyncpg.UniqueViolationError("duplicate key")
    error.constraint_name = constraint
    return error


class FakeDb:
    """The tables db.inventory touches, and the people and parts it joins."""

    def __init__(self):
        self.items: dict[str, dict] = {}
        self.changes: list[dict] = []
        self.parts: dict[str, dict] = {}
        self.users: dict[str, dict] = {}
        self.locks: dict[str, asyncio.Lock] = {}
        self.pushes = []
        self.kicks = 0

    def add_item(self, **overrides) -> str:
        item = {
            "id": str(uuid.uuid4()), "name": "Bearing", "quantity": 0, "location": None, "low_at": None,
            "link": None, "note": None, "part_id": None, "ordered_at": None, "ordered_by": None,
            "created_by": "captain-1", "created_at": _now(), "updated_at": _now(), "archived_at": None,
        }
        item.update(overrides)
        self.items[item["id"]] = item
        return item["id"]

    def add_part(self, **overrides) -> str:
        part = {"id": str(uuid.uuid4()), "name": "Axle spacer", "part_number": "3473-27-104",
                "season": 2027, "stage": "made", "archived_at": None}
        part.update(overrides)
        self.parts[part["id"]] = part
        return part["id"]

    def check_unique(self, item):
        for other in self.items.values():
            if other["id"] == item["id"]:
                continue
            if (item["archived_at"] is None and other["archived_at"] is None
                    and other["name"].lower() == item["name"].lower()):
                raise _violation("inventory_items_name_key")
            if item["part_id"] and other["part_id"] == item["part_id"]:
                raise _violation("inventory_items_part_id_key")

    def person(self, user_id):
        """(id, name) as the queries show it: nothing for a banned member."""
        user = self.users.get(user_id, {})
        return (None, None) if user.get("banned_at") else (user_id, user.get("display_name"))

    def joined(self, item):
        part = self.parts.get(item["part_id"], {})
        ordered_by, ordered_by_name = self.person(item["ordered_by"])
        created_by, created_by_name = self.person(item["created_by"])
        return {
            **item, "part_name": part.get("name"), "part_number": part.get("part_number"),
            "ordered_by": ordered_by, "ordered_by_name": ordered_by_name,
            "created_by": created_by, "created_by_name": created_by_name,
        }


class FakeConn:
    def __init__(self, store: FakeDb):
        self.db = store
        self.held: list[asyncio.Lock] = []
        self.undo: list = []

    @asynccontextmanager
    async def transaction(self):
        try:
            yield
        except BaseException:
            for restore in reversed(self.undo):
                restore()
            raise
        finally:
            self.undo = []
            while self.held:
                self.held.pop().release()

    async def _lock(self, key):
        lock = self.db.locks.setdefault(key, asyncio.Lock())
        if lock not in self.held:
            await lock.acquire()
            self.held.append(lock)

    def _write(self, item_id, **values):
        item = self.db.items[item_id]
        before = dict(item)
        self.db.check_unique({**item, **values})
        item.update(values)
        self.undo.append(lambda: item.update(before))

    def _insert(self, values: dict) -> str:
        item_id = str(uuid.uuid4())
        self.db.check_unique({"id": item_id, "archived_at": None, "part_id": None, **values})
        self.db.add_item(id=item_id, **values)
        self.undo.append(lambda: self.db.items.pop(item_id))
        return item_id

    async def fetch(self, sql, *args):
        if "FROM inventory_changes h" in sql:
            rows = [c for c in reversed(self.db.changes) if c["item_id"] == str(args[0])][:args[1]]
            return [{**c, "by_user": self.db.person(c["by_user"])[0], "by_name": self.db.person(c["by_user"])[1]}
                    for c in rows]
        archived = "i.archived_at IS NOT NULL" in sql
        rows = [i for i in self.db.items.values() if (i["archived_at"] is not None) == archived]
        return [self.db.joined(i) for i in sorted(rows, key=lambda i: i["name"].lower())]

    async def fetchrow(self, sql, *args):
        sql = " ".join(sql.split())
        if sql.startswith("INSERT INTO inventory_items (name, part_id"):
            name, part_id, by = args
            return dict(self.db.items[self._insert({"name": name, "part_id": str(part_id), "created_by": by})])
        if "FROM parts WHERE id = $1 FOR NO KEY UPDATE" in sql:
            await self._lock(str(args[0]))
            part = self.db.parts.get(str(args[0]))
            return dict(part) if part else None
        if sql.endswith("WHERE i.id = $1"):
            item = self.db.items.get(str(args[0]))
            return self.db.joined(item) if item else None
        assert sql.endswith("FOR UPDATE"), sql
        if "WHERE id = $1" in sql:
            found = self.db.items.get(str(args[0]))
        elif "WHERE part_id = $1" in sql:
            found = next((i for i in self.db.items.values() if i["part_id"] == str(args[0])), None)
        else:
            found = next((i for i in self.db.items.values()
                          if i["name"].lower() == args[0].lower() and i["archived_at"] is None), None)
        if found is None:
            return None
        await self._lock(found["id"])
        row = dict(found)
        # Give anyone not waiting on the lock the chance to overwrite this read.
        await asyncio.sleep(0)
        return row

    async def fetchval(self, sql, *args):
        if sql.startswith("SELECT id FROM inventory_items WHERE lower(name)"):
            return next((i["id"] for i in self.db.items.values()
                         if i["name"].lower() == args[0].lower() and i["archived_at"] is None), None)
        if sql.startswith("SELECT name FROM inventory_items"):
            item = self.db.items.get(str(args[0]))
            return item["name"] if item else None
        assert sql.startswith("INSERT INTO inventory_items ("), sql
        columns = sql[sql.index("(") + 1:sql.index(")")].split(", ")
        return self._insert(dict(zip(columns, args)))

    async def execute(self, sql, *args):
        sql = " ".join(sql.split())
        if sql.startswith("INSERT INTO inventory_changes"):
            item_id, delta, after, by = args
            change = {"id": len(self.db.changes) + 1, "item_id": str(item_id), "delta": delta,
                      "quantity_after": after, "by_user": by, "created_at": _now()}
            self.db.changes.append(change)
            self.undo.append(lambda: self.db.changes.remove(change))
            return
        item = self.db.items.get(str(args[0]))
        if item is None:
            return
        key = item["id"]
        if "SET quantity = $2" in sql:
            arrived = {"ordered_at": None, "ordered_by": None} if args[2] else {}
            self._write(key, quantity=args[1], updated_at=_now(), **arrived)
        elif "SET part_id = $2" in sql:
            self._write(key, part_id=str(args[1]))
        elif "SET ordered_at = CASE" in sql:
            self._write(key, ordered_at=_now() if args[1] else None, ordered_by=args[2] if args[1] else None)
        elif "SET archived_at = now()" in sql:
            if item["archived_at"] is None:
                self._write(key, archived_at=_now())
        elif "SET archived_at = NULL" in sql:
            if item["archived_at"] is not None:
                self._write(key, archived_at=None)
        else:
            assignments = sql.split("SET ")[1].split(", updated_at")[0].split(", ")
            self._write(key, **{a.split(" = ")[0]: value for a, value in zip(assignments, args[1:])})


@pytest.fixture
def store(monkeypatch):
    fake = FakeDb()

    @asynccontextmanager
    async def connection(_name):
        yield FakeConn(fake)

    async def enqueue(conn, push):
        fake.pushes.append(push)
        return 1

    async def recipients(roles, exclude):
        return [u for u, d in fake.users.items()
                if d.get("role") in roles and u != exclude and not d.get("banned_at")]

    monkeypatch.setattr(inventory_db, "db_connection", connection)
    monkeypatch.setattr(inventory_db, "enqueue_push_conn", enqueue)
    monkeypatch.setattr(db, "list_absence_viewer_ids", recipients)
    monkeypatch.setattr(push_notify, "VAPID_PRIVATE_KEY", "key")
    def kick():
        fake.kicks += 1

    monkeypatch.setattr(push_notify, "kick_outbox", kick)
    for role in ("captain", "programming_member", "manufacturing_lead", "operations_lead"):
        fake.users[f"{role}-1"] = {"role": role, "display_name": role.replace("_", " ").title()}
    return fake


@pytest.fixture
def app(monkeypatch):
    monkeypatch.setattr(account_state, "assert_active", AsyncMock())
    fastapi_app = FastAPI()
    fastapi_app.include_router(spares_router, prefix="/parts")
    fastapi_app.include_router(inventory_router, prefix="/inventory")
    return fastapi_app


def _as(app: FastAPI, user: dict = PROGRAMMER) -> TestClient:
    app.dependency_overrides[get_current_user] = lambda: user
    return TestClient(app)


def _count(app, item, user=PROGRAMMER, **body):
    return _as(app, user).post(f"/inventory/{item}/count", json=body)


# ── Who may do what ─────────────────────────────────────────────────────

def _expected_flags(role: str) -> tuple[bool, bool, bool]:
    """(see, stock, archive)"""
    if role == "visitor":
        return False, False, False
    if role == "alumni":
        return True, False, False
    archive = role in ("captain", "mentor", "cad_member", "manufacturing_member") or role.endswith("_lead")
    return True, True, archive


@pytest.mark.parametrize("role", list(ROLE_DEFINITIONS))
def test_every_route_enforces_the_permissions(app, store, role):
    see, stock, archive = _expected_flags(role)
    item = store.add_item(quantity=5)
    part = store.add_part()
    client = _as(app, _user(role))

    def expect(resp, allowed):
        assert resp.status_code == (200 if allowed else 403), (resp.request.method, resp.request.url, resp.text)

    expect(client.get("/inventory"), see)
    expect(client.get(f"/inventory/{item}"), see)
    expect(client.post("/inventory", json={"name": "New"}), stock)
    expect(client.patch(f"/inventory/{item}", json={"location": "Bin 2"}), stock)
    expect(client.post(f"/inventory/{item}/count", json={"delta": -1}), stock)
    expect(client.post(f"/inventory/{item}/order", json={"ordered": True}), stock)
    expect(client.post(f"/parts/{part}/spares", json={"quantity": 1}), stock)
    expect(client.post(f"/inventory/{item}/archive"), archive)
    expect(client.post(f"/inventory/{item}/restore"), archive)


def test_counting_needs_both_task_and_part_access(app, store, monkeypatch):
    role = get_permissions_for_role("programming_member")
    monkeypatch.setitem(ROLE_DEFINITIONS, "programming_member", {**role, "parts": {"view": False}})
    item = store.add_item(quantity=1)
    assert _count(app, item, delta=-1).status_code == 403
    assert not can(get_permissions_for_role("programming_member"), "parts.view")


def test_banned_or_pending_accounts_are_refused(app, store):
    account_state.assert_active.side_effect = HTTPException(status_code=403, detail="Account banned")
    assert _as(app, CAPTAIN).get("/inventory").status_code == 403


# ── Adding and editing ──────────────────────────────────────────────────

def test_add_with_only_a_name(app, store):
    body = _as(app).post("/inventory", json={"name": "  608 bearing  "}).json()
    assert body["name"] == "608 bearing"
    assert (body["quantity"], body["location"], body["low_at"], body["link"], body["note"]) == (0, None, None, None, None)
    assert body["created_by_name"] == "Programming Member"
    # Nothing was counted, so there is no history and nobody is told.
    assert store.changes == [] and store.pushes == []


def test_adding_with_a_quantity_starts_the_history(app, store):
    body = _as(app).post("/inventory", json={"name": "Zip ties", "quantity": 40, "location": " Cart "}).json()
    assert body["location"] == "Cart"
    changes = _as(app).get(f"/inventory/{body['id']}").json()["changes"]
    assert [(c["delta"], c["quantity_after"], c["by_name"]) for c in changes] == [(40, 40, "Programming Member")]


def test_a_name_already_there_is_a_409_with_the_other_items_id(app, store):
    item = store.add_item(name="608 Bearing")
    resp = _as(app).post("/inventory", json={"name": " 608 bearing ", "quantity": 3})
    assert resp.status_code == 409
    assert resp.json() == {"detail": "That's already in the inventory", "id": item}
    assert len(store.items) == 1 and store.changes == []


def test_renaming_onto_another_item_is_the_same_409(app, store):
    first = store.add_item(name="M3 bolt")
    second = store.add_item(name="M4 bolt")
    resp = _as(app).patch(f"/inventory/{second}", json={"name": "m3 BOLT"})
    assert resp.status_code == 409 and resp.json()["id"] == first
    # Fixing its own casing is fine.
    assert _as(app).patch(f"/inventory/{second}", json={"name": "M4 Bolt"}).json()["name"] == "M4 Bolt"


def test_an_archived_name_is_free_but_blocks_restoring_over_the_new_one(app, store):
    old = store.add_item(name="Hex shaft", archived_at=_now())
    new = _as(app).post("/inventory", json={"name": "Hex shaft"}).json()["id"]
    resp = _as(app, CAPTAIN).post(f"/inventory/{old}/restore")
    assert resp.status_code == 409 and resp.json()["id"] == new


def test_an_archived_item_leaves_the_list_and_cannot_be_changed(app, store):
    item = store.add_item(quantity=3)
    assert _as(app, CAPTAIN).post(f"/inventory/{item}/archive").json()["archived_at"]
    assert _as(app).get("/inventory").json() == []
    assert [i["id"] for i in _as(app).get("/inventory?archived=true").json()] == [item]
    for resp in (
        _count(app, item, delta=-1),
        _as(app).patch(f"/inventory/{item}", json={"note": "x"}),
        _as(app).post(f"/inventory/{item}/order", json={"ordered": True}),
    ):
        assert resp.status_code == 409 and resp.json()["detail"] == "That item is archived"
    assert store.items[item]["quantity"] == 3
    assert _as(app, CAPTAIN).post(f"/inventory/{item}/restore").json()["archived_at"] is None


@pytest.mark.parametrize("body", [
    {"name": "   "}, {"name": None}, {"link": "javascript:alert(1)"}, {"link": "ftp://example.com/x"},
    {"link": "example.com/bearing"}, {"link": "http://[bad"}, {"link": "https://"}, {"link": "http:bearing"}, {"note": "a\u0000b"}, {"location": "x" * 101},
])
def test_bad_text_is_refused(app, store, body):
    item = store.add_item()
    assert _as(app).patch(f"/inventory/{item}", json=body).status_code == 400
    assert store.items[item]["name"] == "Bearing"


def test_fields_can_be_set_and_cleared(app, store):
    item = store.add_item()
    body = _as(app).patch(f"/inventory/{item}", json={"link": "https://example.com/b", "low_at": 4}).json()
    assert (body["link"], body["low_at"]) == ("https://example.com/b", 4)
    body = _as(app).patch(f"/inventory/{item}", json={"link": " ", "low_at": None}).json()
    assert (body["link"], body["low_at"]) == (None, None)


@pytest.mark.parametrize("body", [{"quantity": 2}, {"part_id": str(uuid.uuid4())}, {"ordered_at": None}])
def test_patch_refuses_fields_with_their_own_routes(app, store, body):
    assert _as(app).patch(f"/inventory/{store.add_item()}", json=body).status_code == 422


def test_unknown_and_malformed_ids(app, store):
    missing = uuid.uuid4()
    assert _as(app).get(f"/inventory/{missing}").status_code == 404
    assert _count(app, missing, delta=1).status_code == 404
    assert _as(app).patch(f"/inventory/{missing}", json={"note": "x"}).status_code == 404
    assert _as(app).post(f"/inventory/{missing}/order", json={"ordered": True}).status_code == 404
    assert _as(app).get("/inventory/nope").status_code == 422


# ── Counting ────────────────────────────────────────────────────────────

def test_taking_and_recounting(app, store):
    item = store.add_item(quantity=10)
    assert _count(app, item, delta=-3).json()["quantity"] == 7
    assert _count(app, item, quantity=12).json()["quantity"] == 12
    # Nothing changed, so nothing is recorded.
    assert _count(app, item, quantity=12).status_code == 200
    assert [(c["delta"], c["quantity_after"]) for c in store.changes] == [(-3, 7), (5, 12)]


def test_never_below_zero(app, store):
    item = store.add_item(quantity=2)
    resp = _count(app, item, delta=-3)
    assert resp.status_code == 409 and resp.json()["detail"] == "Only 2 left"
    assert store.items[item]["quantity"] == 2 and store.changes == []
    assert _count(app, item, quantity=-1).status_code == 422
    assert _count(app, item, delta=100_000).status_code == 409


@pytest.mark.parametrize("body", [{}, {"delta": 1, "quantity": 1}])
def test_a_count_says_one_thing(app, store, body):
    assert _count(app, store.add_item(), **body).status_code == 400


async def test_two_people_taking_one_each_both_count(store):
    item = store.add_item(quantity=5)
    await asyncio.gather(*[db.count_inventory_item(item, -1, None, who) for who in ("a", "b")])
    assert store.items[item]["quantity"] == 3
    assert [c["quantity_after"] for c in store.changes] == [4, 3]


async def test_only_one_of_two_can_take_the_last(store):
    item = store.add_item(quantity=1)
    results = await asyncio.gather(
        *[db.count_inventory_item(item, -1, None, who) for who in ("a", "b")], return_exceptions=True,
    )
    assert sum(isinstance(r, db.NotEnoughStockError) for r in results) == 1
    assert store.items[item]["quantity"] == 0 and len(store.changes) == 1


def test_history_is_the_last_fifty_newest_first(app, store):
    item = store.add_item(quantity=60)
    client = _as(app)
    for _ in range(55):
        client.post(f"/inventory/{item}/count", json={"delta": -1})
    changes = client.get(f"/inventory/{item}").json()["changes"]
    assert len(changes) == 50
    assert (changes[0]["quantity_after"], changes[-1]["quantity_after"]) == (5, 54)


def test_banned_members_are_masked(app, store):
    item = store.add_item(quantity=3, created_by="programming_member-1")
    _count(app, item, delta=-1)
    _as(app).post(f"/inventory/{item}/order", json={"ordered": True})
    store.users["programming_member-1"]["banned_at"] = _now()
    body = _as(app, CAPTAIN).get(f"/inventory/{item}").json()
    for key in ("created_by", "created_by_name", "ordered_by", "ordered_by_name"):
        assert body[key] is None, key
    assert (body["changes"][0]["by_user"], body["changes"][0]["by_name"]) == (None, None)
    # The stored rows are left alone.
    assert store.changes[0]["by_user"] == "programming_member-1"


def test_the_queries_mask_banned_people():
    for column in ("i.ordered_by", "o.display_name", "i.created_by", "c.display_name"):
        assert f"banned_at IS NULL THEN {column}" in inventory_db._SELECT_ITEM
    history = " ".join(inventory_db._SELECT_CHANGES.split())
    assert "CASE WHEN u.banned_at IS NULL THEN h.by_user END AS by_user" in history
    assert "CASE WHEN u.banned_at IS NULL THEN u.display_name END AS by_name" in history
    assert "ORDER BY h.id DESC LIMIT $2" in history


# ── A name freed between the clash and the lookup ───────────────────────

def _clash(monkeypatch, times):
    """Make the next `times` inserts hit the name index with no item to show for it."""
    insert, left = FakeConn._insert, [times]

    def clashing(self, values):
        if left[0]:
            left[0] -= 1
            raise _violation("inventory_items_name_key")
        return insert(self, values)

    monkeypatch.setattr(FakeConn, "_insert", clashing)


def test_a_name_freed_meanwhile_is_written_again(app, store, monkeypatch):
    _clash(monkeypatch, 1)
    assert _as(app).post("/inventory", json={"name": "Hex shaft"}).json()["name"] == "Hex shaft"


def test_a_clash_with_nothing_to_open_carries_no_id(app, store, monkeypatch):
    _clash(monkeypatch, 2)
    resp = _as(app).post("/inventory", json={"name": "Hex shaft"})
    assert resp.status_code == 409 and resp.json() == {"detail": "That's already in the inventory"}


# ── Ordering and running low ────────────────────────────────────────────

@pytest.mark.parametrize("quantity,low_at,ordered,expected", [
    (0, None, None, True), (1, None, None, False), (4, 4, None, True), (5, 4, None, False),
    (0, 0, None, True), (0, None, datetime(2027, 1, 1), False),
])
def test_needs_ordering(quantity, low_at, ordered, expected):
    assert db.needs_order(quantity, low_at, ordered) is expected


def test_order_keeps_who_first_did_and_arrival_clears_it(app, store):
    item = store.add_item()
    first = _as(app).post(f"/inventory/{item}/order", json={"ordered": True}).json()
    assert first["ordered_by_name"] == "Programming Member" and first["ordered_at"]
    again = _as(app, CAPTAIN).post(f"/inventory/{item}/order", json={"ordered": True}).json()
    assert (again["ordered_by"], again["ordered_at"]) == (first["ordered_by"], first["ordered_at"])
    arrived = _count(app, item, delta=20).json()
    assert (arrived["quantity"], arrived["ordered_at"], arrived["ordered_by"]) == (20, None, None)


def test_a_recount_upwards_is_not_a_delivery(app, store):
    item = store.add_item(quantity=3, low_at=10, ordered_at=_now(), ordered_by="captain-1")
    body = _count(app, item, quantity=4).json()
    assert body["ordered_at"] and body["ordered_by"] == "captain-1"
    assert store.pushes == []


def test_taking_stock_keeps_the_order_mark_and_it_can_be_undone(app, store):
    # This take crosses the threshold, which says nothing while it is on the way.
    item = store.add_item(quantity=5, low_at=4, ordered_at=_now(), ordered_by="captain-1")
    assert _count(app, item, delta=-1).json()["ordered_at"]
    assert store.pushes == [] and store.kicks == 0
    assert _as(app).post(f"/inventory/{item}/order", json={"ordered": False}).json()["ordered_at"] is None


def test_running_low_is_pushed_once_to_the_two_leads(app, store):
    item = store.add_item(name="608 bearing", quantity=6, low_at=4)
    _count(app, item, delta=-1)
    assert store.pushes == []
    _count(app, item, delta=-1)
    [push] = store.pushes
    assert (push.category, push.title, push.body) == ("low_stock", "Running low", "608 bearing, 4 left")
    assert sorted(push.user_ids) == ["manufacturing_lead-1", "operations_lead-1"]
    assert push.url == "/parts?view=inventory"
    _count(app, item, delta=-1)
    _count(app, item, quantity=0)
    assert len(store.pushes) == 1 and store.kicks == 1


def test_a_recount_can_run_it_low_and_so_can_running_out(app, store):
    _count(app, store.add_item(name="Bolt", quantity=50, low_at=10), quantity=2)
    _count(app, store.add_item(name="Motor", quantity=1), delta=-1)
    assert [p.body for p in store.pushes] == ["Bolt, 2 left", "Motor, 0 left"]


def test_a_part_delivery_that_is_still_low_says_nothing(app, store):
    item = store.add_item(quantity=0, low_at=10, ordered_at=_now())
    _count(app, item, delta=3)
    assert store.pushes == []


def test_raising_the_threshold_over_the_stock_tells_once(app, store):
    item = store.add_item(name="Bolt", quantity=5)
    client = _as(app)
    client.patch(f"/inventory/{item}", json={"low_at": 4})
    assert store.pushes == []
    client.patch(f"/inventory/{item}", json={"low_at": 9, "name": "M3 bolt"})
    assert [p.body for p in store.pushes] == ["M3 bolt, 5 left"] and store.kicks == 1
    client.patch(f"/inventory/{item}", json={"low_at": 20})
    _count(app, item, delta=-1)
    assert len(store.pushes) == 1


def test_raising_the_threshold_of_something_on_order_says_nothing(app, store):
    item = store.add_item(quantity=5, ordered_at=_now())
    _as(app).patch(f"/inventory/{item}", json={"low_at": 9})
    assert store.pushes == []


def test_taking_the_order_mark_off_a_low_item_tells(app, store):
    item = store.add_item(name="Belt", quantity=5, low_at=2, ordered_at=_now())
    _count(app, item, delta=-4)
    assert store.pushes == []
    for _ in range(2):
        _as(app).post(f"/inventory/{item}/order", json={"ordered": False})
    assert [p.body for p in store.pushes] == ["Belt, 1 left"] and store.kicks == 1


def test_taking_the_order_mark_off_a_stocked_item_says_nothing(app, store):
    item = store.add_item(quantity=5, ordered_at=_now())
    _as(app).post(f"/inventory/{item}/order", json={"ordered": False})
    assert store.pushes == []


def test_the_person_counting_is_not_told(app, store):
    _count(app, store.add_item(quantity=1), user=SHOP_LEAD, delta=-1)
    [push] = store.pushes
    assert push.user_ids == ["operations_lead-1"]


def test_low_stock_is_a_category_people_can_turn_off():
    assert "low_stock" in db.PUSH_CATEGORIES


# ── Spares of a part ────────────────────────────────────────────────────

def _spares(app, part, quantity=2, user=PROGRAMMER):
    return _as(app, user).post(f"/parts/{part}/spares", json={"quantity": quantity})


def test_spares_make_the_item_once_then_add_to_it(app, store):
    part = store.add_part()
    first = _spares(app, part).json()
    assert (first["name"], first["quantity"], first["part_id"]) == ("Axle spacer", 2, part)
    assert (first["part_name"], first["part_number"]) == ("Axle spacer", "3473-27-104")
    # A renamed item is still that part's.
    _as(app).patch(f"/inventory/{first['id']}", json={"name": "Spacers"})
    second = _spares(app, part, 3).json()
    assert (second["id"], second["name"], second["quantity"]) == (first["id"], "Spacers", 5)
    assert [c["delta"] for c in store.changes] == [2, 3]


def test_spares_are_a_delivery(app, store):
    part = store.add_part()
    store.add_item(name="Spacers", part_id=part, ordered_at=_now(), ordered_by="captain-1")
    assert _spares(app, part).json()["ordered_at"] is None


def test_spares_stop_at_the_most_an_item_holds(app, store):
    part = store.add_part()
    item = store.add_item(name="Spacers", part_id=part, quantity=inventory_db.MAX_QUANTITY)
    assert _spares(app, part, 1).status_code == 409
    assert store.items[item]["quantity"] == inventory_db.MAX_QUANTITY


def test_spares_try_again_when_the_name_is_taken_meanwhile(app, store, monkeypatch):
    item = store.add_item(name="Axle spacer", quantity=1)
    fetchrow, missed = FakeConn.fetchrow, []

    async def unseen_once(self, sql, *args):
        # The first look happens before the other person's item is there.
        if "WHERE lower(name) = lower($1)" in sql and not missed:
            missed.append(True)
            return None
        return await fetchrow(self, sql, *args)

    monkeypatch.setattr(FakeConn, "fetchrow", unseen_once)
    body = _spares(app, store.add_part()).json()
    assert (body["id"], body["quantity"]) == (item, 3) and len(store.items) == 1


def test_a_long_part_name_makes_room_for_what_tells_it_apart(app, store):
    long = "x" * 200
    names = [_spares(app, store.add_part(name=long, part_number=None)).json() for _ in range(3)]
    assert [len(n["name"]) for n in names] == [200, 200, 200]
    assert names[1]["name"].endswith(" (2027)") and names[2]["name"].endswith(" (2027, 2)")
    resp = _as(app).patch(f"/inventory/{names[2]['id']}", json={"name": names[2]["name"]})
    assert resp.status_code == 200


async def test_two_first_spares_at_once_make_one_item(store):
    part = store.add_part()
    await asyncio.gather(*[db.add_part_spares(part, 1, who) for who in ("a", "b")])
    [item] = store.items.values()
    assert item["quantity"] == 2


def test_spares_join_a_hand_made_item_of_the_same_name(app, store):
    item = store.add_item(name="axle spacer", quantity=1)
    part = store.add_part()
    body = _spares(app, part).json()
    assert (body["id"], body["quantity"], body["part_id"]) == (item, 3, part)


def test_another_parts_name_gets_a_number_to_tell_them_apart(app, store):
    names = [_spares(app, store.add_part(part_number=n)).json()["name"] for n in ("3473-26-104", "3473-27-104", None)]
    assert names == ["Axle spacer", "Axle spacer (3473-27-104)", "Axle spacer (2027)"]
    assert _spares(app, store.add_part(part_number=None)).json()["name"] == "Axle spacer (2027, 2)"


@pytest.mark.parametrize("stage", ["design", "ready", "making"])
def test_only_made_parts_have_spares(app, store, stage):
    resp = _spares(app, store.add_part(stage=stage))
    assert resp.status_code == 409 and store.items == {}


def test_installed_parts_have_spares(app, store):
    assert _spares(app, store.add_part(stage="installed")).status_code == 200


def test_spares_of_a_missing_or_archived_part_or_item(app, store):
    assert _spares(app, uuid.uuid4()).status_code == 404
    assert _spares(app, store.add_part(archived_at=_now())).json()["detail"] == "That part is archived"
    part = store.add_part()
    item = store.add_item(name="Old spacers", part_id=part, archived_at=_now())
    resp = _spares(app, part)
    assert resp.status_code == 409 and resp.json() == {"detail": "That item is archived", "id": item}
    assert _spares(app, part, 0).status_code == 422


def test_a_part_says_what_the_shelf_holds():
    row = {key: None for key in (
        "part_number", "name", "season", "subsystem", "material", "process", "notes", "qty_needed",
        "qty_made", "stage", "source", "created_by", "archived_at",
    )} | {"id": "p", "created_at": _now(), "updated_at": _now(), "inventory_id": None, "inventory_quantity": None}
    assert row_to_part(row, {"sub": "u"})["inventory"] is None
    # None left is still an item to link to.
    assert row_to_part(row | {"inventory_id": "i", "inventory_quantity": 0}, {"sub": "u"})["inventory"] == {"id": "i", "quantity": 0}


# ── Schema ──────────────────────────────────────────────────────────────

async def test_migration_runs_the_shared_ddl():
    conn = AsyncMock()
    await schema._migration_0025_inventory(conn)
    conn.execute.assert_awaited_once_with(schema._INVENTORY_DDL)
    assert (25, schema._migration_0025_inventory) in schema._MIGRATIONS


def test_the_indexes_the_code_relies_on_exist():
    ddl = " ".join(schema._INVENTORY_DDL.split())
    assert (f"CREATE UNIQUE INDEX IF NOT EXISTS {inventory_db._NAME_INDEX} ON inventory_items (lower(name)) "
            "WHERE archived_at IS NULL;") in ddl
    assert ("CREATE UNIQUE INDEX IF NOT EXISTS inventory_items_part_id_key ON inventory_items (part_id) "
            "WHERE part_id IS NOT NULL;") in ddl
    assert "quantity INTEGER NOT NULL DEFAULT 0 CHECK (quantity >= 0)," in ddl
    assert "execute(_INVENTORY_DDL)" in inspect.getsource(schema.init_db)


def test_the_app_serves_the_routes():
    app = FastAPI()
    app.include_router(api_router)
    paths = app.openapi()["paths"]
    assert "/inventory/{item_id}/count" in paths and "/parts/{part_id}/spares" in paths


def test_a_part_is_joined_to_its_live_item():
    query = " ".join(parts_db._SELECT_PART.split())
    assert "s.id AS inventory_id, s.quantity AS inventory_quantity" in query
    assert "LEFT JOIN inventory_items s ON s.part_id = p.id AND s.archived_at IS NULL" in query
