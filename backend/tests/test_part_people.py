"""Who is on a part: claiming, contributors, handing over and the history.

The routes run against the real db/parts.py writes, on a fake connection that
applies their SQL to the in-memory store of the parts tests. Reads are faked.
"""

import asyncio
import uuid
from contextlib import asynccontextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest

import db
from core import push_notify
from core.permissions import ROLE_DEFINITIONS
from db import parts as parts_db
from db import schema
from sqlite_db import SqliteConn
from test_parts_endpoints import (  # noqa: F401 (app is a fixture)
    ALUMNI, CAD, CAPTAIN, LEAD, PROGRAMMER, SHOP, VISITOR, PartsStore, _as, _progress, app,
)

NOW = datetime(2026, 10, 1, tzinfo=timezone.utc)
ME, OTHER, BOSS = SHOP["sub"], CAD["sub"], LEAD["sub"]


class Connection:
    """Applies the statements db/parts.py writes to a PeopleStore."""

    def __init__(self, store):
        self.store = store
        self.held = False

    async def fetchrow(self, query, part_id):
        assert "FOR NO KEY UPDATE" in query
        # The row lock: a second transaction waits here until the first ends.
        await self.store.lock.acquire()
        self.held = True
        p = self.store.parts.get(str(part_id))
        return dict(p) if p else None

    async def fetchval(self, query, *args):
        await asyncio.sleep(0)
        query = " ".join(query.split())
        store = self.store
        if query.startswith("SELECT banned_at IS NOT NULL"):
            return store.banned(args[0])
        if query.startswith("INSERT INTO parts"):
            columns = query[query.index("(") + 1:query.index(")")].split(", ")
            return store.add_part(**dict(zip(columns, args)))
        assert query.startswith("UPDATE parts SET") and query.endswith("RETURNING id"), query
        columns = [c.split(" = ")[0] for c in query[len("UPDATE parts SET "):query.index(", updated_at")].split(", ")]
        store.parts[str(args[0])].update(zip(columns, args[1:]))
        return args[0]

    async def fetch(self, query, part_id):
        await asyncio.sleep(0)
        assert "FROM part_contributors" in query
        return [{"user_id": u, **self.store.users[u]} for u in self.store.helpers(part_id)]

    async def execute(self, query, *args):
        await asyncio.sleep(0)
        query = " ".join(query.split())
        store, part_id = self.store, str(args[0])
        if query.startswith("UPDATE parts SET assignee_id = $2"):
            store.parts[part_id]["assignee_id"] = args[1]
            if "updated_at = now()" in query:
                store.parts[part_id]["updated_at"] = datetime.now(timezone.utc)
        elif query.startswith("DELETE FROM part_contributors"):
            if args[1] in store.helpers(part_id):
                store.helpers(part_id).remove(args[1])
        elif query.startswith("INSERT INTO part_contributors"):
            if args[1] in store.helpers(part_id):
                return "INSERT 0 0"
            store.helpers(part_id).append(args[1])
        elif query.startswith("INSERT INTO part_handoffs"):
            keys = ("part_id", "from_user", "to_user", "by_user", "note")
            store.handoffs.append({
                **dict(zip(keys, args)), "part_id": part_id, "id": str(uuid.uuid4()),
                "created_at": NOW + timedelta(seconds=len(store.handoffs)),
            })
        else:
            assert query.startswith("UPDATE parts SET stage = COALESCE"), query
            _, expected, stage, qty_made = args
            p = store.parts[part_id]
            assert p["stage"] == expected
            quantity = p["qty_made"] if qty_made is None else qty_made
            if stage == "made" and p["stage"] != "made":
                quantity = max(quantity, p["qty_needed"])
            p.update(stage=stage or p["stage"], qty_made=quantity)
        return "INSERT 0 1"

    @asynccontextmanager
    async def transaction(self):
        try:
            yield
        finally:
            if self.held:
                self.held = False
                self.store.lock.release()


