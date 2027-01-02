"""The CAD add-in's pairing and submissions against a real Postgres, with
storage faked. Their rules are mostly in SQL (single use, limits, one winner in
a race, matching), which a faked `db` would only repeat.

Skipped unless CAD_TEST_DATABASE_URL names a disposable database on this
computer; it gets the schema and some made-up rows:

    CAD_TEST_DATABASE_URL=postgres://postgres@127.0.0.1:5432/scratch pytest tests/test_cad_postgres.py
"""

import asyncio
import contextlib
import logging
import os
import uuid
from datetime import timedelta
from urllib.parse import urlsplit

import asyncpg
import httpx
import pytest
from fastapi import FastAPI

import db
from core import account_state, push_notify, storage
from core.security import issue_jwt
from db import connection
from endpoints import cad, part_files
from endpoints.cad import router as cad_router
from endpoints.parts import current_season

URL = os.environ.get("CAD_TEST_DATABASE_URL", "")
pytestmark = pytest.mark.skipif(
    urlsplit(URL).hostname not in ("127.0.0.1", "localhost"), reason="CAD_TEST_DATABASE_URL isn't a local database",
)

PDF = b"%PDF-1.7\n%made up\n"
STEP = b"ISO-10303-21;\nHEADER;"


class World:
    """A fake bucket, the pushes sent, and clients for the app."""

    def __init__(self):
        self.objects: dict[str, bytes] = {}
        self.deleted: list[str] = []
        self.pushes: list = []
        self.run = uuid.uuid4().hex[:8]

    async def sql(self, query, *args):
        async with connection.db_connection(connection.DB_NAME) as conn:
            return await conn.fetch(query, *args)

    async def user(self, role="cad_member", label="u") -> str:
        user_id = f"{label}-{uuid.uuid4().hex[:8]}"
        await self.sql(
            "INSERT INTO users (id, email, name, given_name, display_name, role, onboarding_complete) "
            "VALUES ($1, $2, 'Test', 'Test', $1, $3, true)",
            user_id, f"{user_id}@example.com", role,
        )
        return user_id

    async def set_role(self, user_id, role):
        row = await self.sql(
            "UPDATE users SET role = $2 WHERE id = $1 "
            "RETURNING banned_at, role, approved_by, onboarding_complete", user_id, role,
        )
        account_state.apply(user_id, row[0])

    @contextlib.asynccontextmanager
    async def holding_part(self, part_id):
        """Hold a part's row, so requests that need it pile up behind. Yields a
        wait for that many to be blocked, or for `unless` to finish instead."""
        conn = await asyncpg.connect(URL, ssl=False)

        async def waiting(count, unless=None):
            for _ in range(500):
                blocked = await conn.fetchval(
                    "SELECT count(*) FROM pg_stat_activity "
                    "WHERE datname = current_database() AND wait_event_type = 'Lock'")
                if blocked >= count or (unless and unless.done()):
                    return
                await asyncio.sleep(0.01)
                await conn.execute("SELECT pg_stat_clear_snapshot()")
            raise AssertionError("nothing waited")

        try:
            async with conn.transaction():
                await conn.execute("SELECT 1 FROM parts WHERE id = $1 FOR UPDATE", uuid.UUID(part_id))
                yield waiting
        finally:
            await conn.close()

    def client(self, user_id: str | None = None, token: str | None = None, address: str | None = None):
        app = FastAPI()
        app.include_router(cad_router, prefix="/cad")
        headers = {}
        if token:
            headers["Authorization"] = f"Bearer {token}"
        headers["fly-client-ip"] = address or f"{self.run}-{uuid.uuid4().hex}"
        cookies = {}
        if user_id:
            cookies["auth_token"] = issue_jwt(
                {"id": user_id, "email": "x@example.com", "role": "cad_member", "onboarding_complete": True},
            )
        return httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://test", headers=headers, cookies=cookies,
        )

    async def start(self, name="SHOP-PC", address=None) -> dict:
        async with self.client(address=address) as c:
            return (await c.post("/cad/pairings", json={"device_name": name})).json()

    async def pair(self, user_id: str, name="SHOP-PC") -> tuple[str, str]:
        """A connected computer: (token, device id)."""
        started = await self.start(name)
        async with self.client(user_id) as c:
            assert (await c.post("/cad/pairings/approve", json={"code": started["code"]})).status_code == 200
        async with self.client() as c:
            claimed = (await c.post("/cad/pairings/claim", json={"secret": started["secret"]})).json()
        return claimed["token"], claimed["device_id"]

    def body(self, number=None, files=(("plate.pdf", PDF),), fingerprint="a", **changes) -> dict:
        return {
            "submission_id": str(uuid.uuid4()), "part_number": number or f"{self.run}-{uuid.uuid4().hex[:6]}",
            "name": "Gearbox plate", "material": "6061", "process": "cnc_router", "qty_needed": 2,
            "fingerprint": fingerprint * 64,
            "files": [{"filename": name, "size_bytes": len(data)} for name, data in files], **changes,
        }

    def upload(self, answer: dict, *data: bytes) -> None:
        for upload, content in zip(answer["uploads"], data or [PDF] * len(answer["uploads"])):
            self.objects[upload["upload_url"]] = content

    async def submit(self, token, body, *data) -> dict:
        """Submit, upload and complete."""
        async with self.client(token=token) as c:
            answer = (await c.post("/cad/submissions", json=body)).json()
            if answer["status"] != "uploading":
                return answer
            self.upload(answer, *data)
            done = await c.post(f"/cad/submissions/{body['submission_id']}/complete")
        assert done.status_code == 200, done.text
        return done.json()

    async def part(self, part_id) -> dict:
        return dict((await self.sql("SELECT * FROM parts WHERE id = $1", uuid.UUID(part_id)))[0])

    async def files(self, part_id) -> list[dict]:
        """The part's checked files, main ones first."""
        return [dict(r) for r in await db.list_part_files(uuid.UUID(part_id))]


