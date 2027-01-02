"""Who designs and who makes a part: claiming, helpers, handing either role on,
the history, and the notes the two of them write.

The routes run against the real db/parts.py writes, on a fake connection that
applies their SQL to the in-memory store of the parts tests. The queries that
decide who reads or hears something are run for real on SQLite. Other reads are
faked.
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
from db import part_files as files_db
from db import parts as parts_db
from db import schema
from sqlite_db import SqliteConn
from test_parts_endpoints import (  # noqa: F401 (app is a fixture)
    ALUMNI, CAD, CAPTAIN, LEAD, PROGRAMMER, SHOP, VISITOR, PartsStore, _as, _progress, app,
)

NOW = datetime(2026, 10, 1, tzinfo=timezone.utc)
# The shop member usually makes, the CAD member usually designs.
ME, OTHER, BOSS = SHOP["sub"], CAD["sub"], LEAD["sub"]
ROLES = ("designer", "maker")
MEMBERS = [role for role in ROLE_DEFINITIONS if role not in ("alumni", "visitor")]

_NOTE_TABLES = """
    CREATE TABLE users (id TEXT, display_name TEXT, role TEXT, approved_by TEXT, onboarding_complete BOOLEAN,
                        banned_at TEXT, picture TEXT, hide_picture BOOLEAN);
    CREATE TABLE parts (id TEXT, designer_id TEXT, maker_id TEXT);
    CREATE TABLE part_notes (id TEXT, part_id TEXT, author_id TEXT, body TEXT, created_at TEXT,
                             is_problem BOOLEAN, resolved_at TEXT, resolved_by TEXT);
    CREATE TABLE part_contributors (part_id TEXT, user_id TEXT);