class PeopleStore(PartsStore):
    def __init__(self):
        super().__init__()
        self.contributors_of: dict[str, list[str]] = {}
        self.handoffs: list[dict] = []
        self.lock = asyncio.Lock()
        for user in (CAPTAIN, LEAD, CAD, SHOP, PROGRAMMER, ALUMNI):
            self.add_user(user["sub"], user["role"].replace("_", " ").title(), role=user["role"],
                          picture=f"https://pics.test/{user['sub']}")

    def add_part(self, **overrides):
        return super().add_part(**{"assignee_id": None, **overrides})

    def banned(self, user_id):
        return self.users.get(user_id, {}).get("banned_at") is not None

    def ban(self, user_id):
        self.users[user_id]["banned_at"] = NOW

    def helpers(self, part_id) -> list[str]:
        return self.contributors_of.setdefault(str(part_id), [])

    def owner(self, part_id):
        return self.parts[part_id].get("assignee_id")

    def history(self):
        return [(h["from_user"], h["to_user"], h["by_user"]) for h in self.handoffs]

    def owned(self, owner=ME, helpers=(), **part) -> str:
        part_id = self.add_part(assignee_id=owner, **part)
        self.helpers(part_id).extend(helpers)
        return part_id

    def _person(self, user_id):
        u = self.users[user_id]
        return {"id": user_id, "display_name": u["display_name"], "picture": self._shown_picture(user_id)}

    def _joined_part(self, p):
        owner = p.get("assignee_id")
        if owner is not None and self.banned(owner):
            owner = None
        person = self._person(owner) if owner else {}
        return {
            **super()._joined_part(p),
            "assignee_id": owner,
            "assignee_name": person.get("display_name"),
            "assignee_picture": person.get("picture"),
            "contributors": [self._person(u) for u in self.helpers(p["id"]) if not self.banned(u)],
        }

    async def list_part_handoffs(self, part_id):
        def name(user_id):
            return None if user_id is None or self.banned(user_id) else self.users[user_id]["display_name"]

        return [
            {**h, "from_name": name(h["from_user"]), "to_name": name(h["to_user"]), "by_name": name(h["by_user"])}
            for h in reversed(self.handoffs) if h["part_id"] == str(part_id)
        ][:50]


@pytest.fixture
def store(monkeypatch):
    fake = PeopleStore()
    for name in (
        "get_user", "list_task_people", "get_part", "list_parts", "list_part_tasks", "list_part_files",
        "list_part_handoffs", "find_part_subsystem", "get_task", "list_task_parts", "link_task_parts",
    ):
        monkeypatch.setattr(db, name, getattr(fake, name))

    @asynccontextmanager
    async def connect(_name):
        yield Connection(fake)

    monkeypatch.setattr(parts_db, "db_connection", connect)
    monkeypatch.setattr(parts_db, "get_part", fake.get_part)
    monkeypatch.setattr(push_notify, "queue_push_later", lambda *a, **k: fake.pushes.append(a))
    return fake


def _named(user):
    return {**user, "name": user["role"].replace("_", " ").title()}


def _claim(app, user, part):
    return _as(app, _named(user)).post(f"/parts/{part}/claim")


def _join(app, user, part, who=None):
    body = {"user_id": who} if who else None
    return _as(app, _named(user)).post(f"/parts/{part}/contributors", json=body)


def _leave(app, user, part, who="me"):
    return _as(app, _named(user)).delete(f"/parts/{part}/contributors/{who}")


def _hand(app, user, part, to, expected, **body):
    return _as(app, _named(user)).post(
        f"/parts/{part}/handoff", json={"user_id": to, "expected_assignee_id": expected, **body},
    )


def _assign(app, user, part, to):
    return _as(app, _named(user)).patch(f"/parts/{part}", json={"assignee_id": to})


def _pushed(store):
    """(recipient, body) of every push, and forget them."""
    sent = [(p[0][0], p[3]) for p in store.pushes]
    store.pushes.clear()
    return sent


# ── Who may be on a part ────────────────────────────────────────────────

def test_people_lists_only_those_who_work_on_parts(app, store):
    store.add_user("new", "New", role="cad_lead", approved_by=None)
    resp = _as(app, ALUMNI).get("/parts/people")
    assert resp.status_code == 200
    assert {p["id"] for p in resp.json()} == {CAPTAIN["sub"], BOSS, OTHER, ME}
    assert set(resp.json()[0]) == {"id", "display_name"}
    assert _as(app, VISITOR).get("/parts/people").status_code == 403


