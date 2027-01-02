"""Endpoint-level tests for parts (endpoints/parts.py) and their links to tasks
(the parts routes in endpoints/tasks.py).

No database: the `db.*` calls are monkeypatched to an in-memory store that
extends the tasks tests' FakeStore with parts and task links, raising the same
typed errors as db/parts.py. Login is overridden per test, so the real role
gates run.
"""

import json
import uuid
from contextlib import asynccontextmanager
from datetime import datetime, timezone
from unittest.mock import AsyncMock
from zoneinfo import ZoneInfo

import asyncpg
import pytest
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient

import db
from core import account_state, push_notify
from core.permissions import ROLE_DEFINITIONS, can, get_permissions_for_role
from core.security import get_current_user
from db import parts as parts_db
from db import schema
from db import tasks as tasks_db
from db.parts import create_part, update_part
from endpoints import parts as parts_endpoints
from endpoints.parts import router as parts_router
from endpoints.tasks import router as tasks_router
from sqlite_db import SqliteConn
from test_tasks_endpoints import FakeStore


def _user(role: str) -> dict:
    return {"sub": f"{role}-1", "role": role}


CAPTAIN = _user("captain")
LEAD = _user("cad_lead")
CAD = _user("cad_member")
SHOP = _user("manufacturing_member")
PROGRAMMER = _user("programming_member")
ALUMNI = _user("alumni")
VISITOR = _user("visitor")


class PartsStore(FakeStore):
    """FakeStore plus the `parts` and `task_parts` tables (see backend/db/parts.py)."""

    def __init__(self):
        super().__init__()
        self.parts: dict[str, dict] = {}
        # (task id, part id) in the order the links were made.
        self.links: list[tuple[str, str]] = []

    def add_part(self, **overrides) -> str:
        now = datetime.now(timezone.utc)
        part = {
            "id": str(uuid.uuid4()), "part_number": None, "name": "Plate", "season": 2027,
            "subsystem": "General", "material": None, "process": None, "notes": None,
            "qty_needed": 1, "qty_made": 0, "stage": "design", "source": "manual",
            "created_by": "captain-1", "archived_at": None, "created_at": now, "updated_at": now,
        }
        part.update(overrides)
        self.parts[part["id"]] = part
        return part["id"]

    def linked(self, task_id: str) -> list[str]:
        return [p for t, p in self.links if t == task_id]

    def _joined_part(self, p: dict) -> dict:
        creator = self.users.get(p["created_by"], {})
        banned = creator.get("banned_at") is not None
        return {
            **p,
            "created_by": None if banned else p["created_by"],
            "created_by_name": None if banned else creator.get("display_name"),
            "task_count": sum(1 for _, part in self.links if part == p["id"]),
        }

    def _joined(self, t: dict) -> dict:
        d = super()._joined(t)
        live = [self.parts[p] for p in self.linked(t["id"]) if self.parts[p]["archived_at"] is None]
        d["part_count"] = len(live)
        d["parts_made_count"] = sum(p["stage"] in ("made", "installed") for p in live)
        return d

    def _check_number(self, part_id, values: dict):
        number = values["part_number"]
        if number is None or values["archived_at"] is not None:
            return
        for other in self.parts.values():
            if (other["id"] != part_id and other["archived_at"] is None and other["season"] == values["season"]
                    and (other["part_number"] or "").lower() == number.lower()):
                raise db.DuplicatePartNumberError

    async def list_parts(self, archived=False):
        rows = [p for p in self.parts.values() if (p["archived_at"] is not None) == archived]
        return [self._joined_part(p) for p in reversed(rows)]

    async def get_part(self, part_id):
        p = self.parts.get(str(part_id))
        return self._joined_part(p) if p else None

    async def list_part_tasks(self, part_id):
        return [self.tasks[t] for t, p in self.links if p == str(part_id)]

    async def list_part_files(self, part_id):
        return []

    async def find_part_subsystem(self, subsystem, exclude_part_id=None):
        for p in self.parts.values():
            if p["subsystem"].lower() == subsystem.lower() and p["id"] != str(exclude_part_id):
                return p["subsystem"]
        return None

    async def create_part(self, fields, created_by):
        self._check_number(None, {**fields, "archived_at": None})
        part_id = self.add_part(**fields, created_by=created_by, designer_id=created_by)
        return self._joined_part(self.parts[part_id])

    async def list_part_handoffs(self, part_id):
        return []

    async def update_part(self, part_id, fields):
        p = self.parts.get(str(part_id))
        if p is None:
            return None
        if p["archived_at"] is not None:
            raise db.PartArchivedError
        self._check_number(p["id"], {**p, **fields})
        p.update(fields)
        return self._joined_part(p)

    async def progress_part(self, part_id, expected_stage, stage, qty_made, actor_id,
                            qty_delta=None, expected_qty_made=None):
        p = self.parts.get(str(part_id))
        if p is None:
            return None
        if p["archived_at"] is not None:
            raise db.PartArchivedError
        if qty_delta is not None:
            if p["stage"] == "design":
                raise db.StaleStageError(p["stage"], p["qty_made"])
            expected_stage = p["stage"]
            qty_made = max(p["qty_made"] + qty_delta, 0)
            stage = parts_db.stage_after_count(expected_stage, p["qty_made"], qty_made, p["qty_needed"])
        elif p["stage"] != expected_stage or expected_qty_made not in (None, p["qty_made"]):
            raise db.StaleStageError(p["stage"], p["qty_made"])
        quantity = p["qty_made"] if qty_made is None else qty_made
        if stage == "made" and p["stage"] != "made":
            quantity = max(quantity, p["qty_needed"])
        p["stage"] = stage or p["stage"]
        p["qty_made"] = quantity
        return self._joined_part(p)

    async def set_part_archived(self, part_id, archived):
        p = self.parts.get(str(part_id))
        if p is None:
            return None
        if archived:
            p["archived_at"] = p["archived_at"] or datetime.now(timezone.utc)
        elif p["archived_at"] is not None:
            self._check_number(p["id"], {**p, "archived_at": None})
            p["archived_at"] = None
        return self._joined_part(p)

    def _check_links(self, part_ids: list[str]):
        # The real insert counts rows against ids, so the caller must collapse repeats.
        assert len(set(part_ids)) == len(part_ids), "duplicate part ids"
        if any(p not in self.parts for p in part_ids):
            raise db.PartLinkError("unknown")
        if any(self.parts[p]["archived_at"] is not None for p in part_ids):
            raise db.PartLinkError("archived")

    async def list_task_parts(self, task_id):
        return [
            self._joined_part(self.parts[p]) for p in self.linked(task_id) if self.parts[p]["archived_at"] is None
        ]

    async def link_task_parts(self, task_id, part_ids, added_by):
        if task_id not in self.tasks:
            return False
        ids = [str(p) for p in part_ids]
        self._check_links(ids)
        self.links.extend((task_id, p) for p in ids if (task_id, p) not in self.links)
        self.tasks[task_id]["uses_parts"] = True
        return True

    async def unlink_task_part(self, task_id, part_id):
        if (task_id, str(part_id)) in self.links:
            self.links.remove((task_id, str(part_id)))

    async def update_task(self, task_id, fields):
        t = self.tasks.get(task_id)
        live = any(self.parts[p]["archived_at"] is None for p in self.linked(task_id))
        if t is not None and fields.get("uses_parts") is False and live:
            raise db.PartsStillLinkedError
        return await super().update_task(task_id, fields)

    async def create_task(self, title, area, bucket, priority, due_date, assignee_id, created_by, event_key=None,
                          part_ids=None, uses_parts=False):
        # One transaction: bad links must leave no task behind.
        ids = [str(p) for p in part_ids or []]
        self._check_links(ids)
        row = await super().create_task(
            title, area, bucket, priority, due_date, assignee_id, created_by, event_key,
            uses_parts=uses_parts or bool(ids),
        )
        self.links.extend((row["id"], p) for p in ids)
        return self._joined(self.tasks[row["id"]])