@pytest.fixture
def run(monkeypatch):
    """Run `scenario(world)` on one event loop with its own connection pool."""
    world = World()
    real_pool = asyncpg.create_pool

    def create_pool(*args, **kwargs):
        kwargs["ssl"] = False
        return real_pool(*args, **kwargs)

    async def presign_upload(key, content_type, size):
        return key

    async def head(key):
        return len(world.objects[key]) if key in world.objects else None

    async def read_start(key, n):
        return world.objects[key][:n]

    async def delete(key):
        world.deleted.append(key)

    monkeypatch.setenv("DATABASE_URL", URL)
    monkeypatch.setattr(asyncpg, "create_pool", create_pool)
    monkeypatch.setattr(storage, "enabled", lambda: True)
    for fake in (presign_upload, head, read_start, delete):
        monkeypatch.setattr(storage, fake.__name__, fake)
    monkeypatch.setattr(push_notify, "notify_part_drawing", lambda part, people: world.pushes.append(people))
    # Everyone's limit together would otherwise depend on earlier tests.
    monkeypatch.setattr(cad, "PAIRINGS_OVERALL", 10_000)

    def run_scenario(scenario):
        async def main():
            connection._pools.clear()
            try:
                await db.init_db()
                await db.run_migrations()
                await account_state.refresh()
                await scenario(world)
            finally:
                await db.close_pool()

        asyncio.run(main())

    return run_scenario


# ── Pairing ─────────────────────────────────────────────────────────────────


def test_pairing_once_through(run, caplog):
    async def scenario(w):
        user = await w.user()
        started = await w.start("Ana's laptop")
        async with w.client() as c:
            pending = await c.post("/cad/pairings/claim", json={"secret": started["secret"]})
            assert (pending.status_code, pending.json()) == (202, {"status": "pending"})
        async with w.client(user) as c:
            typed = started["code"].replace("-", "").lower()
            assert (await c.post("/cad/pairings/lookup", json={"code": typed})).json() == {
                "device_name": "Ana's laptop"}
            assert (await c.post("/cad/pairings/approve", json={"code": started["code"]})).status_code == 200
            # Asked again because the answer was lost.
            assert (await c.post("/cad/pairings/approve", json={"code": started["code"]})).status_code == 200
        async with w.client(await w.user()) as c:
            assert (await c.post("/cad/pairings/approve", json={"code": started["code"]})).status_code == 409
        async with w.client() as c:
            claimed = await c.post("/cad/pairings/claim", json={"secret": started["secret"]})
            assert claimed.status_code == 200
            token = claimed.json()["token"]
            assert (await c.post("/cad/pairings/claim", json={"secret": started["secret"]})).status_code == 409
            assert (await c.post("/cad/pairings/claim", json={"secret": "nope"})).status_code == 404
        async with w.client(user) as c:
            devices = (await c.get("/cad/devices")).json()
            assert [(d["name"], d["last_used_at"]) for d in devices] == [("Ana's laptop", None)]
            assert token not in str(devices)
        stored = str(await w.sql("SELECT * FROM cad_pairings")) + str(await w.sql("SELECT * FROM cad_devices"))
        for secret in (started["code"], started["code"].replace("-", ""), started["secret"], token):
            assert secret not in stored and secret not in caplog.text

    with caplog.at_level(logging.DEBUG):
        run(scenario)