@pytest.mark.parametrize("target", ["programming_member-1", "alumni-1", "gone", "waiting", "half-joined", "nobody-at-all"])
def test_only_part_workers_can_be_put_on_a_part(app, store, target):
    store.add_user("gone", "Gone", role="cad_member", banned_at=NOW)
    store.add_user("waiting", "Waiting", role="cad_lead", approved_by=None)
    store.add_user("half-joined", "Half", role="cad_member", onboarding_complete=False)
    free, owned = store.add_part(), store.owned()
    for resp in (
        _assign(app, LEAD, free, target),
        _hand(app, LEAD, free, target, None),
        _join(app, LEAD, owned, target),
        _as(app, LEAD).post("/parts", json={"name": "x", "assignee_id": target}),
    ):
        assert (resp.status_code, resp.json()["detail"]) == (400, "That person can't be put on a part")
    assert not store.handoffs and len(store.parts) == 2


@pytest.mark.parametrize("role", list(ROLE_DEFINITIONS))
def test_who_may_claim_join_and_leave(app, store, role):
    user = {"sub": f"{role}-1", "role": role}
    store.add_user(user["sub"], role, role=role)
    works = role in ("captain", "mentor", "cad_member", "manufacturing_member") or role.endswith("_lead")
    code = 200 if works else 403
    assert _claim(app, user, store.add_part()).status_code == code
    part = store.owned(owner="other")
    store.add_user("other", "Other", role="cad_member")
    assert _join(app, user, part).status_code == code
    assert _leave(app, user, part).status_code == code
    assert _hand(app, user, part, user["sub"], "other").status_code == code


# ── Claiming and contributors ───────────────────────────────────────────

def test_claim_takes_an_unowned_part_and_leaves_the_stage(app, store):
    part = store.add_part(stage="ready")
    store.helpers(part).append(ME)
    body = _claim(app, SHOP, part).json()
    assert (body["assignee_id"], body["assignee_name"], body["stage"], body["contributors"]) == (
        ME, "Manufacturing Member", "ready", [],
    )
    assert store.history() == [(None, ME, ME)] and not store.pushes
    for user in (SHOP, CAD):
        resp = _claim(app, user, part)
        assert (resp.status_code, resp.json()["detail"]) == (409, "Part is already assigned")
    assert len(store.handoffs) == 1


async def test_two_people_claiming_at_once(store):
    part = store.add_part()
    results = await asyncio.gather(db.claim_part(part, ME), db.claim_part(part, OTHER), return_exceptions=True)
    assert [type(r) for r in results] == [dict, db.PartAssignedError]
    assert store.owner(part) == ME and store.history() == [(None, ME, ME)]


async def test_two_people_taking_a_part_over_at_once(store):
    part = store.owned(owner=BOSS)
    results = await asyncio.gather(
        db.hand_off_part(part, ME, ME, BOSS, None, False), db.hand_off_part(part, OTHER, OTHER, BOSS, None, False),
        return_exceptions=True,
    )
    assert [type(r) for r in results] == [tuple, db.PartHandedOnError]
    assert store.history() == [(BOSS, ME, ME)]


def test_a_banned_owner_counts_as_nobody(app, store):
    part = store.owned(owner=OTHER)
    store.ban(OTHER)
    assert _join(app, SHOP, part).json()["detail"] == "Claim the part instead"
    assert _claim(app, SHOP, part).status_code == 200
    assert store.history() == [(OTHER, ME, ME)]


def test_installed_parts_are_not_claimed_or_joined_but_can_be_assigned(app, store):
    free, owned = store.add_part(stage="installed"), store.owned(stage="installed")
    for resp in (_claim(app, SHOP, free), _join(app, CAD, owned)):
        assert (resp.status_code, resp.json()["detail"]) == (400, "Part is already installed")
    assert _assign(app, LEAD, free, ME).status_code == 200