@pytest.fixture
def store(monkeypatch):
    fake = PartsStore()
    for name in (
        "get_task", "find_task_area", "create_task", "update_task", "get_user", "get_comp_event",
        "list_parts", "get_part", "list_part_tasks", "find_part_subsystem", "create_part", "update_part",
        "progress_part", "set_part_archived", "list_task_parts", "link_task_parts", "unlink_task_part",
        "list_part_files", "list_part_handoffs",
    ):
        monkeypatch.setattr(db, name, getattr(fake, name))
    monkeypatch.setattr(push_notify, "queue_push_later", lambda *a, **k: fake.pushes.append(a))
    return fake


@pytest.fixture
def app(monkeypatch):
    monkeypatch.setattr(account_state, "assert_active", AsyncMock())
    fastapi_app = FastAPI()
    fastapi_app.include_router(parts_router, prefix="/parts")
    fastapi_app.include_router(tasks_router, prefix="/tasks")
    return fastapi_app


def _as(app: FastAPI, user: dict) -> TestClient:
    app.dependency_overrides[get_current_user] = lambda: user
    return TestClient(app)


def _progress(app, user, part_id, **body):
    return _as(app, user).post(f"/parts/{part_id}/progress", json=body)


# ── The permission table ────────────────────────────────────────────────

def _expected_flags(role: str) -> tuple[bool, bool, bool, bool]:
    """(view, edit, make, release)"""
    if role == "visitor":
        return False, False, False, False
    if role in ("captain", "mentor") or role.endswith("_lead"):
        return True, True, True, True
    if role == "cad_member":
        return True, True, False, False
    if role == "manufacturing_member":
        return True, True, True, False
    return True, False, False, False


@pytest.mark.parametrize("role", list(ROLE_DEFINITIONS))
def test_every_role_has_the_documented_part_permissions(role):
    perms = get_permissions_for_role(role)
    flags = tuple(can(perms, f"parts.{p}") for p in ("view", "edit", "make", "release"))
    assert flags == _expected_flags(role)


@pytest.mark.parametrize("role", list(ROLE_DEFINITIONS))
def test_every_route_enforces_the_permissions(app, store, role):
    view, edit, make, _release = _expected_flags(role)
    user = _user(role)
    design = store.add_part()
    ready = store.add_part(stage="ready")
    client = _as(app, user)

    def expect(resp, allowed):
        assert resp.status_code == (200 if allowed else 403), (resp.request.method, resp.request.url, resp.text)

    expect(client.get("/parts"), view)
    expect(client.get(f"/parts/{design}"), view)
    expect(client.post("/parts", json={"name": "New"}), edit)
    expect(client.patch(f"/parts/{design}", json={"name": "Renamed"}), edit)
    expect(client.post(f"/parts/{ready}/progress", json={"expected_stage": "ready", "qty_made": 1}), make)
    expect(client.post(f"/parts/{ready}/progress", json={"expected_stage": "ready", "stage": "making"}), make)
    expect(client.post(f"/parts/{design}/progress", json={"expected_stage": "design", "stage": "ready"}), edit)
    expect(client.post(f"/parts/{design}/archive"), edit)
    expect(client.post(f"/parts/{design}/restore"), edit)


def test_alumni_are_read_only(app, store):
    part = store.add_part()
    task = store.add_task(created_by="alumni-1")
    client = _as(app, ALUMNI)
    assert client.get("/parts").status_code == 200
    assert client.get(f"/tasks/{task}/parts").status_code == 200
    # Even on a task they created before leaving.
    assert client.post(f"/tasks/{task}/parts", json={"part_ids": [part]}).status_code == 403
    assert client.delete(f"/tasks/{task}/parts/{part}").status_code == 403


def test_visitor_cannot_see_a_tasks_parts(app, store):
    task = store.add_task()
    assert _as(app, VISITOR).get(f"/tasks/{task}/parts").status_code == 403


def test_banned_or_pending_accounts_are_refused(app, store):
    account_state.assert_active.side_effect = HTTPException(status_code=403, detail="Account banned")
    assert _as(app, CAPTAIN).get("/parts").status_code == 403


# ── Creating and editing ────────────────────────────────────────────────

def test_create_with_only_a_name(app, store):
    store.add_user("cad_member-1", "Cad One", role="cad_member")
    resp = _as(app, CAD).post("/parts", json={"name": "  Side plate  "})
    assert resp.status_code == 200
    body = resp.json()
    assert body["name"] == "Side plate"
    assert body["part_number"] is None
    assert body["season"] == parts_endpoints.current_season()
    assert (body["subsystem"], body["qty_needed"], body["qty_made"]) == ("General", 1, 0)
    assert (body["stage"], body["source"], body["task_count"], body["archived_at"]) == ("design", "manual", 0, None)
    assert (body["created_by"], body["created_by_name"]) == ("cad_member-1", "Cad One")