def test_a_pairing_expires(run):
    async def scenario(w):
        user = await w.user()
        waiting, approved = await w.start(), await w.start()
        async with w.client(user) as c:
            assert (await c.post("/cad/pairings/approve", json={"code": approved["code"]})).status_code == 200
        await w.sql("UPDATE cad_pairings SET expires_at = now() - interval '1 second'")
        async with w.client(user) as c:
            for route in ("lookup", "approve"):
                assert (await c.post(f"/cad/pairings/{route}", json={"code": waiting["code"]})).status_code == 410
        async with w.client() as c:
            assert (await c.post("/cad/pairings/claim", json={"secret": approved["secret"]})).status_code == 410
        # Gone for good once another one is made.
        await w.start()
        async with w.client() as c:
            assert (await c.post("/cad/pairings/claim", json={"secret": approved["secret"]})).status_code == 404

    run(scenario)


def test_an_approval_is_claimed_within_a_minute(run):
    async def scenario(w):
        user = await w.user()
        started = await w.start()
        async with w.client(user) as c:
            assert (await c.post("/cad/pairings/approve", json={"code": started["code"]})).status_code == 200
        left = await w.sql(
            "SELECT expires_at - now() <= interval '1 minute' AS soon FROM cad_pairings WHERE approved_by = $1", user,
        )
        assert left[0]["soon"]

    run(scenario)


def test_two_approvals_and_two_claims_at_once(run):
    async def scenario(w):
        first, second = await w.user(), await w.user()
        started = await w.start()
        async with w.client(first) as a, w.client(second) as b:
            codes = await asyncio.gather(*[
                c.post("/cad/pairings/approve", json={"code": started["code"]}) for c in (a, b)])
        assert sorted(r.status_code for r in codes) == [200, 409]
        async with w.client() as a, w.client() as b:
            claims = await asyncio.gather(*[
                c.post("/cad/pairings/claim", json={"secret": started["secret"]}) for c in (a, b)])
        assert sorted(r.status_code for r in claims) == [200, 409]
        devices = await w.sql("SELECT user_id FROM cad_devices WHERE user_id IN ($1, $2)", first, second)
        assert len(devices) == 1

    run(scenario)


def test_making_pairings_is_limited_per_address_and_overall(run, monkeypatch):
    async def scenario(w):
        await w.sql("DELETE FROM cad_pairings")
        async with w.client(address="1.2.3.4") as c:
            answers = await asyncio.gather(*[
                c.post("/cad/pairings", json={"device_name": "PC"}) for _ in range(cad.PAIRINGS_PER_ADDRESS + 5)])
        assert sorted(r.status_code for r in answers).count(200) == cad.PAIRINGS_PER_ADDRESS
        monkeypatch.setattr(cad, "PAIRINGS_OVERALL", cad.PAIRINGS_PER_ADDRESS)
        async with w.client(address="5.6.7.8") as c:
            assert (await c.post("/cad/pairings", json={"device_name": "PC"})).status_code == 429

    run(scenario)


def test_one_ipv6_network_shares_a_limit(run):
    async def scenario(w):
        await w.sql("DELETE FROM cad_pairings")

        async def start(address):
            async with w.client(address=address) as c:
                return (await c.post("/cad/pairings", json={"device_name": "PC"})).status_code

        for n in range(cad.PAIRINGS_PER_ADDRESS):
            assert await start(f"2001:db8:1:2::{n:x}") == 200
        assert await start("2001:db8:1:2::ffff") == 429
        assert await start("2001:db8:1:3::1") == 200

    run(scenario)