def test_archived_parts_take_nobody(app, store):
    part = store.owned(helpers=[OTHER], archived_at=NOW)
    for resp in (
        _claim(app, SHOP, part), _join(app, CAPTAIN, part), _leave(app, CAD, part), _assign(app, LEAD, part, None),
        _hand(app, LEAD, part, OTHER, ME),
    ):
        assert (resp.status_code, resp.json()["detail"]) == (409, "That part is archived")
    assert store.owner(part) == ME and store.helpers(part) == [OTHER] and not store.handoffs


def test_joining(app, store):
    part = store.owned()
    assert [c["id"] for c in _join(app, CAD, part).json()["contributors"]] == [OTHER]
    assert _join(app, CAD, part).status_code == 200 and store.helpers(part) == [OTHER]
    resp = _join(app, SHOP, part)
    assert (resp.status_code, resp.json()["detail"]) == (409, "You are already the assignee")
    assert _join(app, LEAD, part, ME).json()["detail"] == "That person is already the assignee"
    assert _join(app, CAD, part, BOSS).status_code == 403
    assert not store.handoffs and not store.pushes

    assert _join(app, LEAD, part, CAPTAIN["sub"]).status_code == 200
    assert _pushed(store) == [(CAPTAIN["sub"], "Cad Lead added you to “Plate”")]
    assert _join(app, LEAD, part, CAPTAIN["sub"]).status_code == 200 and not store.pushes
    assert _join(app, CAD, store.add_part()).status_code == 400


def test_when_the_owner_leaves_the_earliest_contributor_takes_over(app, store):
    part = store.owned(helpers=[BOSS, OTHER, CAPTAIN["sub"]])
    store.ban(BOSS)
    body = _leave(app, SHOP, part).json()
    assert body["assignee_id"] == OTHER
    assert [c["id"] for c in body["contributors"]] == [CAPTAIN["sub"]]
    assert store.history() == [(ME, OTHER, ME)] and not store.pushes
    _leave(app, CAPTAIN, part)
    assert _leave(app, CAD, part).json()["assignee_id"] is None
    assert store.history()[-1] == (OTHER, None, OTHER)


def test_a_contributor_who_may_no_longer_be_on_parts_is_passed_over(app, store):
    part = store.owned(helpers=[OTHER, BOSS])
    store.users[OTHER]["role"] = "visitor"
    assert _leave(app, SHOP, part).json()["assignee_id"] == BOSS
    # Nobody left who may own it: it is free, and they stay listed.
    assert _leave(app, LEAD, part).json()["assignee_id"] is None
    assert store.helpers(part) == [OTHER]


def test_only_a_change_of_owner_bumps_updated_at(app, store):
    old = NOW - timedelta(days=1)
    part = store.add_part(updated_at=old)
    _claim(app, SHOP, part)
    assert store.parts[part]["updated_at"] > old
    store.parts[part]["updated_at"] = old
    _join(app, CAD, part)
    _leave(app, CAD, part)
    assert store.parts[part]["updated_at"] == old


def test_removing_other_people_needs_release(app, store):
    part = store.owned(helpers=[OTHER])
    assert _leave(app, CAD, part, ME).status_code == 403
    # As on tasks, this route only takes contributors off; the owner stays.
    assert _leave(app, LEAD, part, ME).json()["assignee_id"] == ME
    assert _leave(app, LEAD, part, OTHER).json()["contributors"] == []
    assert not store.handoffs


# ── Assigning through create and edit ───────────────────────────────────

def test_create_with_an_owner(app, store):
    assert _as(app, CAD).post("/parts", json={"name": "x", "assignee_id": OTHER}).status_code == 403
    body = _as(app, _named(LEAD)).post("/parts", json={"name": "x", "assignee_id": ME}).json()
    assert body["assignee_id"] == ME
    assert store.history() == [(None, ME, BOSS)]
    assert _pushed(store) == [(ME, "Cad Lead assigned you “x”")]
    assert _as(app, _named(LEAD)).post("/parts", json={"name": "y", "assignee_id": BOSS}).status_code == 200
    assert not store.pushes
    assert _as(app, CAD).post("/parts", json={"name": "z"}).json()["assignee_id"] is None
    assert len(store.handoffs) == 2