def test_create_trims_and_blanks_become_null(app, store):
    body = _as(app, CAD).post("/parts", json={
        "name": "Plate", "part_number": " 3473-27-101 ", "material": "  ", "notes": "", "subsystem": " ",
        "process": "mill", "season": 2026, "qty_needed": 4,
    }).json()
    assert body["part_number"] == "3473-27-101"
    assert body["material"] is None and body["notes"] is None
    assert (body["subsystem"], body["process"], body["season"], body["qty_needed"]) == ("General", "mill", 2026, 4)


@pytest.mark.parametrize("body, code", [
    ({}, 422),
    ({"name": "   "}, 400),
    ({"name": None}, 422),
    ({"name": "P", "process": "waterjet"}, 400),
    # The team has no sheet metal tools.
    ({"name": "P", "process": "sheet_metal"}, 400),
    ({"name": "P", "qty_needed": 0}, 422),
    ({"name": "P", "qty_needed": 100001}, 422),
    ({"name": "P", "season": 1991}, 422),
    ({"name": "P", "season": 2101}, 422),
    ({"name": "P", "stage": "ready"}, 422),
    ({"name": "P", "qty_made": 1}, 422),
    ({"name": "P", "source": "solidworks"}, 422),
])
def test_create_rejects_bad_bodies(app, store, body, code):
    assert _as(app, CAD).post("/parts", json=body).status_code == code
    assert not store.parts


def test_duplicate_numbers_differing_only_in_case(app, store):
    client = _as(app, CAD)
    assert client.post("/parts", json={"name": "A", "part_number": "abc-1", "season": 2027}).status_code == 200
    resp = client.post("/parts", json={"name": "B", "part_number": "ABC-1", "season": 2027})
    assert resp.status_code == 409
    # The same number in another season is a different part.
    assert client.post("/parts", json={"name": "B", "part_number": "ABC-1", "season": 2028}).status_code == 200


def test_parts_without_numbers_never_collide(app, store):
    client = _as(app, CAD)
    for _ in range(2):
        assert client.post("/parts", json={"name": "A", "part_number": " "}).status_code == 200


def test_duplicate_number_on_edit_and_restore(app, store):
    first = store.add_part(part_number="X-1")
    second = store.add_part(part_number="X-2")
    assert _as(app, CAD).patch(f"/parts/{second}", json={"part_number": "x-1"}).status_code == 409

    captain = _as(app, CAPTAIN)
    assert captain.post(f"/parts/{first}/archive").status_code == 200
    # An archived part frees its number, and can't take it back once reused.
    assert captain.patch(f"/parts/{second}", json={"part_number": "x-1"}).status_code == 200
    assert captain.post(f"/parts/{first}/restore").status_code == 409


def test_subsystem_adopts_existing_spelling(app, store):
    part = store.add_part(subsystem="Intake")
    client = _as(app, CAD)
    assert client.post("/parts", json={"name": "A", "subsystem": "intake"}).json()["subsystem"] == "Intake"
    # A part alone in its subsystem can still have the casing fixed.
    only = store.add_part(subsystem="arm")
    assert client.patch(f"/parts/{only}", json={"subsystem": "Arm"}).json()["subsystem"] == "Arm"
    assert client.patch(f"/parts/{part}", json={"subsystem": None}).json()["subsystem"] == "General"


def test_patch_applies_only_what_was_sent(app, store):
    part = store.add_part(name="Old", material="6061", notes="keep", part_number="N-1")
    body = _as(app, CAD).patch(f"/parts/{part}", json={"name": "New", "part_number": ""}).json()
    assert (body["name"], body["part_number"], body["material"], body["notes"]) == ("New", None, "6061", "keep")


def test_empty_patch_returns_the_part(app, store):
    part = store.add_part(name="Same")
    assert _as(app, CAD).patch(f"/parts/{part}", json={}).json()["name"] == "Same"


@pytest.mark.parametrize("field, limit", [
    ("part_number", 100), ("name", 200), ("subsystem", 100), ("material", 100), ("notes", 5000),
])
def test_text_fields_are_limited(app, store, field, limit):
    client = _as(app, CAD)
    part = store.add_part()
    assert client.post("/parts", json={"name": "P", field: "x" * (limit + 1)}).status_code == 400
    assert client.patch(f"/parts/{part}", json={field: "x" * (limit + 1)}).status_code == 400
    assert client.patch(f"/parts/{part}", json={field: "x" * limit}).status_code == 200


@pytest.mark.parametrize("field", ["name", "part_number", "subsystem", "material", "notes", "process"])
@pytest.mark.parametrize("bad", ["\\u0000", "\\ud800"], ids=["nul", "surrogate"])
def test_text_the_database_cannot_store_is_refused(app, store, field, bad):
    client = _as(app, CAD)
    part = store.add_part()
    # Sent as raw JSON: the client can't encode a lone surrogate itself.
    fields = {"name": "P", field: "a?b"}
    raw = json.dumps(fields).replace("?", bad)
    headers = {"content-type": "application/json"}
    assert client.post("/parts", content=raw, headers=headers).status_code == 400
    assert client.patch(f"/parts/{part}", content=raw, headers=headers).status_code == 400
    assert len(store.parts) == 1


@pytest.mark.parametrize("body, code", [
    ({"name": None}, 400),
    ({"name": " "}, 400),
    ({"season": None}, 400),
    ({"qty_needed": None}, 400),
    ({"qty_needed": 0}, 422),
    ({"process": "waterjet"}, 400),
    ({"stage": "ready"}, 422),
    ({"qty_made": 2}, 422),
    ({"source": "solidworks"}, 422),
])
def test_patch_rejects_bad_bodies(app, store, body, code):
    part = store.add_part()
    assert _as(app, CAD).patch(f"/parts/{part}", json=body).status_code == code
    assert (store.parts[part]["stage"], store.parts[part]["qty_made"]) == ("design", 0)