def test_wrong_codes_are_limited_per_member(run):
    async def scenario(w):
        user, other = await w.user(), await w.user()
        started = await w.start()
        async with w.client(user) as c:
            answers = await asyncio.gather(*[
                c.post("/cad/pairings/approve", json={"code": "ZZZZ-ZZZZ"}) for _ in range(cad.WRONG_CODES + 5)])
            assert sorted(r.status_code for r in answers).count(404) == cad.WRONG_CODES
            # Even the right one now.
            assert (await c.post("/cad/pairings/approve", json={"code": started["code"]})).status_code == 429
        async with w.client(other) as c:
            assert (await c.post("/cad/pairings/approve", json={"code": started["code"]})).status_code == 200

    run(scenario)


def test_wrong_codes_through_lookup_count_until_the_window_passes(run):
    async def scenario(w):
        user = await w.user()
        started = await w.start()
        async with w.client(user) as c:
            for _ in range(cad.WRONG_CODES):
                assert (await c.post("/cad/pairings/lookup", json={"code": "ZZZZ-ZZZZ"})).status_code == 404
            assert (await c.post("/cad/pairings/lookup", json={"code": started["code"]})).status_code == 429
            await w.sql("UPDATE cad_code_attempts SET created_at = now() - interval '11 minutes'")
            assert (await c.post("/cad/pairings/lookup", json={"code": started["code"]})).status_code == 200

    run(scenario)


def test_using_a_computer_is_noted(run):
    async def scenario(w):
        user = await w.user()
        token, _ = await w.pair(user)
        await w.submit(token, w.body())
        async with w.client(user) as c:
            assert (await c.get("/cad/devices")).json()[0]["last_used_at"]

    run(scenario)


def test_disconnecting_ends_the_token(run):
    async def scenario(w):
        user, other = await w.user(), await w.user()
        token, device = await w.pair(user)
        body = w.body()
        async with w.client(token=token) as c:
            w.upload((await c.post("/cad/submissions", json=body)).json())
        async with w.client(other) as c:
            assert (await c.get("/cad/devices")).json() == []
            assert (await c.delete(f"/cad/devices/{device}")).status_code == 404
        async with w.client(user) as c:
            gone = await asyncio.gather(c.delete(f"/cad/devices/{device}"), c.delete(f"/cad/devices/{device}"))
            assert sorted(r.status_code for r in gone) == [204, 404]
            assert (await c.get("/cad/devices")).json() == []
        async with w.client(token=token) as c:
            url = f"/cad/submissions/{body['submission_id']}/complete"
            assert (await c.post(url)).status_code == 401
            assert (await c.post("/cad/submissions", json=body)).status_code == 401
        part = await w.sql("SELECT part_id FROM cad_submissions WHERE id = $1", uuid.UUID(body["submission_id"]))
        assert await w.files(str(part[0]["part_id"])) == []

    run(scenario)


# ── Submissions ─────────────────────────────────────────────────────────────


def test_a_new_part_from_solidworks(run):
    async def scenario(w):
        user = await w.user()
        token, _ = await w.pair(user)
        body = w.body(files=(("plate.pdf", PDF), ("plate.step", STEP)))
        async with w.client(token=token) as c:
            answer = (await c.post("/cad/submissions", json=body)).json()
            assert answer["status"] == "uploading" and answer["created"] and len(answer["uploads"]) == 2
            assert await w.files(answer["part_id"]) == []
            url = f"/cad/submissions/{body['submission_id']}/complete"
            assert (await c.post(url)).status_code == 409  # nothing uploaded yet
            w.upload(answer, PDF, STEP)
            done = (await c.post(url)).json()
        assert (done["status"], done["uploads"]) == ("completed", [])
        part = await w.part(done["part_id"])
        assert (part["source"], part["stage"], part["season"]) == ("solidworks", "design", current_season())
        assert (part["created_by"], part["designer_id"], part["maker_id"]) == (user, user, None)
        assert (part["material"], part["process"], part["qty_needed"]) == ("6061", "cnc_router", 2)
        assert sorted(f["kind"] for f in await w.files(done["part_id"])) == ["pdf", "step"]
        assert w.pushes == []  # nobody is making it

    run(scenario)