def test_assigning_by_edit(app, store):
    part = store.owned(helpers=[OTHER])
    assert _assign(app, SHOP, part, OTHER).status_code == 403
    assert _assign(app, LEAD, part, OTHER).json()["contributors"] == []
    assert store.history() == [(ME, OTHER, BOSS)]
    assert _pushed(store) == [(OTHER, "Cad Lead assigned you “Plate”"), (ME, "Cad Member has “Plate” now")]
    # Re-sending the owner is neither history nor news.
    resp = _as(app, LEAD).patch(f"/parts/{part}", json={"assignee_id": OTHER, "name": "Renamed"})
    assert resp.json()["name"] == "Renamed" and len(store.handoffs) == 1 and not store.pushes


def test_releasing_by_edit_promotes_and_tells_the_old_owner(app, store):
    part = store.owned(helpers=[OTHER])
    assert _assign(app, LEAD, part, None).json()["assignee_id"] == OTHER
    assert _pushed(store) == [(ME, "Cad Member has “Plate” now")]
    assert _assign(app, LEAD, part, None).json()["assignee_id"] is None
    assert not store.pushes
    assert store.history() == [(ME, OTHER, BOSS), (OTHER, None, BOSS)]


def test_release_alone_may_assign_but_not_edit(app, store, monkeypatch):
    role = ROLE_DEFINITIONS["cad_lead"]
    monkeypatch.setitem(ROLE_DEFINITIONS, "cad_lead", {**role, "parts": {"view": True, "release": True}})
    part = store.add_part()
    assert _assign(app, LEAD, part, ME).status_code == 200
    assert _as(app, LEAD).patch(f"/parts/{part}", json={"assignee_id": ME, "name": "x"}).status_code == 403


# ── Handing over ────────────────────────────────────────────────────────

def test_the_owner_hands_a_part_to_someone(app, store):
    part = store.owned(helpers=[OTHER, BOSS])
    body = _hand(app, SHOP, part, OTHER, ME, note="  Holes left to tap  ").json()
    assert body["assignee_id"] == OTHER
    # The old owner is off it; the other contributors stay.
    assert [c["id"] for c in body["contributors"]] == [BOSS]
    assert store.history() == [(ME, OTHER, ME)] and store.handoffs[0]["note"] == "Holes left to tap"
    assert _pushed(store) == [(OTHER, "Manufacturing Member handed you “Plate”: Holes left to tap")]


def test_handing_to_nobody_frees_the_part_and_pushes_no_one(app, store):
    part = store.owned(helpers=[OTHER])
    body = _hand(app, SHOP, part, None, ME, note="   ").json()
    assert body["assignee_id"] is None and [c["id"] for c in body["contributors"]] == [OTHER]
    assert store.handoffs[0]["note"] is None and not store.pushes


@pytest.mark.parametrize("user", [SHOP, CAD])
def test_anyone_on_parts_may_take_over(app, store, user):
    part = store.owned(owner=BOSS)
    assert _hand(app, user, part, user["sub"], BOSS).status_code == 200
    assert store.history() == [(BOSS, user["sub"], user["sub"])]
    assert [to for to, _ in _pushed(store)] == [BOSS]


@pytest.mark.parametrize("to", [CAPTAIN["sub"], None])
def test_only_the_owner_or_a_lead_gives_someone_elses_part_away(app, store, to):
    part = store.owned(owner=ME)
    assert _hand(app, CAD, part, to, ME).status_code == 403
    # Claiming to be the owner doesn't help: the owner is compared first.
    assert _hand(app, CAD, part, to, OTHER).status_code == 409
    assert store.owner(part) == ME and not store.handoffs
    assert _hand(app, LEAD, part, to, ME).status_code == 200
    assert [recipient for recipient, _ in _pushed(store)] == ([to, ME] if to else [])


def test_an_owner_whose_role_lost_part_work_can_still_pass_it_on(app, store):
    part = store.owned(owner=PROGRAMMER["sub"])
    assert _hand(app, PROGRAMMER, part, ME, PROGRAMMER["sub"]).status_code == 200