def test_unknown_part_is_404_and_a_malformed_id_422(app, store):
    client = _as(app, CAPTAIN)
    missing = uuid.uuid4()
    assert client.get(f"/parts/{missing}").status_code == 404
    assert client.patch(f"/parts/{missing}", json={"name": "x"}).status_code == 404
    assert client.post(f"/parts/{missing}/archive").status_code == 404
    assert client.post(f"/parts/{missing}/restore").status_code == 404
    assert _progress(app, CAPTAIN, missing, expected_stage="ready", stage="making").status_code == 404
    assert client.get("/parts/not-a-uuid").status_code == 422


@pytest.mark.parametrize("now, season", [
    (datetime(2026, 8, 31, 23, 59), 2026),
    (datetime(2026, 9, 1, 0, 0), 2027),
    (datetime(2026, 12, 31, 12, 0), 2027),
    (datetime(2027, 1, 1, 12, 0), 2027),
])
def test_current_season_turns_over_on_september_first_team_time(monkeypatch, now, season):
    team = ZoneInfo("America/Los_Angeles")
    monkeypatch.setattr(push_notify, "TEAM_TZ", team)
    # Passed in as UTC, so the boundary is judged on the team's clock, not the server's.
    assert parts_endpoints.current_season(now.replace(tzinfo=team).astimezone(timezone.utc)) == season


# ── Progress ────────────────────────────────────────────────────────────

@pytest.mark.parametrize("start, target", [("design", "ready"), ("ready", "design")])
def test_anyone_who_edits_parts_marks_them_ready(app, store, start, target):
    for user in (CAD, SHOP, LEAD):
        part = store.add_part(stage=start)
        assert _progress(app, user, part, expected_stage=start, stage=target).json()["stage"] == target
    part = store.add_part(stage=start)
    assert _progress(app, ALUMNI, part, expected_stage=start, stage=target).status_code == 403


@pytest.mark.parametrize("start, target", [("design", "installed"), ("making", "design")])
def test_jumping_between_design_and_a_shop_stage_needs_edit_and_make(app, store, monkeypatch, start, target):
    part = store.add_part(stage=start)
    assert _progress(app, CAD, part, expected_stage=start, stage=target).status_code == 403
    role = ROLE_DEFINITIONS["cad_lead"]
    with monkeypatch.context() as patch:
        patch.setitem(ROLE_DEFINITIONS, "cad_lead", {**role, "parts": {"view": True, "make": True}})
        assert _progress(app, LEAD, part, expected_stage=start, stage=target).status_code == 403
    assert store.parts[part]["stage"] == start
    assert _progress(app, SHOP, part, expected_stage=start, stage=target).json()["stage"] == target


@pytest.mark.parametrize("start, target", [
    ("ready", "making"), ("making", "made"), ("made", "installed"), ("installed", "ready"),
])
def test_other_moves_need_make(app, store, start, target):
    part = store.add_part(stage=start)
    assert _progress(app, CAD, part, expected_stage=start, stage=target).status_code == 403
    assert _progress(app, SHOP, part, expected_stage=start, stage=target).json()["stage"] == target


def test_resending_the_stage_is_not_a_move(app, store):
    part = store.add_part(stage="design")
    resp = _progress(app, SHOP, part, expected_stage="design", stage="design")
    assert resp.status_code == 200 and resp.json()["stage"] == "design"


def test_stale_expected_stage_is_409(app, store):
    part = store.add_part(stage="making")
    resp = _progress(app, SHOP, part, expected_stage="ready", stage="made")
    assert resp.status_code == 409
    assert store.parts[part]["stage"] == "making"


@pytest.mark.parametrize("body, code", [
    ({"expected_stage": "ready"}, 400),
    ({"expected_stage": "ready", "stage": None, "qty_made": None}, 400),
    ({"stage": "made"}, 422),
    ({"expected_stage": "ready", "stage": "done"}, 422),
    ({"expected_stage": "ready", "qty_made": -1}, 422),
    ({"expected_stage": "ready", "qty_made": 100001}, 422),
    ({"expected_stage": "ready", "qty_made": 1, "name": "x"}, 422),
])
def test_progress_rejects_bad_bodies(app, store, body, code):
    part = store.add_part(stage="ready")
    assert _as(app, SHOP).post(f"/parts/{part}/progress", json=body).status_code == code


@pytest.mark.parametrize("sent, stored", [(None, 4), (2, 4), (6, 6)])
def test_moving_to_made_raises_quantity_to_what_is_needed(app, store, sent, stored):
    part = store.add_part(stage="making", qty_needed=4, qty_made=1)
    body = _progress(app, SHOP, part, expected_stage="making", stage="made", qty_made=sent).json()
    assert (body["stage"], body["qty_made"]) == ("made", stored)


def test_quantity_alone_never_moves_the_stage(app, store):
    part = store.add_part(stage="making", qty_needed=4)
    for quantity in (4, 9, 0):
        body = _progress(app, SHOP, part, expected_stage="making", qty_made=quantity).json()
        assert (body["stage"], body["qty_made"]) == ("making", quantity)


def test_moving_design_part_with_a_quantity_needs_both(app, store):
    part = store.add_part()
    body = _progress(app, LEAD, part, expected_stage="design", stage="ready", qty_made=1).json()
    assert (body["stage"], body["qty_made"]) == ("ready", 1)


def test_marking_ready_with_a_quantity_is_refused_without_make(app, store):
    part = store.add_part()
    assert _progress(app, CAD, part, expected_stage="design", stage="ready", qty_made=1).status_code == 403
    assert store.parts[part]["stage"] == "design"


# ── Archiving ───────────────────────────────────────────────────────────

def test_archive_and_restore_are_idempotent(app, store):
    part = store.add_part()
    client = _as(app, CAPTAIN)
    first = client.post(f"/parts/{part}/archive").json()["archived_at"]
    assert first and client.post(f"/parts/{part}/archive").json()["archived_at"] == first
    for _ in range(2):
        assert client.post(f"/parts/{part}/restore").json()["archived_at"] is None


def test_archived_parts_are_listed_apart_and_still_readable(app, store):
    live = store.add_part()
    gone = store.add_part(archived_at=datetime.now(timezone.utc))
    client = _as(app, CAD)
    assert [p["id"] for p in client.get("/parts").json()] == [live]
    assert [p["id"] for p in client.get("/parts?archived=true").json()] == [gone]
    assert client.get(f"/parts/{gone}").status_code == 200