def test_a_manual_part_keeps_its_edits_links_and_stage(run):
    async def scenario(w):
        user, maker = await w.user(), await w.user("manufacturing_member")
        token, _ = await w.pair(user)
        number = f"{w.run}-MAN"
        part_id = (await w.sql(
            "INSERT INTO parts (part_number, name, season, material, qty_needed, stage, created_by, maker_id) "
            "VALUES ($1, 'My own name', $2, 'Delrin', 5, 'making', $3, $3) RETURNING id",
            number, current_season(), maker,
        ))[0]["id"]
        task = (await w.sql(
            "INSERT INTO tasks (title, bucket, created_by) VALUES ('T', 'cad', $1) RETURNING id", user,
        ))[0]["id"]
        await w.sql("INSERT INTO task_parts (task_id, part_id) VALUES ($1, $2)", task, part_id)

        done = await w.submit(token, w.body(number.lower(), files=(("a.pdf", PDF), ("a.dxf", b"0\nSECTION\n"))),
                              PDF, b"0\nSECTION\n")

        assert done["part_id"] == str(part_id) and not done["created"]
        part = await w.part(done["part_id"])
        assert (part["name"], part["material"], part["qty_needed"]) == ("My own name", "Delrin", 5)
        assert part["process"] == "cnc_router"  # it was blank
        assert (part["stage"], part["source"], part["part_number"]) == ("making", "manual", number)
        assert part["designer_id"] == user  # a first drawing, and it had no designer
        assert len(await w.sql("SELECT 1 FROM task_parts WHERE part_id = $1", part_id)) == 1
        assert w.pushes == [[maker]]  # one warning for two drawings

    run(scenario)


def test_retries_and_a_reused_id(run):
    async def scenario(w):
        user, other = await w.user(), await w.user()
        token, _ = await w.pair(user)
        body = w.body()
        async with w.client(token=token) as c:
            first = (await c.post("/cad/submissions", json=body)).json()
            again = (await c.post("/cad/submissions", json=body)).json()
            assert again == first
            assert (await c.post("/cad/submissions", json={**body, "qty_needed": 9})).status_code == 409
            # A row dropped as abandoned comes back under the same id.
            await w.sql("DELETE FROM part_files WHERE part_id = $1", uuid.UUID(first["part_id"]))
            url = f"/cad/submissions/{body['submission_id']}/complete"
            w.upload(first)
            assert (await c.post(url)).status_code == 409
            assert (await c.post("/cad/submissions", json=body)).json()["uploads"] == first["uploads"]
            done = (await c.post(url)).json()
            assert done == (await c.post(url)).json() == (await c.post("/cad/submissions", json=body)).json()
        assert len(await w.files(done["part_id"])) == 1
        theirs, _ = await w.pair(other)
        async with w.client(token=theirs) as c:
            assert (await c.post("/cad/submissions", json=body)).status_code == 409
            assert (await c.post(url)).status_code == 404
        # The same member, paired again, can finish what the old pairing began.
        new_token, _ = await w.pair(user)
        async with w.client(token=new_token) as c:
            assert (await c.post("/cad/submissions", json=body)).json()["status"] == "completed"

    run(scenario)


def test_unchanged_and_changed_drawings(run):
    async def scenario(w):
        token, _ = await w.pair(await w.user())
        number = f"{w.run}-CHG"
        first = await w.submit(token, w.body(number))
        same = await w.submit(token, w.body(number, material="Brass"))
        assert (same["status"], same["uploads"], same["part_id"]) == ("unchanged", [], first["part_id"])
        assert len(await w.files(first["part_id"])) == 1
        # A kind the part didn't get isn't "unchanged".
        more = await w.submit(token, w.body(number, files=(("a.pdf", PDF), ("a.step", STEP))), PDF, STEP)
        assert more["status"] == "completed"
        changed = await w.submit(token, w.body(number, files=(("v2.pdf", PDF),), fingerprint="b"))
        assert changed["status"] == "completed"
        files = await w.files(first["part_id"])
        assert [f["filename"] for f in files if f["kind"] == "pdf"][0] == "v2.pdf"
        # Nor is one whose drawing has since been removed.
        await w.sql("DELETE FROM part_files WHERE part_id = $1", uuid.UUID(first["part_id"]))
        assert (await w.submit(token, w.body(number, fingerprint="b")))["status"] == "completed"

    run(scenario)