@pytest.mark.parametrize("expected", [None, OTHER])
def test_a_stale_expected_owner_is_409(app, store, expected):
    part = store.owned(owner=ME)
    resp = _hand(app, LEAD, part, BOSS, expected)
    assert (resp.status_code, resp.json()["detail"]) == (409, "Someone else has this part now")
    assert store.owner(part) == ME and not store.handoffs and not store.pushes


def test_handing_to_the_current_owner_is_400(app, store):
    assert _hand(app, SHOP, store.owned(), ME, ME).status_code == 400
    assert _hand(app, LEAD, store.add_part(), None, None).status_code == 400
    assert not store.handoffs


def test_only_a_lead_moves_an_installed_part(app, store):
    part = store.owned(stage="installed")
    assert _hand(app, SHOP, part, OTHER, ME).status_code == 403
    assert _hand(app, CAD, part, OTHER, ME).status_code == 403
    assert not store.handoffs
    assert _hand(app, LEAD, part, OTHER, ME).status_code == 200


@pytest.mark.parametrize("body, code", [
    ({"note": "x" * 500}, 200), ({"note": " " + "x" * 500 + " "}, 200), ({"note": "x" * 501}, 400),
    ({"note": "a\x00b"}, 400), ({"extra": 1}, 422),
])
def test_handoff_body(app, store, body, code):
    assert _hand(app, SHOP, store.owned(), OTHER, ME, **body).status_code == code


@pytest.mark.parametrize("body", [{}, {"user_id": None}, {"expected_assignee_id": None}])
def test_both_ids_must_be_sent(app, store, body):
    assert _as(app, LEAD).post(f"/parts/{store.add_part()}/handoff", json=body).status_code == 422


def test_unknown_parts_are_404(app, store):
    missing = uuid.uuid4()
    for resp in (
        _claim(app, SHOP, missing), _join(app, SHOP, missing), _leave(app, SHOP, missing),
        _hand(app, SHOP, missing, ME, None), _progress(app, SHOP, missing, expected_stage="ready", stage="making"),
    ):
        assert resp.status_code == 404


def test_pushes_are_task_assignments_that_link_to_the_part(app, store):
    part = store.add_part()
    link = (f"/parts?part={part}", f"part-{part}")
    _assign(app, LEAD, part, ME)
    assert store.pushes == [([ME], "task_assigned", "New part", "Cad Lead assigned you “Plate”", *link)]
    store.pushes.clear()
    _hand(app, LEAD, part, OTHER, ME)
    assert store.pushes == [
        ([OTHER], "task_assigned", "New part", "Cad Lead handed you “Plate”", *link),
        ([ME], "task_assigned", "Part handed on", "Cad Member has “Plate” now", *link),
    ]


def test_a_long_note_is_cut_short_in_the_push_only(app, store):
    note = "孔" * 500
    assert _hand(app, SHOP, store.owned(), OTHER, ME, note=note).status_code == 200
    assert store.handoffs[0]["note"] == note
    assert _pushed(store) == [(OTHER, "Manufacturing Member handed you “Plate”: " + "孔" * 119 + "…")]


# ── Starting to make ────────────────────────────────────────────────────

def _start(app, part, user=SHOP, **body):
    return _progress(app, _named(user), part, expected_stage="ready", stage="making", **body)


@pytest.mark.parametrize("take_over", [False, True])
def test_starting_an_unowned_part_takes_it(app, store, take_over):
    part = store.add_part(stage="ready")
    store.helpers(part).append(ME)
    body = _start(app, part, take_over=take_over).json()
    assert (body["assignee_id"], body["stage"], body["contributors"]) == (ME, "making", [])
    assert store.history() == [(None, ME, ME)] and not store.pushes


def test_starting_an_owned_part_keeps_its_owner(app, store):
    part = store.owned(owner=OTHER, stage="ready")
    assert _start(app, part).json()["assignee_id"] == OTHER
    assert not store.handoffs and not store.pushes


def test_starting_with_take_over(app, store):
    part = store.owned(owner=OTHER, stage="ready")
    assert _start(app, part, take_over=True).json()["assignee_id"] == ME
    assert store.history() == [(OTHER, ME, ME)]
    assert _pushed(store) == [(OTHER, "Manufacturing Member has “Plate” now")]