def test_archived_parts_cannot_be_edited_progressed_or_linked(app, store):
    part = store.add_part(stage="ready", archived_at=datetime.now(timezone.utc))
    task = store.add_task()
    client = _as(app, CAPTAIN)
    assert client.patch(f"/parts/{part}", json={"name": "x"}).status_code == 409
    assert client.patch(f"/parts/{part}", json={}).status_code == 409
    assert _progress(app, CAPTAIN, part, expected_stage="ready", stage="making").status_code == 409
    assert client.post(f"/tasks/{task}/parts", json={"part_ids": [part]}).status_code == 409
    assert not store.links


def test_a_banned_creator_is_not_named(app, store):
    store.add_user("gone", "Gone", role="cad_lead", banned_at=datetime.now(timezone.utc))
    part = store.add_part(created_by="gone")
    body = _as(app, CAD).get(f"/parts/{part}").json()
    assert body["created_by"] is None and body["created_by_name"] is None


# ── Task links ──────────────────────────────────────────────────────────

def test_several_parts_on_a_task_and_one_part_on_two_tasks(app, store):
    a, b = store.add_part(name="A"), store.add_part(name="B", stage="installed")
    first, second = store.add_task(title="First"), store.add_task(title="Second", status="doing")
    client = _as(app, CAPTAIN)

    resp = client.post(f"/tasks/{first}/parts", json={"part_ids": [a, b, a]})
    assert resp.status_code == 200
    assert [p["id"] for p in resp.json()] == [a, b]
    assert client.post(f"/tasks/{second}/parts", json={"part_ids": [a]}).status_code == 200
    # Repeating a link changes nothing.
    assert len(client.post(f"/tasks/{first}/parts", json={"part_ids": [a]}).json()) == 2
    assert len(store.links) == 3

    detail = client.get(f"/parts/{a}").json()
    assert detail["task_count"] == 2
    assert detail["tasks"] == [
        {"id": first, "title": "First", "status": "todo"}, {"id": second, "title": "Second", "status": "doing"},
    ]
    assert [p["id"] for p in client.get(f"/tasks/{first}/parts").json()] == [a, b]


def test_unlinking_keeps_the_part(app, store):
    part = store.add_part()
    task = store.add_task()
    store.links.append((task, part))
    client = _as(app, CAPTAIN)
    assert client.delete(f"/tasks/{task}/parts/{part}").status_code == 204
    assert client.delete(f"/tasks/{task}/parts/{part}").status_code == 204
    assert not store.links and part in store.parts


def test_an_archived_part_can_be_unlinked(app, store):
    part = store.add_part(archived_at=datetime.now(timezone.utc))
    task = store.add_task()
    store.links.append((task, part))
    client = _as(app, CAPTAIN)
    assert client.get(f"/tasks/{task}/parts").json() == []
    assert client.delete(f"/tasks/{task}/parts/{part}").status_code == 204
    assert not store.links


@pytest.mark.parametrize("role", list(ROLE_DEFINITIONS))
def test_anyone_who_takes_part_in_tasks_may_link_on_any_task(app, store, role):
    # Someone else's task, which they aren't on, in every status.
    part = store.add_part()
    client = _as(app, _user(role))
    allowed = role not in ("alumni", "visitor")
    for task_status in ("todo", "doing", "review", "done"):
        task = store.add_task(created_by="captain-9", status=task_status)
        assert client.post(f"/tasks/{task}/parts", json={"part_ids": [part]}).status_code == (200 if allowed else 403)
        assert client.delete(f"/tasks/{task}/parts/{part}").status_code == (204 if allowed else 403)


def test_linking_does_not_give_rights_over_the_part_or_the_task(app, store):
    part, task = store.add_part(), store.add_task()
    client = _as(app, PROGRAMMER)
    assert client.post(f"/tasks/{task}/parts", json={"part_ids": [part]}).status_code == 200
    assert client.patch(f"/parts/{part}", json={"name": "Mine now"}).status_code == 403
    assert client.post("/parts", json={"name": "x"}).status_code == 403
    assert client.patch(f"/tasks/{task}", json={"title": "Mine now"}).status_code == 403


def test_link_rejects_unknown_and_malformed_ids(app, store):
    part = store.add_part()
    task = store.add_task()
    client = _as(app, CAPTAIN)
    resp = client.post(f"/tasks/{task}/parts", json={"part_ids": [part, str(uuid.uuid4())]})
    assert resp.status_code == 400 and resp.json()["detail"] == "Unknown part_ids"
    assert not store.links
    for body in ({"part_ids": []}, {"part_ids": ["nope"]}, {"part_ids": [str(uuid.uuid4()) for _ in range(51)]}, {}):
        assert client.post(f"/tasks/{task}/parts", json=body).status_code == 422
    assert client.get("/tasks/nope/parts").status_code == 422
    assert client.delete(f"/tasks/{task}/parts/nope").status_code == 422


def test_links_on_an_unknown_task_are_404(app, store):
    part = store.add_part()
    missing = uuid.uuid4()
    client = _as(app, CAPTAIN)
    assert client.get(f"/tasks/{missing}/parts").status_code == 404
    assert client.post(f"/tasks/{missing}/parts", json={"part_ids": [part]}).status_code == 404
    assert client.delete(f"/tasks/{missing}/parts/{part}").status_code == 404


def test_create_task_with_parts(app, store):
    made = store.add_part(stage="made")
    ready = store.add_part(stage="ready")
    body = _as(app, PROGRAMMER).post(
        "/tasks", json={"title": "Build", "bucket": "general", "part_ids": [made, ready, made]},
    ).json()
    assert (body["part_count"], body["parts_made_count"]) == (2, 1)
    assert store.linked(body["id"]) == [made, ready]


@pytest.mark.parametrize("archived, code", [(False, 400), (True, 409)])
def test_create_task_with_a_bad_part_leaves_no_task(app, store, archived, code):
    good = store.add_part()
    bad = store.add_part(archived_at=datetime.now(timezone.utc)) if archived else str(uuid.uuid4())
    resp = _as(app, CAPTAIN).post(
        "/tasks", json={"title": "Build", "bucket": "general", "assignee_id": None, "part_ids": [good, bad]},
    )
    assert resp.status_code == code
    assert not store.tasks and not store.links