"""


class Connection:
    """Applies the statements db/parts.py and db/part_files.py write to a PeopleStore."""

    def __init__(self, store):
        self.store = store
        self.held = False

    def _sqlite(self) -> SqliteConn:
        """The store's people, parts and notes, for a query to run on."""
        conn, store = SqliteConn(_NOTE_TABLES), self.store
        for user_id, u in store.users.items():
            banned = u.get("banned_at")
            conn.raw.execute("INSERT INTO users VALUES (?, ?, ?, ?, ?, ?, ?, ?)", (
                user_id, u["display_name"], u["role"], u.get("approved_by"), u.get("onboarding_complete"),
                banned and banned.isoformat(), u.get("picture"), u.get("hide_picture", False),
            ))
        for p in store.parts.values():
            conn.raw.execute("INSERT INTO parts VALUES (?, ?, ?)", (p["id"], p.get("designer_id"), p.get("maker_id")))
        for n in store.part_notes:
            resolved = n.get("resolved_at")
            conn.raw.execute("INSERT INTO part_notes VALUES (?, ?, ?, ?, ?, ?, ?, ?)", (
                n["id"], n["part_id"], n["author_id"], n["body"], n["created_at"].isoformat(),
                n.get("is_problem", False), resolved and resolved.isoformat(), n.get("resolved_by"),
            ))
        for part_id, helpers in store.contributors_of.items():
            conn.raw.executemany("INSERT INTO part_contributors VALUES (?, ?)", [(part_id, u) for u in helpers])
        return conn

    async def fetchrow(self, query, key, *more):
        if "FROM part_notes n" in query:
            rows = await self._sqlite().fetch(query, str(key), *[str(a) for a in more])
            return self._dated(rows[0]) if rows else None
        if "FROM part_files" in query:
            f = self.store.files.get(str(key))
            return dict(f) if f else None
        if "FROM users WHERE id = $1" in query:
            return self.store.users.get(key)
        assert "FOR NO KEY UPDATE" in query or "FOR UPDATE" in query
        # The row lock: a second transaction waits here until the first ends.
        await self.store.lock.acquire()
        self.held = True
        p = self.store.parts.get(str(key))
        return dict(p) if p else None

    @staticmethod
    def _dated(row):
        dated = {**row, "created_at": datetime.fromisoformat(row["created_at"])}
        if dated.get("resolved_at"):
            dated["resolved_at"] = datetime.fromisoformat(dated["resolved_at"])
        return dated

    async def fetchval(self, query, *args):
        await asyncio.sleep(0)
        query = " ".join(query.split())
        store = self.store
        if query.startswith("SELECT banned_at IS NOT NULL"):
            return store.banned(args[0])
        if query.startswith("SELECT id FROM part_files"):
            mains = [(f["main_at"], i) for i, f in store.files.items()
                     if (f["part_id"], f["kind"]) == (args[0], args[1]) and f["confirmed_at"]]
            return max(mains)[1] if mains else None
        if query.startswith("DELETE FROM part_files"):
            return store.files.pop(str(args[0]))["storage_key"]
        if query.startswith("SELECT part_id FROM part_files"):
            return store.files[str(args[0])]["part_id"]
        if query.startswith("INSERT INTO part_notes"):
            return store.add_note(str(args[0]), args[1], args[2], is_problem=args[3])
        assert query.startswith("INSERT INTO parts"), query
        columns = query[query.index("(") + 1:query.index(")")].split(", ")
        return store.add_part(**dict(zip(columns, args)))

    async def fetch(self, query, *args):
        await asyncio.sleep(0)
        if "FROM part_contributors c" in query:
            return [{"user_id": u, **self.store.users[u]} for u in self.store.helpers(args[0])]
        rows = await self._sqlite().fetch(query, *[a if a is None else str(a) for a in args])
        return [self._dated(r) for r in rows] if "FROM part_notes n" in query else rows

    async def execute(self, query, *args):
        await asyncio.sleep(0)
        query = " ".join(query.split())
        store, part_id = self.store, str(args[0])
        if query.startswith(("UPDATE parts SET designer_id = $2", "UPDATE parts SET maker_id = $2")):
            store.parts[part_id][query.split()[3]] = args[1]
            if "updated_at = clock_timestamp()" in query:
                store.parts[part_id]["updated_at"] = datetime.now(timezone.utc)
        elif query.startswith("UPDATE parts SET updated_at"):
            store.parts[part_id]["updated_at"] = datetime.now(timezone.utc)
        elif query.startswith("UPDATE part_files SET confirmed_at"):
            store.files[part_id]["confirmed_at"] = store.files[part_id]["main_at"] = store.tick()
        elif query.startswith("UPDATE part_files SET main_at"):
            store.files[part_id]["main_at"] = store.tick()
        elif query.startswith("UPDATE part_notes SET resolved_at"):
            note = next(n for n in store.part_notes if n["id"] == part_id)
            note["resolved_at"], note["resolved_by"] = (NOW if args[1] else None), args[2]
        elif query.startswith("DELETE FROM part_contributors"):
            if args[1] in store.helpers(part_id):
                store.helpers(part_id).remove(args[1])
        elif query.startswith("INSERT INTO part_contributors"):
            if args[1] in store.helpers(part_id):
                return "INSERT 0 0"
            store.helpers(part_id).append(args[1])
        elif query.startswith("INSERT INTO part_handoffs"):
            keys = ("part_id", "role", "from_user", "to_user", "by_user", "note")
            store.handoffs.append({
                **dict(zip(keys, args)), "part_id": part_id, "id": str(uuid.uuid4()),
                "created_at": NOW + timedelta(seconds=len(store.handoffs)),
            })
        elif query.startswith("DELETE FROM part_notes"):
            store.part_notes[:] = [n for n in store.part_notes if (n["id"], n["part_id"]) != (part_id, str(args[1]))]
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
        self.part_notes: list[dict] = []
        self.files: dict[str, dict] = {}
        self.ticks = 0
        self.lock = asyncio.Lock()
        for user in (CAPTAIN, LEAD, CAD, SHOP, PROGRAMMER, ALUMNI):
            self.add_user(user["sub"], user["role"].replace("_", " ").title(), role=user["role"],
                          picture=f"https://pics.test/{user['sub']}")

    def add_part(self, **overrides):
        return super().add_part(**{"designer_id": None, "maker_id": None, **overrides})

    def tick(self):
        self.ticks += 1
        return NOW + timedelta(microseconds=self.ticks)

    def add_note(self, part_id, author_id, body="Why 3mm?", is_problem=False) -> str:
        note_id = str(uuid.uuid4())
        self.part_notes.append({
            "id": note_id, "part_id": part_id, "author_id": author_id, "body": body,
            "created_at": NOW + timedelta(seconds=len(self.part_notes)), "is_problem": is_problem,
        })
        return note_id

    def add_upload(self, part_id, uploaded_by, kind="pdf") -> str:
        file_id = str(uuid.uuid4())
        self.files[file_id] = {
            "part_id": part_id, "kind": kind, "uploaded_by": uploaded_by, "confirmed_at": None,
            "storage_key": f"key-{file_id}",
        }
        return file_id

    def banned(self, user_id):
        return self.users.get(user_id, {}).get("banned_at") is not None

    def ban(self, user_id):
        self.users[user_id]["banned_at"] = NOW

    def helpers(self, part_id) -> list[str]:
        return self.contributors_of.setdefault(str(part_id), [])

    def holder(self, part_id, role="maker"):
        return self.parts[part_id].get(f"{role}_id")

    def history(self, role="maker"):
        return [(h["from_user"], h["to_user"], h["by_user"]) for h in self.handoffs if h["role"] == role]

    def made_by(self, maker=ME, helpers=(), **part) -> str:
        part_id = self.add_part(maker_id=maker, **part)
        self.helpers(part_id).extend(helpers)
        return part_id

    def _person(self, user_id):
        u = self.users[user_id]
        return {"id": user_id, "display_name": u["display_name"], "picture": self._shown_picture(user_id)}

    def _joined_part(self, p):
        row = super()._joined_part(p)
        for role in ROLES:
            holder = p.get(f"{role}_id")
            if holder not in self.users or self.banned(holder):
                holder = None
            person = self._person(holder) if holder else {}
            row.update({
                f"{role}_id": holder, f"{role}_name": person.get("display_name"),
                f"{role}_picture": person.get("picture"),
            })
        row["contributors"] = [self._person(u) for u in self.helpers(p["id"]) if not self.banned(u)]
        notes = [n for n in self.part_notes if n["part_id"] == p["id"] and not self.banned(n["author_id"])]
        row["note_count"] = len(notes)
        row["problem_count"] = sum(1 for n in notes if n.get("is_problem") and not n.get("resolved_at"))
        row["last_note_id"] = notes[-1]["id"] if notes else None
        return row

    async def list_part_handoffs(self, part_id):
        def name(user_id):
            return None if user_id is None or self.banned(user_id) else self.users[user_id]["display_name"]

        def kind(h):
            if h["to_user"] is None:
                return "free"
            if h["to_user"] != h["by_user"]:
                return "handed"
            return "claimed" if h["from_user"] is None else "took"

        return [
            {**h, "kind": kind(h), "from_name": name(h["from_user"]), "to_name": name(h["to_user"]),
             "by_name": name(h["by_user"])}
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


def _member(store, role, name="2"):
    user = {"sub": f"{role}-{name}", "role": role}
    store.add_user(user["sub"], role, role=role)
    return user


def _claim(app, user, part):
    return _as(app, _named(user)).post(f"/parts/{part}/claim")


def _join(app, user, part, who=None):
    body = {"user_id": who} if who else None
    return _as(app, _named(user)).post(f"/parts/{part}/contributors", json=body)


def _leave(app, user, part, who="me"):
    return _as(app, _named(user)).delete(f"/parts/{part}/contributors/{who}")


def _hand(app, user, part, to, expected, role="maker", **body):
    return _as(app, _named(user)).post(
        f"/parts/{part}/handoff", json={"role": role, "user_id": to, "expected_user_id": expected, **body},
    )


def _say(app, user, part, body="Why 3mm?"):
    return _as(app, _named(user)).post(f"/parts/{part}/notes", json={"body": body})


def _unsay(app, user, part, note):
    return _as(app, _named(user)).delete(f"/parts/{part}/notes/{note}")


def _pushed(store):
    """(recipient, body) of every push, and forget them."""
    sent = [(recipient, p[3]) for p in store.pushes for recipient in p[0]]
    store.pushes.clear()
    return sent


# ── Who may do what ─────────────────────────────────────────────────────

def test_people_lists_every_member(app, store):
    store.add_user("new", "New", role="cad_lead", approved_by=None)
    resp = _as(app, ALUMNI).get("/parts/people")
    assert resp.status_code == 200
    assert {p["id"] for p in resp.json()} == {CAPTAIN["sub"], BOSS, OTHER, ME, PROGRAMMER["sub"]}
    assert set(resp.json()[0]) == {"id", "display_name", "subteam"}
    subteams = {p["id"]: p["subteam"] for p in resp.json()}
    assert (subteams[PROGRAMMER["sub"]], subteams[CAPTAIN["sub"]]) == ("programming", None)
    assert _as(app, VISITOR).get("/parts/people").status_code == 403


@pytest.mark.parametrize("target", ["visitor-9", "alumni-1", "gone", "waiting", "half-joined", "nobody-at-all"])
def test_only_members_can_be_put_on_a_part(app, store, target):
    store.add_user("visitor-9", "Visitor", role="visitor")
    store.add_user("gone", "Gone", role="cad_member", banned_at=NOW)
    store.add_user("waiting", "Waiting", role="cad_lead", approved_by=None)
    store.add_user("half-joined", "Half", role="cad_member", onboarding_complete=False)
    part = store.made_by()
    for resp in (
        _hand(app, LEAD, part, target, ME), _hand(app, LEAD, part, target, None, "designer"),
        _join(app, LEAD, part, target),
    ):
        assert (resp.status_code, resp.json()["detail"]) == (400, "That person can't be put on a part")
    assert store.holder(part) == ME and not store.handoffs and not store.pushes


@pytest.mark.parametrize("role", list(ROLE_DEFINITIONS))
def test_who_may_claim_join_and_leave(app, store, role):
    user = _member(store, role)
    code = 200 if role in MEMBERS else 403
    assert _claim(app, user, store.add_part()).status_code == code
    part = store.made_by(maker=OTHER)
    assert _join(app, user, part).status_code == code
    assert _leave(app, user, part).status_code == code


@pytest.mark.parametrize("held", ROLES)
@pytest.mark.parametrize("role", list(ROLE_DEFINITIONS))
def test_who_may_take_over_hand_on_and_set_free(app, store, role, held):
    user = _member(store, role)
    me, code = user["sub"], 200 if role in MEMBERS else 403
    holder = _member(store, "cad_member", "holder")["sub"]
    # Someone else's place throughout: holding it is not needed.
    for to in (me, OTHER, None):
        part = store.add_part(**{f"{held}_id": holder})
        assert _hand(app, user, part, to, holder, held).status_code == code, to
        assert store.holder(part, held) == (to if code == 200 else holder)
        if code == 200:
            assert store.history(held)[-1] == (holder, to, me)
        assert [recipient for recipient, _ in _pushed(store)] == (
            [] if code != 200 or to is None else [holder] if to == me else [to, holder]
        )


@pytest.mark.parametrize("held", ROLES)
@pytest.mark.parametrize("role", list(ROLE_DEFINITIONS))
def test_who_may_be_chosen(app, store, role, held):
    target = _member(store, role, "chosen")["sub"]
    resp = _hand(app, CAD, store.add_part(), target, None, held)
    assert resp.status_code == (200 if role in MEMBERS else 400)
    listed = {p["id"] for p in _as(app, CAD).get("/parts/people").json()}
    assert (target in listed) == (role in MEMBERS)


@pytest.mark.parametrize("role", list(ROLE_DEFINITIONS))
def test_who_may_read_write_and_delete_notes(app, store, role):
    user = _member(store, role)
    part = store.add_part()
    theirs = store.add_note(part, OTHER)
    write = 200 if role in MEMBERS else 403
    assert _as(app, user).get(f"/parts/{part}/notes").status_code == (403 if role == "visitor" else 200)
    resp = _say(app, user, part)
    assert resp.status_code == write
    if write == 200:
        assert _unsay(app, user, part, resp.json()["id"]).status_code == 204
    else:
        # Not even one written while they were still a member.
        assert _unsay(app, user, part, store.add_note(part, user["sub"])).status_code == 403
    lead = role in ("captain", "mentor") or role.endswith("_lead")
    assert _unsay(app, user, part, theirs).status_code == (204 if lead else 403)


# ── Claiming and helpers ────────────────────────────────────────────────

def test_claim_takes_the_making_and_leaves_the_rest(app, store):
    part = store.add_part(stage="ready", designer_id=OTHER)
    store.helpers(part).append(ME)
    body = _claim(app, SHOP, part).json()
    assert (body["maker_id"], body["maker_name"], body["designer_id"], body["stage"], body["contributors"]) == (
        ME, "Manufacturing Member", OTHER, "ready", [],
    )
    assert store.history() == [(None, ME, ME)] and not store.history("designer") and not store.pushes
    for user in (SHOP, CAD):
        resp = _claim(app, user, part)
        assert (resp.status_code, resp.json()["detail"]) == (409, "Part is already assigned")
    assert len(store.handoffs) == 1


async def test_two_people_claiming_at_once(store):
    part = store.add_part()
    results = await asyncio.gather(db.claim_part(part, ME), db.claim_part(part, OTHER), return_exceptions=True)
    assert [type(r) for r in results] == [dict, db.PartAssignedError]
    assert store.holder(part) == ME and store.history() == [(None, ME, ME)]


@pytest.mark.parametrize("role", ROLES)
async def test_two_people_taking_one_role_at_once(store, role):
    part = store.add_part(**{f"{role}_id": BOSS})
    results = await asyncio.gather(
        db.hand_off_part(part, ME, role, ME, BOSS, None, False),
        db.hand_off_part(part, OTHER, role, OTHER, BOSS, None, False),
        return_exceptions=True,
    )
    assert [type(r) for r in results] == [tuple, db.PartHandedOnError]
    assert store.history(role) == [(BOSS, ME, ME)]


async def test_two_people_taking_different_roles_at_once(store):
    part = store.add_part()
    await asyncio.gather(
        db.hand_off_part(part, ME, "maker", ME, None, None, False),
        db.hand_off_part(part, OTHER, "designer", OTHER, None, None, False),
    )
    assert (store.holder(part), store.holder(part, "designer")) == (ME, OTHER)


def test_a_banned_maker_counts_as_nobody(app, store):
    part = store.made_by(maker=OTHER)
    store.ban(OTHER)
    assert _join(app, SHOP, part).json()["detail"] == "Claim the part instead"
    assert _claim(app, SHOP, part).status_code == 200
    assert store.history() == [(OTHER, ME, ME)]


def test_installed_parts_are_not_claimed_or_joined(app, store):
    free, made = store.add_part(stage="installed"), store.made_by(stage="installed")
    for resp in (_claim(app, SHOP, free), _join(app, CAD, made)):
        assert (resp.status_code, resp.json()["detail"]) == (400, "Part is already installed")


def test_archived_parts_are_read_only(app, store):
    part = store.made_by(helpers=[OTHER], archived_at=NOW)
    note = store.add_note(part, ME)
    for resp in (
        _claim(app, SHOP, part), _join(app, CAPTAIN, part), _leave(app, CAD, part),
        _hand(app, LEAD, part, OTHER, ME), _hand(app, LEAD, part, OTHER, None, "designer"),
        _say(app, SHOP, part), _unsay(app, SHOP, part, note), _unsay(app, LEAD, part, note),
    ):
        assert (resp.status_code, resp.json()["detail"]) == (409, "That part is archived")
    assert store.holder(part) == ME and store.helpers(part) == [OTHER] and not store.handoffs
    assert [n["id"] for n in store.part_notes] == [note] and not store.pushes
    assert [n["id"] for n in _as(app, CAD).get(f"/parts/{part}/notes").json()] == [note]


def test_joining(app, store):
    part = store.made_by()
    assert [c["id"] for c in _join(app, CAD, part).json()["contributors"]] == [OTHER]
    assert _join(app, CAD, part).status_code == 200 and store.helpers(part) == [OTHER]
    resp = _join(app, SHOP, part)
    assert (resp.status_code, resp.json()["detail"]) == (409, "You are already making this part")
    assert _join(app, LEAD, part, ME).json()["detail"] == "That person is already making this part"
    assert _join(app, CAD, part, BOSS).status_code == 403
    assert not store.handoffs and not store.pushes

    assert _join(app, LEAD, part, CAPTAIN["sub"]).status_code == 200
    assert _pushed(store) == [(CAPTAIN["sub"], "Cad Lead added you to “Plate”")]
    assert _join(app, LEAD, part, CAPTAIN["sub"]).status_code == 200 and not store.pushes
    assert _join(app, CAD, store.add_part(designer_id=OTHER)).status_code == 400


def test_when_the_maker_leaves_the_earliest_helper_takes_over(app, store):
    part = store.made_by(helpers=[BOSS, OTHER, CAPTAIN["sub"]], designer_id=ME)
    store.ban(BOSS)
    body = _leave(app, SHOP, part).json()
    assert (body["maker_id"], body["designer_id"]) == (OTHER, ME)
    assert [c["id"] for c in body["contributors"]] == [CAPTAIN["sub"]]
    assert store.history() == [(ME, OTHER, ME)] and not store.pushes
    _leave(app, CAPTAIN, part)
    assert _leave(app, CAD, part).json()["maker_id"] is None
    assert store.history()[-1] == (OTHER, None, OTHER)
    assert store.holder(part, "designer") == ME and not store.history("designer")


def test_a_helper_who_may_no_longer_be_on_parts_is_passed_over(app, store):
    part = store.made_by(helpers=[OTHER, BOSS])
    store.users[OTHER]["role"] = "visitor"
    assert _leave(app, SHOP, part).json()["maker_id"] == BOSS
    # Nobody left who may make it: it is free, and they stay listed.
    assert _leave(app, LEAD, part).json()["maker_id"] is None
    assert store.helpers(part) == [OTHER]


def test_only_a_change_of_designer_or_maker_bumps_updated_at(app, store):
    old = NOW - timedelta(days=1)
    part = store.add_part(updated_at=old)
    _claim(app, SHOP, part)
    assert store.parts[part]["updated_at"] > old
    store.parts[part]["updated_at"] = old
    _join(app, CAD, part)
    _leave(app, CAD, part)
    _say(app, CAD, part)
    assert store.parts[part]["updated_at"] == old
    _hand(app, CAD, part, OTHER, None, "designer")
    assert store.parts[part]["updated_at"] > old


def test_removing_other_people_needs_release(app, store):
    part = store.made_by(helpers=[OTHER])
    assert _leave(app, CAD, part, ME).status_code == 403
    # As on tasks, this route only takes helpers off; the maker stays.
    assert _leave(app, LEAD, part, ME).json()["maker_id"] == ME
    assert _leave(app, LEAD, part, OTHER).json()["contributors"] == []
    assert not store.handoffs


# ── Handing over ────────────────────────────────────────────────────────

def test_the_two_roles_move_independently(app, store):
    part = store.made_by(helpers=[OTHER, BOSS], designer_id=ME)
    body = _hand(app, SHOP, part, OTHER, ME, note="  Holes left to tap  ").json()
    assert (body["maker_id"], body["designer_id"]) == (OTHER, ME)
    # The new maker stops being a helper; the other helpers stay.
    assert [c["id"] for c in body["contributors"]] == [BOSS]
    assert store.history() == [(ME, OTHER, ME)] and store.handoffs[0]["note"] == "Holes left to tap"
    assert _pushed(store) == [(OTHER, "Manufacturing Member handed you the making of “Plate”: Holes left to tap")]

    body = _hand(app, SHOP, part, BOSS, ME, "designer").json()
    assert (body["maker_id"], body["designer_id"]) == (OTHER, BOSS)
    # Designing is not helping to make: they stay a helper.
    assert [c["id"] for c in body["contributors"]] == [BOSS]
    assert store.history("designer") == [(ME, BOSS, ME)] and len(store.history()) == 1
    assert _pushed(store) == [(BOSS, "Manufacturing Member made you the designer of “Plate”")]


def test_one_person_may_be_both(app, store):
    part = store.add_part()
    _claim(app, SHOP, part)
    body = _hand(app, SHOP, part, ME, None, "designer").json()
    assert (body["designer_id"], body["maker_id"]) == (ME, ME)
    body = _hand(app, SHOP, part, None, ME).json()
    assert (body["designer_id"], body["maker_id"]) == (ME, None)


@pytest.mark.parametrize("role", ROLES)
def test_the_person_replaced_hears_who_has_it(app, store, role):
    part = store.add_part(**{f"{role}_id": ME})
    assert _hand(app, CAD, part, OTHER, ME, role).status_code == 200
    has = "is the designer of" if role == "designer" else "has the making of"
    assert _pushed(store) == [(ME, f"Cad Member {has} “Plate” now")]


@pytest.mark.parametrize("role", ROLES)
def test_setting_a_role_free_pushes_no_one(app, store, role):
    part = store.made_by(maker=ME, helpers=[OTHER], designer_id=ME)
    body = _hand(app, CAD, part, None, ME, role, note="   ").json()
    assert body[f"{role}_id"] is None and [c["id"] for c in body["contributors"]] == [OTHER]
    assert store.handoffs[0]["note"] is None and not store.pushes


@pytest.mark.parametrize("role", ROLES)
@pytest.mark.parametrize("expected", [None, OTHER])
def test_a_stale_expected_person_is_409(app, store, role, expected):
    # The other role is held by who they name, which mustn't count.
    part = store.add_part(designer_id=OTHER, maker_id=OTHER)
    store.parts[part][f"{role}_id"] = ME
    resp = _hand(app, LEAD, part, BOSS, expected, role)
    assert (resp.status_code, resp.json()["detail"]) == (409, "Someone else has this part now")
    assert store.holder(part, role) == ME and not store.handoffs and not store.pushes


def test_handing_to_the_current_holder_is_400(app, store):
    assert _hand(app, SHOP, store.made_by(), ME, ME).status_code == 400
    assert _hand(app, LEAD, store.add_part(), None, None, "designer").status_code == 400
    assert not store.handoffs


@pytest.mark.parametrize("role", ROLES)
def test_only_a_lead_changes_an_installed_part(app, store, role):
    part = store.add_part(stage="installed", **{f"{role}_id": ME})
    for user in (SHOP, CAD):
        assert _hand(app, user, part, OTHER, ME, role).status_code == 403
    assert not store.handoffs
    assert _hand(app, LEAD, part, OTHER, ME, role).status_code == 200


def test_leaving_the_making_of_an_installed_part_needs_a_lead(app, store):
    part = store.made_by(stage="installed", helpers=[OTHER, PROGRAMMER["sub"]])
    resp = _leave(app, SHOP, part)
    assert (resp.status_code, resp.json()["detail"]) == (403, "Only the authority set may hand over an installed part")
    assert store.holder(part) == ME and not store.handoffs
    # A helper is not the maker, so may still leave.
    assert _leave(app, PROGRAMMER, part).status_code == 200
    assert store.helpers(part) == [OTHER] and store.holder(part) == ME
    store.parts[part]["maker_id"] = BOSS
    assert _leave(app, LEAD, part).json()["maker_id"] == OTHER
    assert store.history() == [(BOSS, OTHER, BOSS)]


@pytest.mark.parametrize("role", ROLES)
def test_a_banned_holder_is_handed_on_as_nobody(app, store, role):
    part = store.add_part(**{f"{role}_id": ME})
    store.ban(ME)
    assert _hand(app, CAD, part, OTHER, ME, role).status_code == 409
    assert not store.handoffs and not store.pushes
    assert _hand(app, LEAD, part, OTHER, None, role).status_code == 200
    assert store.holder(part, role) == OTHER and store.history(role) == [(ME, OTHER, BOSS)]
    assert [recipient for recipient, _ in _pushed(store)] == [OTHER]


@pytest.mark.parametrize("change", [{"role": "visitor"}, {"role": "cad_lead", "approved_by": None}])
def test_a_replaced_person_who_cannot_see_parts_hears_nothing(app, store, change):
    part = store.made_by()
    store.users[ME].update(change)
    assert _hand(app, CAD, part, OTHER, ME).status_code == 200
    assert not store.pushes


@pytest.mark.parametrize("body, code", [
    ({"note": "x" * 500}, 200), ({"note": " " + "x" * 500 + " "}, 200), ({"note": "x" * 501}, 400),
    ({"note": "a\x00b"}, 400), ({"extra": 1}, 422), ({"role": "helper"}, 422),
])
def test_handoff_body(app, store, body, code):
    body = {"role": "maker", "user_id": OTHER, "expected_user_id": ME, **body}
    assert _as(app, SHOP).post(f"/parts/{store.made_by()}/handoff", json=body).status_code == code


@pytest.mark.parametrize("missing", ["role", "user_id", "expected_user_id"])
def test_every_handoff_field_must_be_sent(app, store, missing):
    body = {"role": "maker", "user_id": ME, "expected_user_id": None}
    del body[missing]
    assert _as(app, LEAD).post(f"/parts/{store.add_part()}/handoff", json=body).status_code == 422


def test_unknown_parts_are_404(app, store):
    missing = uuid.uuid4()
    for resp in (
        _claim(app, SHOP, missing), _join(app, SHOP, missing), _leave(app, SHOP, missing),
        _hand(app, SHOP, missing, ME, None), _progress(app, SHOP, missing, expected_stage="ready", stage="making"),
        _say(app, SHOP, missing), _as(app, SHOP).get(f"/parts/{missing}/notes"),
        _unsay(app, SHOP, missing, uuid.uuid4()),
    ):
        assert resp.status_code == 404


def test_handoff_pushes_link_to_the_part(app, store):
    part = store.made_by()
    link = (f"/parts?part={part}", f"part-{part}")
    _hand(app, LEAD, part, OTHER, ME)
    assert store.pushes == [
        ([OTHER], "part_update", "New part", "Cad Lead handed you the making of “Plate”", *link),
        ([ME], "part_update", "Part handed on", "Cad Member has the making of “Plate” now", *link),
    ]


def test_a_long_handoff_note_is_cut_short_in_the_push_only(app, store):
    note = "孔" * 500
    assert _hand(app, SHOP, store.made_by(), OTHER, ME, note=note).status_code == 200
    assert store.handoffs[0]["note"] == note
    assert _pushed(store) == [(OTHER, "Manufacturing Member handed you the making of “Plate”: " + "孔" * 119 + "…")]


# ── What fills itself in ────────────────────────────────────────────────

def test_whoever_adds_a_part_designed_it(app, store):
    body = _as(app, CAD).post("/parts", json={"name": "x"}).json()
    assert (body["designer_id"], body["designer_name"], body["maker_id"]) == (OTHER, "Cad Member", None)
    # The part's "added by" says it; it is no handoff and no news.
    assert not store.handoffs and not store.pushes


@pytest.mark.parametrize("field", ["designer_id", "maker_id", "assignee_id"])
def test_create_and_edit_take_no_people(app, store, field):
    client = _as(app, LEAD)
    assert client.post("/parts", json={"name": "x", field: ME}).status_code == 422
    assert client.patch(f"/parts/{store.add_part()}", json={field: ME}).status_code == 422


@pytest.mark.parametrize("before", [None, "banned"])
async def test_the_first_drawing_names_a_missing_designer(store, monkeypatch, before):
    monkeypatch.setattr(files_db, "_query", parts_db._query)
    if before:
        store.add_user("banned", "Gone", role="cad_member", banned_at=NOW)
    part = store.add_part(designer_id=before, maker_id=ME)
    await db.confirm_part_file(store.add_upload(part, OTHER, kind="step"), OTHER)
    assert store.holder(part, "designer") == before and not store.handoffs
    drawing = store.add_upload(part, OTHER)
    await db.confirm_part_file(drawing, OTHER)
    assert store.holder(part, "designer") == OTHER and store.holder(part) == ME
    assert store.history("designer") == [(before, OTHER, OTHER)]
    # Confirming again, or a later drawing by someone else, changes nothing.
    await db.confirm_part_file(drawing, OTHER)
    await db.confirm_part_file(store.add_upload(part, BOSS), BOSS)
    assert store.holder(part, "designer") == OTHER and len(store.handoffs) == 1 and not store.pushes


async def test_two_first_drawings_at_once_name_one_designer(store):
    part = store.add_part()
    await asyncio.gather(
        db.confirm_part_file(store.add_upload(part, OTHER), OTHER),
        db.confirm_part_file(store.add_upload(part, ME), ME),
    )
    assert store.history("designer") == [(None, OTHER, OTHER)]


def _start(app, part, user=SHOP, **body):
    return _progress(app, _named(user), part, expected_stage="ready", stage="making", **body)


def test_starting_a_part_nobody_makes_takes_the_making(app, store):
    part = store.add_part(stage="ready", designer_id=OTHER)
    store.helpers(part).append(ME)
    body = _start(app, part).json()
    assert (body["maker_id"], body["designer_id"], body["stage"], body["contributors"]) == (ME, OTHER, "making", [])
    assert store.history() == [(None, ME, ME)] and not store.pushes


@pytest.mark.parametrize("role", MEMBERS)
def test_starting_leaves_whoever_is_making_it(app, store, role):
    maker = _member(store, role, "maker")["sub"]
    part = store.made_by(maker=maker, stage="ready")
    assert _start(app, part).json()["maker_id"] == maker
    assert not store.handoffs and not store.pushes


def test_starting_replaces_a_banned_maker(app, store):
    part = store.made_by(maker=OTHER, stage="ready")
    store.ban(OTHER)
    assert _start(app, part).json()["maker_id"] == ME
    assert store.history() == [(OTHER, ME, ME)] and not store.pushes


def test_only_a_move_to_making_takes_a_part(app, store):
    part = store.add_part(stage="making")
    for body in ({"qty_made": 1}, {"stage": "making", "qty_made": 1}, {"stage": "made"}):
        assert _progress(app, SHOP, part, expected_stage="making", **body).status_code == 200
    assert store.holder(part) is None and not store.handoffs


def test_correcting_a_made_part_back_names_no_maker(app, store):
    part = store.add_part(stage="made", qty_made=1)
    resp = _progress(app, SHOP, part, expected_stage="made", stage="making", qty_made=0)
    assert (resp.status_code, resp.json()["maker_id"]) == (200, None)
    assert not store.handoffs


def test_a_refused_move_changes_nobody(app, store):
    part = store.add_part(stage="ready")
    assert _start(app, part, user=CAD).status_code == 403
    assert _progress(app, SHOP, part, expected_stage="made", stage="making").status_code == 409
    assert store.holder(part) is None and not store.handoffs


def test_take_over_is_no_longer_accepted(app, store):
    assert _start(app, store.add_part(stage="ready"), take_over=True).status_code == 422


def test_being_on_a_part_gives_no_extra_rights(app, store):
    part = store.made_by(maker=OTHER, designer_id=OTHER, stage="ready")
    assert _start(app, part, user=CAD).status_code == 403


def test_later_stages_remove_nobody(app, store):
    part = store.made_by(helpers=[OTHER], designer_id=BOSS, stage="making")
    body = _progress(app, SHOP, part, expected_stage="making", stage="made").json()
    assert (body["maker_id"], body["designer_id"]) == (ME, BOSS)
    assert [c["id"] for c in body["contributors"]] == [OTHER]


# ── Notes ───────────────────────────────────────────────────────────────

@pytest.mark.parametrize("stage", ["design", "ready", "making", "made", "installed"])
def test_the_maker_asks_and_the_designer_answers(app, store, stage):
    part = store.add_part(stage=stage, designer_id=OTHER, maker_id=ME)
    link = (f"/parts?part={part}&questions=1", f"part-notes-{part}")
    resp = _say(app, SHOP, part, "  Why 3mm?  ")
    assert resp.status_code == 200
    assert set(resp.json()) == {
        "id", "part_id", "author_id", "author_name", "author_picture", "body", "created_at",
        "is_problem", "resolved_at", "resolved_by_name",
    }
    assert (resp.json()["body"], resp.json()["author_name"]) == ("Why 3mm?", "Manufacturing Member")
    assert store.pushes == [([OTHER], "part_update", "Manufacturing Member on Plate", "Why 3mm?", *link)]
    store.pushes.clear()
    _say(app, CAD, part, "Stiffness")
    assert store.pushes == [([ME], "part_update", "Cad Member on Plate", "Stiffness", *link)]
    assert [n["body"] for n in _as(app, ALUMNI).get(f"/parts/{part}/notes").json()] == ["Why 3mm?", "Stiffness"]
    assert _as(app, CAD).get(f"/parts/{part}").json()["note_count"] == 2
    newest = _as(app, ALUMNI).get(f"/parts/{part}/notes").json()[-1]["id"]
    assert _as(app, CAD).get(f"/parts/{part}").json()["last_note_id"] == newest


def test_who_hears_of_a_note(app, store):
    former = _member(store, "cad_member", "former")["sub"]
    gone = _member(store, "cad_member", "gone")["sub"]
    visitor = _member(store, "cad_member", "left")["sub"]
    waiting = _member(store, "cad_lead", "waiting")["sub"]
    part = store.made_by(designer_id=OTHER, helpers=[CAPTAIN["sub"]])
    for author in (PROGRAMMER["sub"], OTHER, PROGRAMMER["sub"], former, gone, visitor, waiting, BOSS):
        store.add_note(part, author)
    store.users[former]["role"] = "alumni"
    store.users[visitor]["role"] = "visitor"
    store.users[waiting]["approved_by"] = None
    store.ban(gone)
    # Writers on another part hear nothing, nor do helpers who never wrote.
    store.add_note(store.add_part(), CAPTAIN["sub"])
    assert _say(app, LEAD, part).status_code == 200
    (push,) = store.pushes
    # Alumni have no switch for part pushes, so the former member hears nothing either.
    assert sorted(push[0]) == sorted([OTHER, ME, PROGRAMMER["sub"]])


def test_nobody_to_tell_is_no_push(app, store):
    part = store.made_by(designer_id=ME)
    assert _say(app, SHOP, part).status_code == 200
    assert not store.pushes


def test_a_long_note_is_cut_short_in_the_push_only(app, store):
    part = store.add_part(designer_id=OTHER)
    note = "孔" * 2000
    assert _say(app, SHOP, part, note).json()["body"] == note
    assert _pushed(store) == [(OTHER, "孔" * 119 + "…")]


@pytest.mark.parametrize("body, code, detail", [
    ("   ", 400, "Note can't be empty"), ("x" * 2001, 400, "Note is too long"),
    (" " + "x" * 2000 + " ", 200, None), ("a\x00b", 400, "body has invalid characters"),
])
def test_note_body(app, store, body, code, detail):
    resp = _say(app, SHOP, store.add_part(), body)
    assert resp.status_code == code
    if detail:
        assert resp.json()["detail"] == detail and not store.part_notes


def test_deleting_a_note(app, store):
    part, other = store.add_part(), store.add_part()
    note = store.add_note(part, ME)
    resp = _unsay(app, CAD, part, note)
    assert (resp.status_code, resp.json()["detail"]) == (403, "You can only delete your own notes")
    assert _unsay(app, SHOP, other, note).status_code == 404
    assert _unsay(app, SHOP, part, note).status_code == 204 and not store.part_notes
    assert _unsay(app, SHOP, part, note).status_code == 404


def test_a_banned_authors_notes_are_hidden(app, store):
    part = store.add_part()
    store.add_note(part, OTHER)
    kept = store.add_note(part, ME)
    store.add_note(part, None, "From a deleted account")
    store.ban(OTHER)
    notes = _as(app, CAD).get(f"/parts/{part}/notes").json()
    assert [n["id"] for n in notes][0] == kept and len(notes) == 2
    assert (notes[1]["author_id"], notes[1]["author_name"]) == (None, None)


def test_a_note_authors_hidden_picture_is_only_shown_to_them(app, store):
    part = store.add_part()
    store.add_note(part, ME)
    store.users[ME]["hide_picture"] = True
    for viewer, sees in ((CAD, None), (SHOP, "mine")):
        (note,) = _as(app, {**viewer, "picture": "mine"}).get(f"/parts/{part}/notes").json()
        assert note["author_picture"] == sees


# ── Reading ─────────────────────────────────────────────────────────────

def test_history_names_the_role_newest_first_on_the_detail_only(app, store):
    part = store.add_part(stage="ready")
    _claim(app, CAD, part)
    _hand(app, CAD, part, ME, OTHER, note="Yours")
    _hand(app, CAD, part, OTHER, None, "designer")
    _leave(app, SHOP, part)
    _start(app, part)
    history = _as(app, ALUMNI).get(f"/parts/{part}").json()["handoffs"]
    assert [(h["role"], h["from_name"], h["to_name"], h["by_name"], h["note"]) for h in history] == [
        ("maker", None, "Manufacturing Member", "Manufacturing Member", None),
        ("maker", "Manufacturing Member", None, "Manufacturing Member", None),
        ("designer", None, "Cad Member", "Cad Member", None),
        ("maker", "Cad Member", "Manufacturing Member", "Cad Member", "Yours"),
        ("maker", None, "Cad Member", "Cad Member", None),
    ]
    assert set(history[0]) == {"id", "role", "kind", "from_name", "to_name", "by_name", "note", "created_at"}
    assert [h["kind"] for h in history] == ["claimed", "free", "claimed", "handed", "claimed"]
    assert "handoffs" not in _as(app, ALUMNI).get("/parts").json()[0]


def test_banned_people_are_masked(app, store):
    part = store.add_part(designer_id=OTHER)
    _claim(app, CAD, part)
    _join(app, SHOP, part)
    store.ban(OTHER)
    store.ban(ME)
    body = _as(app, CAPTAIN).get(f"/parts/{part}").json()
    for role in ROLES:
        assert (body[f"{role}_id"], body[f"{role}_name"], body[f"{role}_picture"]) == (None, None, None)
    assert body["contributors"] == []
    assert [(h["to_name"], h["by_name"]) for h in body["handoffs"]] == [(None, None)]


def test_a_hidden_picture_is_only_shown_to_its_owner(app, store):
    part = store.made_by(helpers=[OTHER], designer_id=BOSS)
    for user_id in (ME, OTHER, BOSS):
        store.users[user_id]["hide_picture"] = True
    for viewer, sees in ((SHOP, ("mine", None, None)), (CAD, (None, "mine", None)), (LEAD, (None, None, "mine"))):
        body = _as(app, {**viewer, "picture": "mine"}).get("/parts").json()[0]
        assert body["id"] == part
        assert (body["maker_picture"], body["contributors"][0]["picture"], body["designer_picture"]) == sees


def test_a_viewer_sees_their_own_hidden_picture_wherever_a_part_is_shown(app, store):
    part = store.made_by(maker=CAPTAIN["sub"], designer_id=CAPTAIN["sub"])
    store.users[CAPTAIN["sub"]]["hide_picture"] = True
    task = store.add_task()
    client = _as(app, {**CAPTAIN, "picture": "mine"})
    shown = [
        client.post(f"/tasks/{task}/parts", json={"part_ids": [part]}).json()[0],
        client.get(f"/tasks/{task}/parts").json()[0],
        client.get(f"/parts/{part}").json(),
    ]
    assert [(p["maker_picture"], p["designer_picture"]) for p in shown] == [("mine", "mine")] * 3


# ── The SQL itself ──────────────────────────────────────────────────────

def test_only_one_function_writes_the_people_and_the_history():
    source = "".join(Path(m.__file__).read_text(encoding="utf-8") for m in (parts_db, files_db))
    assert source.count("SET {column}") == 1
    assert "SET designer_id" not in source and "SET maker_id" not in source
    assert source.count("INSERT INTO part_handoffs") == 1


def test_the_queries_mask_and_order():
    part = " ".join(parts_db._SELECT_PART.split())
    for alias, role in (("ds", "designer"), ("mk", "maker")):
        assert f"CASE WHEN {alias}.banned_at IS NULL THEN p.{role}_id END AS {role}_id" in part
        assert f"CASE WHEN {alias}.banned_at IS NULL AND NOT {alias}.hide_picture THEN {alias}.picture END" in part
        assert f"LEFT JOIN users {alias} ON {alias}.id = p.{role}_id" in part
        assert f"CASE WHEN {alias}.banned_at IS NULL THEN {alias}.display_name END AS {role}_name" in part
    assert "'picture', CASE WHEN u.hide_picture THEN NULL ELSE u.picture END" in part
    assert "WHERE pc.part_id = p.id AND u.banned_at IS NULL" in part
    assert "WHERE n.part_id = p.id AND nu.banned_at IS NULL) AS note_count" in part
    assert "ORDER BY n.created_at DESC, n.id DESC LIMIT 1) AS last_note_id" in part
    ddl = " ".join(schema._PART_PEOPLE_DDL.split())
    assert "part_handoffs_part_id_idx" in ddl and "DEFAULT clock_timestamp()" in ddl
    assert "role TEXT NOT NULL CHECK (role IN ('designer','maker'))" in ddl
    assert "part_notes_part_id_idx" in ddl and "assignee" not in ddl
    assert (23, schema._migration_0023_part_people) in schema._MIGRATIONS


async def test_the_migration_names_the_creator_as_designer_once():
    conn = SqliteConn("""
        CREATE TABLE parts (id TEXT, created_by TEXT, designer_id TEXT);
        CREATE TABLE part_handoffs (part_id TEXT, role TEXT);
        INSERT INTO parts VALUES ('plain', 'a', NULL), ('chosen', 'a', 'b'), ('freed', 'a', NULL),
                                 ('claimed', 'a', NULL), ('orphan', NULL, NULL);
        INSERT INTO part_handoffs VALUES ('freed', 'designer'), ('claimed', 'maker');
    """)

    class Migrating:
        async def execute(self, sql):
            if sql == schema._PART_PEOPLE_DDL:
                return
            conn.raw.execute(sql)

    await schema._migration_0023_part_people(Migrating())
    rows = {r["id"]: r["designer_id"] for r in await conn.fetch("SELECT * FROM parts")}
    assert rows == {"plain": "a", "chosen": "b", "freed": None, "claimed": "a", "orphan": None}
    # The startup DDL leaves a freed designer free.
    assert "UPDATE parts" not in schema._PART_PEOPLE_DDL


_PEOPLE_TABLES = """
    CREATE TABLE users (id TEXT, display_name TEXT, role TEXT, approved_by TEXT,
                        onboarding_complete BOOLEAN, banned_at TEXT);
    CREATE TABLE part_contributors (part_id TEXT, user_id TEXT, added_at INTEGER);
    CREATE TABLE part_handoffs (id INTEGER, part_id TEXT, role TEXT, from_user TEXT, to_user TEXT, by_user TEXT,
                                note TEXT, created_at INTEGER);
"""


async def test_the_successor_is_the_earliest_helper_who_may_make_the_part():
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
            "INSERT INTO part_handoffs VALUES (?, ?, 'maker', ?, ?, ?, 'why', ?)",
            (number, part_id, from_user, to_user, by_user, number),
        )

    for number in range(48):
        add(number, "p", "ok", "ok", "ok")
    add(48, "p", "bad", "ok", "ok")
    add(49, "p", "ok", "bad", "ok")
    add(50, "p", "ok", "ok", "bad")
    add(99, "q", "ok", "ok", "ok")
    conn.raw.execute("INSERT INTO part_handoffs VALUES (51, 'p', 'designer', 'ok', 'ok', 'ok', NULL, 51)")

    rows = await parts_db.list_part_handoffs("p")
    assert [r["id"] for r in rows] == list(range(51, 1, -1))
    designed, *rows = rows
    assert (designed["role"], rows[0]["role"]) == ("designer", "maker")
    assert [(r["from_name"], r["to_name"], r["by_name"], r["note"]) for r in rows[:4]] == [
        ("ok", "ok", None, None), ("ok", None, "ok", "why"), (None, "ok", "ok", "why"), ("ok", "ok", "ok", "why"),
    ]
    # A banned recipient's name is hidden; the hand-off isn't mistaken for setting it free.
    assert [r["kind"] for r in rows[:4]] == ["handed", "handed", "took", "took"]
    add(100, "r", None, "ok", "ok")
    add(101, "r", "ok", None, "ok")
    add(102, "r", None, "bad", "bad")
    assert [r["kind"] for r in await parts_db.list_part_handoffs("r")] == ["claimed", "free", "claimed"]