def test_take_over_only_applies_to_a_move_to_making(app, store):
    part = store.owned(owner=OTHER, stage="making")
    for body in ({"qty_made": 1}, {"stage": "making", "qty_made": 1}, {"stage": "made"}):
        assert _progress(app, SHOP, part, expected_stage="making", take_over=True, **body).status_code == 200
    assert store.owner(part) == OTHER and not store.handoffs


def test_a_refused_move_changes_no_owner(app, store):
    part = store.add_part(stage="ready")
    assert _start(app, part, user=CAD, take_over=True).status_code == 403
    assert _progress(app, SHOP, part, expected_stage="made", stage="making").status_code == 409
    assert store.owner(part) is None and not store.handoffs


def test_being_on_a_part_gives_no_extra_rights(app, store):
    part = store.owned(owner=OTHER, stage="ready")
    assert _start(app, part, user=CAD).status_code == 403


def test_later_stages_remove_nobody(app, store):
    part = store.owned(helpers=[OTHER], stage="making")
    body = _progress(app, SHOP, part, expected_stage="making", stage="made").json()
    assert body["assignee_id"] == ME and [c["id"] for c in body["contributors"]] == [OTHER]


# ── Reading ─────────────────────────────────────────────────────────────

def test_history_is_newest_first_on_the_detail_only(app, store):
    part = store.add_part(stage="ready")
    _claim(app, CAD, part)
    _hand(app, CAD, part, ME, OTHER, note="Yours")
    _leave(app, SHOP, part)
    _start(app, part)
    history = _as(app, ALUMNI).get(f"/parts/{part}").json()["handoffs"]
    assert [(h["from_name"], h["to_name"], h["by_name"], h["note"]) for h in history] == [
        (None, "Manufacturing Member", "Manufacturing Member", None),
        ("Manufacturing Member", None, "Manufacturing Member", None),
        ("Cad Member", "Manufacturing Member", "Cad Member", "Yours"),
        (None, "Cad Member", "Cad Member", None),
    ]
    assert set(history[0]) == {"id", "from_name", "to_name", "by_name", "note", "created_at"}
    assert "handoffs" not in _as(app, ALUMNI).get("/parts").json()[0]


def test_banned_people_are_masked(app, store):
    part = store.add_part()
    _claim(app, CAD, part)
    _join(app, SHOP, part)
    store.ban(OTHER)
    store.ban(ME)
    body = _as(app, CAPTAIN).get(f"/parts/{part}").json()
    assert (body["assignee_id"], body["assignee_name"], body["assignee_picture"], body["contributors"]) == (
        None, None, None, [],
    )
    assert [(h["to_name"], h["by_name"]) for h in body["handoffs"]] == [(None, None)]


def test_a_hidden_picture_is_only_shown_to_its_owner(app, store):
    part = store.owned(helpers=[OTHER])
    for user_id in (ME, OTHER):
        store.users[user_id]["hide_picture"] = True
    for viewer, owner_sees, helper_sees in ((SHOP, "mine", None), (CAD, None, "mine"), (LEAD, None, None)):
        body = _as(app, {**viewer, "picture": "mine"}).get("/parts").json()[0]
        assert body["id"] == part
        assert (body["assignee_picture"], body["contributors"][0]["picture"]) == (owner_sees, helper_sees)


def test_a_viewer_sees_their_own_hidden_picture_wherever_a_part_is_shown(app, store):
    part = store.owned(owner=CAPTAIN["sub"])
    store.users[CAPTAIN["sub"]]["hide_picture"] = True
    task = store.add_task()
    client = _as(app, {**CAPTAIN, "picture": "mine"})
    shown = [
        client.post(f"/tasks/{task}/parts", json={"part_ids": [part]}).json()[0],
        client.get(f"/tasks/{task}/parts").json()[0],
        client.get(f"/parts/{part}").json(),
    ]
    assert [p["assignee_picture"] for p in shown] == ["mine"] * 3


# ── The SQL itself ──────────────────────────────────────────────────────

def test_only_one_function_writes_the_owner_and_the_history():
    source = Path(parts_db.__file__).read_text(encoding="utf-8")
    assert source.count("SET assignee_id") == 1
    assert source.count("INSERT INTO part_handoffs") == 1