def test_create_task_with_parts_needs_part_view(app, store, monkeypatch):
    part = store.add_part()
    role = ROLE_DEFINITIONS["cad_member"]
    monkeypatch.setitem(ROLE_DEFINITIONS, "cad_member", {**role, "parts": {"view": False}})
    client = _as(app, CAD)
    body = {"title": "Build", "bucket": "general", "part_ids": [part]}
    assert client.post("/tasks", json=body).status_code == 403
    assert not store.tasks
    assert client.post("/tasks", json={"title": "Build", "bucket": "general"}).status_code == 200


def test_task_part_routes_need_part_view(app, store, monkeypatch):
    part = store.add_part()
    task = store.add_task()
    role = ROLE_DEFINITIONS["captain"]
    monkeypatch.setitem(ROLE_DEFINITIONS, "captain", {**role, "parts": {"view": False}})
    client = _as(app, CAPTAIN)
    assert client.get(f"/tasks/{task}/parts").status_code == 403
    assert client.post(f"/tasks/{task}/parts", json={"part_ids": [part]}).status_code == 403
    assert client.delete(f"/tasks/{task}/parts/{part}").status_code == 403


def test_create_task_takes_at_most_fifty_parts(app, store):
    ids = [str(uuid.uuid4()) for _ in range(51)]
    resp = _as(app, CAPTAIN).post("/tasks", json={"title": "Build", "bucket": "general", "part_ids": ids})
    assert resp.status_code == 422
    assert not store.tasks


# ── Whether a task shows parts ──────────────────────────────────────────

def _new_task(client, **body):
    resp = client.post("/tasks", json={"title": "Build", "bucket": "general", **body})
    assert resp.status_code == 200
    return resp.json()


def test_a_task_has_no_parts_section_unless_asked(app, store):
    client = _as(app, PROGRAMMER)
    assert _new_task(client)["uses_parts"] is False
    assert _new_task(client, uses_parts=True)["uses_parts"] is True
    part = store.add_part()
    # Sending parts turns it on, whatever else was said.
    assert _new_task(client, part_ids=[part])["uses_parts"] is True
    assert _new_task(client, part_ids=[part], uses_parts=False)["uses_parts"] is True


def test_parts_can_be_turned_on_later_by_whoever_may_edit_the_task(app, store):
    task = store.add_task(created_by=CAD["sub"])
    assert _as(app, PROGRAMMER).patch(f"/tasks/{task}", json={"uses_parts": True}).status_code == 403
    client = _as(app, CAD)
    assert client.patch(f"/tasks/{task}", json={"uses_parts": True}).json()["uses_parts"] is True
    assert client.patch(f"/tasks/{task}", json={"title": "Renamed"}).json()["uses_parts"] is True
    assert client.patch(f"/tasks/{task}", json={"uses_parts": False}).json()["uses_parts"] is False


def test_linking_turns_parts_on_and_unlinking_leaves_it_on(app, store):
    part, task = store.add_part(), store.add_task()
    client = _as(app, CAPTAIN)
    assert client.post(f"/tasks/{task}/parts", json={"part_ids": [part]}).status_code == 200
    assert client.get(f"/parts/{part}").json()["tasks"][0]["id"] == task
    assert store.tasks[task]["uses_parts"] is True

    resp = client.patch(f"/tasks/{task}", json={"uses_parts": False, "title": "Renamed"})
    assert resp.status_code == 409 and resp.json()["detail"] == "Unlink its parts first"
    assert store.tasks[task]["title"] == "Task"

    assert client.delete(f"/tasks/{task}/parts/{part}").status_code == 204
    assert store.tasks[task]["uses_parts"] is True
    assert client.patch(f"/tasks/{task}", json={"uses_parts": False}).json()["uses_parts"] is False


def test_an_archived_link_does_not_hold_parts_on(app, store):
    part = store.add_part(archived_at=datetime.now(timezone.utc))
    task = store.add_task(uses_parts=True)
    store.links.append((task, part))
    assert _as(app, CAPTAIN).patch(f"/tasks/{task}", json={"uses_parts": False}).json()["uses_parts"] is False


def test_a_task_with_parts_always_says_it_uses_them(app, store):
    part, task = store.add_part(), store.add_task()
    store.links.append((task, part))
    assert _as(app, CAPTAIN).patch(f"/tasks/{task}", json={}).json()["uses_parts"] is True


def test_the_migration_turns_parts_on_for_tasks_already_linked():
    conn = SqliteConn("""
        CREATE TABLE tasks (id TEXT, uses_parts BOOLEAN NOT NULL DEFAULT false);
        CREATE TABLE task_parts (task_id TEXT, part_id TEXT);
        INSERT INTO tasks (id) VALUES ('linked'), ('plain');
        INSERT INTO task_parts VALUES ('linked', 'a'), ('linked', 'b');
    """)
    conn.raw.execute(schema._USES_PARTS_BACKFILL)
    on = dict(conn.raw.execute("SELECT id, uses_parts FROM tasks").fetchall())
    assert on == {"linked": 1, "plain": 0}
    assert (24, schema._migration_0024_task_uses_parts) in schema._MIGRATIONS


@pytest.mark.parametrize("linked", [True, False])
async def test_turning_parts_off_locks_the_task_before_looking(monkeypatch, linked):
    class Conn(FakeConnection):
        async def fetchval(self, query, *args):
            await self._run(query)
            return 1 if linked else None

        async def fetchrow(self, query, *args):
            await self._run(query)
            return None

    conn = Conn()

    @asynccontextmanager
    async def connect(_name):
        yield conn

    monkeypatch.setattr(tasks_db, "db_connection", connect)
    if linked:
        with pytest.raises(db.PartsStillLinkedError):
            await tasks_db.update_task("t", {"uses_parts": False})
    else:
        assert await tasks_db.update_task("t", {"uses_parts": False}) is None
    assert conn.statements[0].endswith("FOR UPDATE")
    # Only live parts hold the section on.
    assert "p.archived_at IS NULL" in conn.statements[1]
    assert any(s.startswith("UPDATE tasks") for s in conn.statements) is not linked


# The endpoint tests above fake these functions, so the rule is checked where it's written.