def test_a_bad_file_fails_the_submission_and_keeps_the_old_drawing(run):
    async def scenario(w):
        token, _ = await w.pair(await w.user())
        number = f"{w.run}-BAD"
        first = await w.submit(token, w.body(number))
        body = w.body(number, files=(("new.pdf", PDF), ("new.step", STEP)), fingerprint="b")
        url = f"/cad/submissions/{body['submission_id']}/complete"
        async with w.client(token=token) as c:
            answer = (await c.post("/cad/submissions", json=body)).json()
            w.upload(answer, PDF, b"X" * len(STEP))
            failed = await c.post(url)
            assert (failed.status_code, failed.json()["detail"]) == (
                400, "new.step: That doesn't look like a STEP file")
            assert (await c.post(url)).status_code == 400
            again = (await c.post("/cad/submissions", json=body)).json()
            assert (again["status"], again["uploads"]) == ("failed", [])
        assert [f["filename"] for f in await w.files(first["part_id"])] == ["plate.pdf"]
        assert len(w.deleted) == 2
        assert len(await w.sql("SELECT 1 FROM part_files WHERE part_id = $1", uuid.UUID(first["part_id"]))) == 1

    run(scenario)


def test_complete_twice_at_once_warns_once(run):
    async def scenario(w):
        token, _ = await w.pair(await w.user())
        maker = await w.user("manufacturing_member")
        number = f"{w.run}-TWICE"
        first = await w.submit(token, w.body(number))
        await w.sql("UPDATE parts SET stage = 'ready', maker_id = $2 WHERE id = $1",
                    uuid.UUID(first["part_id"]), maker)
        body = w.body(number, fingerprint="b")
        url = f"/cad/submissions/{body['submission_id']}/complete"
        async with w.client(token=token) as c:
            w.upload((await c.post("/cad/submissions", json=body)).json())
            async with w.holding_part(first["part_id"]) as waiting:
                sent = [asyncio.create_task(c.post(url)), asyncio.create_task(c.post(url))]
                await waiting(2)
            both = await asyncio.gather(*sent)
        assert [r.status_code for r in both] == [200, 200] and both[0].json() == both[1].json()
        assert w.pushes == [[maker]]
        assert (await w.part(first["part_id"]))["stage"] == "ready"

    run(scenario)


def test_two_submissions_for_one_new_number_make_one_part(run):
    async def scenario(w):
        user = await w.user()
        token, _ = await w.pair(user)
        number = f"{w.run}-RACE"
        async with w.client(token=token) as c:
            bodies = [w.body(number), w.body(number.lower())]
            answers = await asyncio.gather(*[c.post("/cad/submissions", json=b) for b in bodies])
            # And the same id twice at once makes one submission.
            one = w.body(f"{w.run}-SAME")
            same = await asyncio.gather(c.post("/cad/submissions", json=one), c.post("/cad/submissions", json=one))
        assert [r.status_code for r in (*answers, *same)] == [200] * 4
        assert answers[0].json()["part_id"] == answers[1].json()["part_id"]
        assert sorted(r.json()["created"] for r in answers) == [False, True]
        assert same[0].json() == same[1].json()

    run(scenario)


def test_archived_parts_free_their_number_and_stop_their_submissions(run):
    async def scenario(w):
        token, _ = await w.pair(await w.user())
        number = f"{w.run}-ARC"
        body = w.body(number)
        async with w.client(token=token) as c:
            answer = (await c.post("/cad/submissions", json=body)).json()
            w.upload(answer)
            await w.sql("UPDATE parts SET archived_at = now() WHERE id = $1", uuid.UUID(answer["part_id"]))
            assert (await c.post(f"/cad/submissions/{body['submission_id']}/complete")).status_code == 409
            assert (await c.post("/cad/submissions", json=body)).status_code == 409
        assert (await w.submit(token, w.body(number)))["part_id"] != answer["part_id"]

    run(scenario)


def test_a_full_part_refuses_more_and_records_nothing(run, monkeypatch):
    async def scenario(w):
        token, _ = await w.pair(await w.user())
        number = f"{w.run}-FULL"
        await w.submit(token, w.body(number))
        monkeypatch.setattr(part_files, "MAX_FILES_PER_PART", 1)
        body = w.body(number, fingerprint="b")
        async with w.client(token=token) as c:
            assert (await c.post("/cad/submissions", json=body)).status_code == 409
        assert not await w.sql("SELECT 1 FROM cad_submissions WHERE id = $1", uuid.UUID(body["submission_id"]))

    run(scenario)