def test_the_queries_mask_and_order():
    part = " ".join(parts_db._SELECT_PART.split())
    assert "CASE WHEN a.banned_at IS NULL THEN p.assignee_id END AS assignee_id" in part
    assert "CASE WHEN a.banned_at IS NULL AND NOT a.hide_picture THEN a.picture END" in part
    assert "WHERE pc.part_id = p.id AND u.banned_at IS NULL" in part
    ddl = " ".join(schema._PART_PEOPLE_DDL.split())
    assert "part_handoffs_part_id_idx" in ddl and "DEFAULT clock_timestamp()" in ddl
    assert ddl.count("ON DELETE SET NULL") == 4
    assert (23, schema._migration_0023_part_people) in schema._MIGRATIONS


_PEOPLE_TABLES = """
    CREATE TABLE users (id TEXT, display_name TEXT, role TEXT, approved_by TEXT,
                        onboarding_complete BOOLEAN, banned_at TEXT);
    CREATE TABLE part_contributors (part_id TEXT, user_id TEXT, added_at INTEGER);
    CREATE TABLE part_handoffs (id INTEGER, part_id TEXT, from_user TEXT, to_user TEXT, by_user TEXT,
                                note TEXT, created_at INTEGER);
"""


async def test_the_successor_is_the_earliest_contributor_who_may_own_the_part():
    conn = SqliteConn(_PEOPLE_TABLES)
    # (id, role, approved_by, onboarded, banned_at), in the order they joined.
    people = [
        ("banned", "cad_member", None, True, "2026-01-01"),
        ("demoted", "visitor", None, True, None),
        ("waiting", "cad_lead", None, True, None),
        ("half-joined", "cad_member", None, False, None),
        ("first", "cad_member", None, True, None),
        ("second", "manufacturing_member", None, True, None),
    ]
    conn.raw.execute("INSERT INTO users (id, role, onboarding_complete) VALUES ('elsewhere', 'cad_member', 1)")
    conn.raw.execute("INSERT INTO part_contributors VALUES ('q', 'elsewhere', -1)")
    # Stored newest first, so only the query's order can put them right.
    for joined, (user_id, role, approved_by, onboarded, banned_at) in reversed(list(enumerate(people))):
        conn.raw.execute(
            "INSERT INTO users VALUES (?, ?, ?, ?, ?, ?)",
            (user_id, user_id, role, approved_by, onboarded, banned_at),
        )
        conn.raw.execute("INSERT INTO part_contributors VALUES ('p', ?, ?)", (user_id, joined))
    assert await parts_db._successor(conn, "p") == "first"
    assert await parts_db._successor(conn, "nothing") is None


async def test_the_history_query_masks_filters_orders_and_cuts(monkeypatch):
    conn = SqliteConn(_PEOPLE_TABLES)
    monkeypatch.setattr(parts_db, "db_connection", conn.connection())
    for user_id, banned_at in (("ok", None), ("bad", "2026-01-01")):
        conn.raw.execute(
            "INSERT INTO users (id, display_name, banned_at) VALUES (?, ?, ?)", (user_id, user_id, banned_at),
        )

    def add(number, part_id, from_user, to_user, by_user):
        conn.raw.execute(
            "INSERT INTO part_handoffs VALUES (?, ?, ?, ?, ?, 'why', ?)",
            (number, part_id, from_user, to_user, by_user, number),
        )

    for number in range(48):
        add(number, "p", "ok", "ok", "ok")
    add(48, "p", "bad", "ok", "ok")
    add(49, "p", "ok", "bad", "ok")
    add(50, "p", "ok", "ok", "bad")
    add(99, "q", "ok", "ok", "ok")

    rows = await parts_db.list_part_handoffs("p")
    assert [r["id"] for r in rows] == list(range(50, 0, -1))
    assert [(r["from_name"], r["to_name"], r["by_name"], r["note"]) for r in rows[:4]] == [
        ("ok", "ok", None, None), ("ok", None, "ok", "why"), (None, "ok", "ok", "why"), ("ok", "ok", "ok", "why"),
    ]