async def test_a_new_link_turns_parts_on_in_the_database(monkeypatch):
    conn = FakeConnection()
    _use_connection(monkeypatch, conn)
    monkeypatch.setattr(parts_db, "insert_task_parts", AsyncMock(return_value=1))
    await parts_db.link_task_parts("t", ["p"], "u")
    assert conn.statements[-1].startswith("UPDATE tasks SET uses_parts = true")


@pytest.mark.parametrize("part_ids, asked, stored", [
    (None, False, False), (None, True, True), ([uuid.uuid4()], False, True),
])
async def test_the_column_a_new_task_is_stored_with(monkeypatch, part_ids, asked, stored):
    written = []

    class Conn(FakeConnection):
        async def fetchrow(self, query, *args):
            written.append(args[-1])
            return {"id": "t"}

    monkeypatch.setattr(tasks_db, "db_connection", SqliteConn.connection(Conn()))
    monkeypatch.setattr(tasks_db, "insert_task_parts", AsyncMock())
    monkeypatch.setattr(tasks_db, "get_task", AsyncMock())
    await tasks_db.create_task("T", "General", "general", "med", None, None, "u", part_ids=part_ids, uses_parts=asked)
    assert written == [stored]


async def test_the_schema_and_migration_add_the_column_and_tasks_are_read_with_it(monkeypatch):
    assert "t.uses_parts" in tasks_db._SELECT_TASK

    conn = FakeConnection()
    await schema._migration_0024_task_uses_parts(conn)
    assert conn.statements[0].startswith("ALTER TABLE tasks ADD COLUMN IF NOT EXISTS uses_parts")
    assert conn.statements[1] == " ".join(schema._USES_PARTS_BACKFILL.split())

    fresh = FakeConnection()
    monkeypatch.setattr(schema, "db_connection", SqliteConn.connection(fresh))
    await schema.init_db()
    tasks_ddl = next(s for s in fresh.statements if s.startswith("CREATE TABLE IF NOT EXISTS tasks ("))
    assert "uses_parts BOOLEAN NOT NULL DEFAULT false" in tasks_ddl


# ── db/parts.py against a fake connection ───────────────────────────────

class FakeConnection:
    """Records each statement; raises `error` from it if one is given."""

    def __init__(self, error: Exception | None = None):
        self.error = error
        self.statements: list[str] = []

    async def _run(self, query, *args):
        self.statements.append(" ".join(query.split()))
        if self.error:
            raise self.error
        return "DELETE 1"

    execute = fetchval = fetchrow = fetch = _run

    @asynccontextmanager
    async def transaction(self):
        yield


def _use_connection(monkeypatch, conn: FakeConnection):
    @asynccontextmanager
    async def connect(_name):
        yield conn

    monkeypatch.setattr(parts_db, "db_connection", connect)


_WRITES = [
    lambda: create_part({"name": "P"}, "someone"),
    lambda: update_part(uuid.uuid4(), {"part_number": "X-1"}),
    lambda: parts_db.set_part_archived(uuid.uuid4(), False),
]


@pytest.mark.parametrize("write", _WRITES, ids=["create", "edit", "restore"])
@pytest.mark.parametrize("constraint, raised", [
    ("parts_season_number_key", db.DuplicatePartNumberError), ("parts_pkey", HTTPException),
])
async def test_only_the_number_index_violation_is_a_duplicate(monkeypatch, write, constraint, raised):
    error = asyncpg.UniqueViolationError("duplicate key")
    error.constraint_name = constraint
    _use_connection(monkeypatch, FakeConnection(error))
    with pytest.raises(raised) as caught:
        await write()
    if raised is HTTPException:
        assert caught.value.status_code == 500


def test_the_number_index_has_the_name_that_is_matched():
    assert f"UNIQUE INDEX IF NOT EXISTS {parts_db._NUMBER_INDEX} " in schema._PARTS_DDL


async def test_unlinking_locks_the_task_before_the_link(monkeypatch):
    conn = FakeConnection()
    _use_connection(monkeypatch, conn)
    await parts_db.unlink_task_part(str(uuid.uuid4()), uuid.uuid4())
    assert conn.statements[0] == "SELECT id FROM tasks WHERE id = $1 FOR UPDATE"
    assert conn.statements[1].startswith("DELETE FROM task_parts")
    # A live part leaving keeps the task's Parts section.
    assert "uses_parts = uses_parts OR EXISTS" in conn.statements[2]
    assert "archived_at IS NULL" in conn.statements[2]


# ── Column whitelist (runs before any database connection) ──────────────

async def test_stage_and_quantity_made_cannot_be_written_as_fields():
    for column in ("stage", "qty_made", "source"):
        with pytest.raises(ValueError):
            await update_part(uuid.uuid4(), {column: "x"})
        with pytest.raises(ValueError):
            await create_part({column: "x"}, "someone")
    with pytest.raises(ValueError):
        await update_part(uuid.uuid4(), {})


# ── Counting and quantities that change under someone ───────────────────

def test_two_people_counting_both_count(app, store):
    part = store.add_part(stage="making", qty_needed=10, qty_made=3)
    first = _progress(app, SHOP, part, expected_stage="making", qty_made=5, expected_qty_made=3)
    assert first.json()["qty_made"] == 5
    # The second screen still says 3: its step counts on top.
    assert _progress(app, SHOP, part, expected_stage="making", qty_delta=1).json()["qty_made"] == 6


@pytest.mark.parametrize("body, detail", [
    ({"expected_stage": "making", "qty_made": 4, "expected_qty_made": 3},
     "Someone else counted this part. It's at 5 made now."),
    ({"expected_stage": "ready", "stage": "making"}, "Someone already moved this part. It's at Making now."),
])
def test_a_stale_count_or_stage_is_refused_and_says_what_happened(app, store, body, detail):
    part = store.add_part(stage="making", qty_needed=10, qty_made=5)
    resp = _progress(app, SHOP, part, **body)
    assert (resp.status_code, resp.json()["detail"]) == (409, detail)
    assert store.parts[part]["qty_made"] == 5


def test_a_counting_step_needs_make_and_travels_alone(app, store):
    part = store.add_part(stage="making", qty_needed=10, qty_made=5)
    assert _progress(app, CAD, part, expected_stage="making", qty_delta=1).status_code == 403
    assert _progress(app, SHOP, part, expected_stage="making", qty_delta=1, qty_made=2).status_code == 400
    assert _progress(app, SHOP, part, expected_stage="making", qty_delta=0).status_code == 400