def test_role_lost_between_submitting_and_completing(run):
    async def scenario(w):
        user = await w.user()
        token, _ = await w.pair(user)
        body = w.body()
        async with w.client(token=token) as c:
            answer = (await c.post("/cad/submissions", json=body)).json()
            w.upload(answer)
            await w.set_role(user, "programming_member")
            url = f"/cad/submissions/{body['submission_id']}/complete"
            assert (await c.post(url)).status_code == 403
        assert await w.files(answer["part_id"]) == []

    run(scenario)


def test_a_late_completion_never_replaces_a_newer_drawing(run):
    async def scenario(w):
        token, _ = await w.pair(await w.user())
        number = f"{w.run}-LATE"
        old = w.body(number, files=(("v1.pdf", PDF),), fingerprint="a")
        async with w.client(token=token) as c:
            w.upload((await c.post("/cad/submissions", json=old)).json())
            new = await w.submit(token, w.body(number, files=(("v2.pdf", PDF),), fingerprint="b"))
            late = await c.post(f"/cad/submissions/{old['submission_id']}/complete")
            assert (late.status_code, late.json()["detail"]) == (
                400, "A newer version of this part was already sent.")
            assert (await c.post("/cad/submissions", json=old)).json()["status"] == "failed"
        assert [f["filename"] for f in await w.files(new["part_id"])] == ["v2.pdf"]
        assert len(w.deleted) == 1

    run(scenario)


def test_going_back_to_the_parts_drawing_overtakes_an_unfinished_one(run):
    async def scenario(w):
        token, _ = await w.pair(await w.user())
        number = f"{w.run}-BACK"
        await w.submit(token, w.body(number))
        tried = w.body(number, files=(("tried.pdf", PDF),), fingerprint="b")
        async with w.client(token=token) as c:
            w.upload((await c.post("/cad/submissions", json=tried)).json())
            assert (await w.submit(token, w.body(number)))["status"] == "unchanged"
            assert (await c.post(f"/cad/submissions/{tried['submission_id']}/complete")).status_code == 400

    run(scenario)


def test_two_sends_in_flight_both_finish(run):
    async def scenario(w):
        token, _ = await w.pair(await w.user())
        number = f"{w.run}-BOTH"
        bodies = [w.body(number, files=(("v1.pdf", PDF),)), w.body(number, files=(("v2.pdf", PDF),), fingerprint="b")]
        # The older one adds a kind the newer one doesn't have.
        model = w.body(number, files=(("m.step", STEP),), fingerprint="c")
        async with w.client(token=token) as c:
            answers = [(await c.post("/cad/submissions", json=b)).json() for b in (model, *bodies)]
            for answer, data in zip(answers, (STEP, PDF, PDF)):
                w.upload(answer, data)
            # Creating the later ones left the earlier uploads alone.
            for b in (*bodies, model):
                done = await c.post(f"/cad/submissions/{b['submission_id']}/complete")
                assert done.json()["status"] == "completed", done.text
        assert [f["filename"] for f in await w.files(answers[0]["part_id"])] == ["m.step", "v2.pdf", "v1.pdf"]

    run(scenario)


def test_one_drawing_sent_twice_in_flight_is_added_once(run):
    async def scenario(w):
        token, _ = await w.pair(await w.user())
        maker = await w.user("manufacturing_member")
        number = f"{w.run}-DUP"
        first = await w.submit(token, w.body(number))
        await w.sql("UPDATE parts SET stage = 'making', maker_id = $2 WHERE id = $1",
                    uuid.UUID(first["part_id"]), maker)
        bodies = [w.body(number, fingerprint="b"), w.body(number, fingerprint="b")]
        async with w.client(token=token) as c:
            for b in bodies:
                w.upload((await c.post("/cad/submissions", json=b)).json())
            done = [(await c.post(f"/cad/submissions/{b['submission_id']}/complete")).json() for b in bodies]
        assert [d["status"] for d in done] == ["completed", "unchanged"]
        assert len(await w.files(first["part_id"])) == 2
        assert w.pushes == [[maker]]

    run(scenario)