@pytest.mark.parametrize("stage, made, delta, stored", [
    ("ready", 0, 1, ("making", 1)),
    ("making", 3, 1, ("made", 4)),
    ("made", 4, -1, ("making", 3)),
    ("installed", 4, -1, (None, 3)),
    ("making", 0, -1, (None, 0)),
])
async def test_a_step_is_added_under_the_lock_and_moves_the_stage(monkeypatch, stage, made, delta, stored):
    locked = {"stage": stage, "qty_made": made, "qty_needed": 4, "maker_id": "someone", "archived_at": None}
    written = []

    class Conn(FakeConnection):
        async def fetchrow(self, query, *args):
            return locked

        async def fetchval(self, query, *args):
            return False

        async def execute(self, query, *args):
            written.append(args)

    monkeypatch.setattr(parts_db, "db_connection", SqliteConn.connection(Conn()))
    monkeypatch.setattr(parts_db, "get_part", AsyncMock())
    # What the caller saw is out of date, and doesn't matter to a step.
    await parts_db.progress_part("p", "ready", None, None, "u", qty_delta=delta)
    assert written == [("p", stage, *stored)]


async def test_a_step_is_refused_on_a_part_sent_back_to_design(monkeypatch):
    class Conn(FakeConnection):
        async def fetchrow(self, query, *args):
            return {"stage": "design", "qty_made": 0, "qty_needed": 1, "archived_at": None}

    monkeypatch.setattr(parts_db, "db_connection", SqliteConn.connection(Conn()))
    with pytest.raises(db.StaleStageError):
        await parts_db.progress_part("p", "making", None, None, "u", qty_delta=1)


@pytest.mark.parametrize("stage, needed, raised_to, after", [
    ("made", 4, 8, "making"),
    ("installed", 4, 8, "installed"),
    # Spares already cover it.
    ("made", 2, 4, "made"),
    # Saved again without raising it: a count corrected by hand stays as it is.
    ("made", 8, 8, "made"),
])
async def test_needing_more_of_a_made_part_sends_it_back_to_the_shop(monkeypatch, stage, needed, raised_to, after):
    conn = SqliteConn("CREATE TABLE parts (id TEXT, stage TEXT, qty_needed INT, qty_made INT, "
                      "updated_at TEXT, archived_at TEXT)")
    conn.raw.create_function("now", 0, lambda: "now")
    conn.raw.execute("INSERT INTO parts VALUES ('p', ?, ?, 4, 'then', NULL)", (stage, needed))
    monkeypatch.setattr(parts_db, "db_connection", SqliteConn.connection(conn))
    monkeypatch.setattr(parts_db, "get_part", AsyncMock())
    await update_part("p", {"qty_needed": raised_to})
    assert conn.raw.execute("SELECT stage FROM parts").fetchone()[0] == after


# ── Telling a task's owner that all its parts are made ──────────────────

@pytest.mark.parametrize("before, body, told", [
    ({"stage": "making"}, {"expected_stage": "making", "stage": "made"}, True),
    ({"stage": "making", "qty_needed": 3, "qty_made": 2}, {"expected_stage": "making", "qty_delta": 1}, True),
    # Counted past what is needed, or not there yet: nothing was finished.
    ({"stage": "made", "qty_needed": 3, "qty_made": 3}, {"expected_stage": "made", "qty_delta": 1}, False),
    ({"stage": "making", "qty_needed": 3, "qty_made": 1}, {"expected_stage": "making", "qty_delta": 1}, False),
    ({"stage": "made", "qty_made": 1}, {"expected_stage": "made", "stage": "installed"}, False),
    ({"stage": "ready"}, {"expected_stage": "ready", "stage": "making"}, False),
])
def test_only_finishing_a_part_looks_for_finished_tasks(app, store, monkeypatch, before, body, told):
    asked = []
    monkeypatch.setattr(push_notify, "notify_parts_made", lambda part_id, actor: asked.append(str(part_id)))
    part = store.add_part(**before)
    assert _as(app, CAPTAIN).post(f"/parts/{part}/progress", json=body).status_code == 200
    assert asked == ([part] if told else [])


@pytest.mark.parametrize("assignee, actor, told", [
    ("owner", "maker", ["owner"]),
    (None, "maker", ["creator"]),
    ("owner", "owner", []),
    ("banned", "maker", []),
])
async def test_the_owner_of_a_finished_task_is_told(monkeypatch, assignee, actor, told):
    conn = SqliteConn("CREATE TABLE tasks (id TEXT, title TEXT, status TEXT, assignee_id TEXT, created_by TEXT);"
                      "CREATE TABLE parts (id TEXT, stage TEXT, archived_at TEXT);"
                      "CREATE TABLE task_parts (task_id TEXT, part_id TEXT)")
    conn.raw.executemany("INSERT INTO parts VALUES (?, ?, ?)", [
        ("p", "made", None), ("fitted", "installed", None), ("gone", "design", "then"), ("open", "making", None)])
    conn.raw.executemany("INSERT INTO tasks VALUES (?, ?, ?, ?, 'creator')", [
        ("all", "Arm", "doing", assignee), ("some", "Base", "doing", assignee), ("sent", "Claw", "review", assignee)])
    conn.raw.executemany("INSERT INTO task_parts VALUES (?, ?)", [
        ("all", "p"), ("all", "fitted"), ("all", "gone"), ("some", "p"), ("some", "open"), ("sent", "p")])
    monkeypatch.setattr(parts_db, "db_connection", SqliteConn.connection(conn))
    monkeypatch.setattr(push_notify, "VAPID_PRIVATE_KEY", "key")
    sent = []

    async def queue(*args):
        sent.append(args)

    async def get_user(user_id):
        return {"role": "cad_member", "banned_at": "then" if user_id == "banned" else None,
                "approved_by": None, "onboarding_complete": True}

    monkeypatch.setattr(push_notify, "queue_push", queue)
    monkeypatch.setattr(db, "get_user", get_user)
    await push_notify.queue_parts_made_push("p", actor)
    assert [(args[0], args[4]) for args in sent] == [([who], "/tasks?task=all") for who in told]