def test_a_file_confirmed_in_the_app_first_still_completes(run):
    async def scenario(w):
        user = await w.user()
        token, _ = await w.pair(user)
        body = w.body(files=(("a.pdf", PDF), ("a.step", STEP)))
        async with w.client(token=token) as c:
            answer = (await c.post("/cad/submissions", json=body)).json()
            w.upload(answer, PDF, STEP)
            await db.confirm_part_file(uuid.UUID(answer["uploads"][0]["file_id"]), user)
            done = await c.post(f"/cad/submissions/{body['submission_id']}/complete")
        assert done.json()["status"] == "completed", done.text
        assert len(await w.files(answer["part_id"])) == 2

    run(scenario)


def test_resending_while_the_completion_fails_brings_nothing_back(run):
    async def scenario(w):
        token, _ = await w.pair(await w.user())
        body = w.body()
        async with w.client(token=token) as c:
            answer = (await c.post("/cad/submissions", json=body)).json()
            w.upload(answer, b"X" * len(PDF))
            async with w.holding_part(answer["part_id"]) as waiting:
                resend = asyncio.create_task(c.post("/cad/submissions", json=body))
                await waiting(1)
                complete = asyncio.create_task(c.post(f"/cad/submissions/{body['submission_id']}/complete"))
                await waiting(2, unless=complete)
            assert (await resend).status_code == 200 and (await complete).status_code == 400
        assert not await w.sql("SELECT 1 FROM part_files WHERE part_id = $1", uuid.UUID(answer["part_id"]))

    run(scenario)


def test_last_seasons_part_with_the_number_is_left_alone(run):
    async def scenario(w):
        token, _ = await w.pair(await w.user())
        number = f"{w.run}-OLD"
        insert = "INSERT INTO parts (part_number, name, season) VALUES ($1, 'P', $2) RETURNING id"
        old = (await w.sql(insert, number, current_season() - 1))[0]["id"]
        first = await w.submit(token, w.body(number))
        assert first["created"] and first["part_id"] != str(old)
        # With the number live in both seasons.
        again = await w.submit(token, w.body(number, fingerprint="b"))
        assert again["part_id"] == first["part_id"]
        assert await w.files(str(old)) == []

    run(scenario)


def test_a_match_takes_nothing_over(run):
    async def scenario(w):
        user, designer = await w.user(), await w.user()
        token, _ = await w.pair(user)
        theirs, unclaimed = f"{w.run}-THEIRS", f"{w.run}-FREE"
        for number, who in ((theirs, designer), (unclaimed, None)):
            await w.sql(
                "INSERT INTO parts (part_number, name, season, process, designer_id) "
                "VALUES ($1, 'P', $2, 'manual', $3)", number, current_season(), who,
            )
        part = await w.part((await w.submit(token, w.body(theirs)))["part_id"])
        assert (part["designer_id"], part["process"]) == (designer, "manual")
        # A model alone isn't a drawing.
        step = await w.submit(token, w.body(unclaimed, files=(("a.step", STEP),)), STEP)
        assert (await w.part(step["part_id"]))["designer_id"] is None
        # Though a part it makes is the sender's.
        new = await w.submit(token, w.body(files=(("b.step", STEP),)), STEP)
        assert (await w.part(new["part_id"]))["designer_id"] == user

    run(scenario)


def test_an_earlier_drawing_sent_again_is_a_change(run):
    async def scenario(w):
        token, _ = await w.pair(await w.user())
        number = f"{w.run}-ABA"
        for fingerprint in "aba":
            assert (await w.submit(token, w.body(number, fingerprint=fingerprint)))["status"] == "completed"

    run(scenario)


def test_abandoned_uploads_are_cleared_with_their_objects(run):
    async def scenario(w):
        token, _ = await w.pair(await w.user())
        number = f"{w.run}-STALE"
        async with w.client(token=token) as c:
            answer = (await c.post("/cad/submissions", json=w.body(number))).json()
        await w.sql("UPDATE part_files SET created_at = now() - interval '25 hours' WHERE part_id = $1",
                    uuid.UUID(answer["part_id"]))
        await w.submit(token, w.body(number, fingerprint="b"))
        assert w.deleted == [f"parts/{answer['part_id']}/{answer['uploads'][0]['file_id']}"]
        assert len(await w.sql("SELECT 1 FROM part_files WHERE part_id = $1", uuid.UUID(answer["part_id"]))) == 1

    run(scenario)
