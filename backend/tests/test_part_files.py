"""Tests for a part's files (endpoints/part_files.py).

No database and no bucket: the `db.*` calls are monkeypatched to an in-memory
store that extends the parts tests' PartsStore, and `core.storage` to a dict.
db/part_files.py is run against a fake connection, and core/storage.py only as
far as it works offline (presigning).
"""

import inspect
import logging
import threading
import uuid
from contextlib import asynccontextmanager
from datetime import datetime, timedelta, timezone
from urllib.parse import parse_qs, urlsplit
from unittest.mock import AsyncMock

import pytest
from fastapi import FastAPI, HTTPException
from botocore.exceptions import ClientError
from fastapi.testclient import TestClient

import db
import endpoints
from core import push_notify, account_state, storage
from core.permissions import ROLE_DEFINITIONS
from core.security import get_current_user
from db import parts as parts_db
from db import schema
from endpoints import part_files as routes
from test_parts_endpoints import (
    ALUMNI, CAD, CAPTAIN, SHOP, PartsStore, _as, _expected_flags, _user,
)

PDF = b"%PDF-1.7\n%stuff\n"
STEP = b"\xef\xbb\xbf\r\n ISO-10303-21;\r\nHEADER;"
DXF = b"999\r\nmade by hand\r\n  0\r\nSECTION\r\n  2\r\nHEADER\r\n"
NOW = datetime.now(timezone.utc)


class FileStore(PartsStore):
    """PartsStore plus `part_files` and the bucket."""

    def __init__(self):
        super().__init__()
        self.files: dict[str, dict] = {}
        self.objects: dict[str, bytes] = {}
        self.configured = True
        self.broken = False
        self.ticks = 0

    # ── Helpers ─────────────────────────────────────────────────────────

    def _tick(self):
        """clock_timestamp(): later on every call."""
        self.ticks += 1
        return NOW + timedelta(microseconds=self.ticks)

    def add_file(self, part_id, confirmed=True, kind="pdf", filename="plate.pdf", data=PDF, **overrides) -> str:
        file_id = str(uuid.uuid4())
        at = self._tick() if confirmed else None
        file = {
            "id": file_id, "part_id": part_id, "kind": kind, "filename": filename,
            "storage_key": f"parts/{part_id}/{file_id}", "size_bytes": len(data or b""),
            "uploaded_by": "captain-1", "created_at": NOW, "confirmed_at": at, "main_at": at,
        }
        file.update(overrides)
        self.files[file_id] = file
        if data is not None:
            self.objects[file["storage_key"]] = data
        return file_id

    def _file_row(self, f):
        user = self.users.get(f["uploaded_by"], {})
        return {
            **f, "uploaded_by_name": None if user.get("banned_at") else user.get("display_name"),
            "part_archived_at": self.parts[f["part_id"]]["archived_at"],
        }

    def _checked(self, part_id):
        mine = [f for f in self.files.values() if f["part_id"] == part_id and f["confirmed_at"]]
        return sorted(mine, key=lambda f: (f["main_at"], f["id"]), reverse=True)

    def _joined_part(self, p):
        row = super()._joined_part(p)
        drawing = next((f for f in self._checked(p["id"]) if f["kind"] == "pdf"), None)
        row["drawing_id"] = drawing and drawing["id"]
        row["drawing_filename"] = drawing and drawing["filename"]
        row["drawing_created_at"] = drawing and drawing["created_at"]
        return row

    def _require_live(self, part_id):
        if self.parts[part_id]["archived_at"] is not None:
            raise db.PartArchivedError

    # ── db ──────────────────────────────────────────────────────────────

    async def list_part_handoffs(self, part_id):
        return []

    async def list_part_files(self, part_id):
        return [self._file_row(f) for f in self._checked(str(part_id))]

    async def get_part_file(self, file_id):
        f = self.files.get(str(file_id))
        return self._file_row(f) if f else None

    async def add_part_file(self, part_id, file_id, kind, storage_key, filename, size_bytes, uploaded_by, max_files):
        part_id = str(part_id)
        if part_id not in self.parts:
            return None
        self._require_live(part_id)
        mine = [f for f in self.files.values() if f["part_id"] == part_id]
        stale = [f for f in mine if not f["confirmed_at"] and f["created_at"] < NOW - timedelta(hours=24)]
        if len(mine) - len(stale) >= max_files:
            raise db.TooManyFilesError
        for f in stale:
            del self.files[f["id"]]
        self.files[str(file_id)] = {
            "id": str(file_id), "part_id": part_id, "kind": kind, "storage_key": storage_key,
            "filename": filename, "size_bytes": size_bytes, "uploaded_by": uploaded_by,
            "created_at": NOW, "confirmed_at": None, "main_at": None,
        }
        return [f["storage_key"] for f in stale]

    async def confirm_part_file(self, file_id, actor_id=None):
        f = self.files.get(str(file_id))
        if f is None:
            return None
        if not f["confirmed_at"]:
            self._require_live(f["part_id"])
            f["confirmed_at"] = f["main_at"] = self._tick()
        return f["part_id"], None

    async def make_main_part_file(self, file_id, actor_id=None):
        f = self.files.get(str(file_id))
        if f is None or not f["confirmed_at"]:
            return None
        self._require_live(f["part_id"])
        f["main_at"] = self._tick()
        return f["part_id"], None

    async def discard_unconfirmed_file(self, file_id):
        f = self.files.get(str(file_id))
        if f is None or f["confirmed_at"]:
            return None
        return self.files.pop(f["id"])["storage_key"]

    async def delete_part_file(self, file_id, actor_id=None):
        f = self.files.get(str(file_id))
        if f is None:
            return None
        self._require_live(f["part_id"])
        return self.files.pop(f["id"])["storage_key"], None

    # ── core.storage ────────────────────────────────────────────────────

    def enabled(self):
        return self.configured

    def _reach(self):
        if self.broken:
            raise storage.StorageError("down")

    async def presign_upload(self, key, content_type, size):
        self._reach()
        return f"https://bucket.test/{key}?put"

    async def head(self, key):
        self._reach()
        return len(self.objects[key]) if key in self.objects else None

    async def read_start(self, key, n):
        self._reach()
        return self.objects[key][:n] if key in self.objects else None

    async def presign_download(self, key, filename, inline):
        self._reach()
        return f"https://bucket.test/{key}?inline={int(inline)}"

    async def delete(self, key):
        self._reach()
        self.objects.pop(key, None)


_DB_CALLS = (
    "get_part", "list_parts", "list_part_tasks", "list_task_parts", "link_task_parts", "create_part",
    "update_part", "progress_part", "set_part_archived", "find_part_subsystem", "find_task_area", "get_task", "create_task", "get_user", "get_comp_event",
    "list_part_files", "get_part_file", "add_part_file", "confirm_part_file", "make_main_part_file",
    "discard_unconfirmed_file", "delete_part_file", "list_part_handoffs",
)
_STORAGE_CALLS = ("enabled", "presign_upload", "head", "read_start", "presign_download", "delete")


@pytest.fixture
def store(monkeypatch):
    fake = FileStore()
    for name in _DB_CALLS:
        monkeypatch.setattr(db, name, getattr(fake, name))
    for name in _STORAGE_CALLS:
        monkeypatch.setattr(storage, name, getattr(fake, name))
    return fake


@pytest.fixture
def app(monkeypatch):
    monkeypatch.setattr(account_state, "assert_active", AsyncMock())
    fastapi_app = FastAPI()
    # The real router, so the order the two /parts routers are mounted in counts.
    fastapi_app.include_router(endpoints.router)
    return fastapi_app


def _upload(client, part_id, filename="plate.pdf", size=len(PDF)):
    return client.post(f"/parts/{part_id}/files", json={"filename": filename, "size_bytes": size})


def _mains(detail) -> dict:
    return {f["kind"]: f["id"] for f in detail["files"] if f["main"]}


# ── Config, disabled storage and permissions ────────────────────────────

def test_config(app, store):
    client = _as(app, ALUMNI)
    assert client.get("/parts/config").json() == {"uploads_enabled": True, "max_file_bytes": 52428800}
    store.configured = False
    assert client.get("/parts/config").json()["uploads_enabled"] is False


def test_without_storage_only_the_file_routes_stop(app, store):
    store.configured = False
    part = store.add_part()
    file = store.add_file(part)
    client = _as(app, CAPTAIN)
    assert _upload(client, part).status_code == 503
    assert client.post(f"/parts/files/{file}/confirm").status_code == 503
    assert client.get(f"/parts/files/{file}/download", follow_redirects=False).status_code == 503
    assert client.delete(f"/parts/files/{file}").status_code == 503
    assert file in store.files
    assert client.get(f"/parts/{part}").status_code == 200
    assert client.get("/parts").status_code == 200
    # Only the database is involved.
    assert client.post(f"/parts/files/{file}/main").status_code == 200


@pytest.mark.parametrize("role", list(ROLE_DEFINITIONS))
def test_every_route_enforces_the_permissions(app, store, role):
    view, edit, _, _ = _expected_flags(role)
    part = store.add_part()
    checked = store.add_file(part)
    waiting = store.add_file(part, confirmed=False)
    client = _as(app, _user(role))

    def expect(resp, allowed, code=200):
        assert resp.status_code == (code if allowed else 403), (resp.request.method, resp.request.url, resp.text)

    expect(client.get("/parts/config"), view)
    expect(client.get(f"/parts/files/{checked}/download", follow_redirects=False), view, 302)
    expect(_upload(client, part), edit)
    expect(client.post(f"/parts/files/{waiting}/confirm"), edit)
    expect(client.post(f"/parts/files/{checked}/main"), edit)
    expect(client.delete(f"/parts/files/{waiting}"), edit, 204)


def test_banned_accounts_are_refused(app, store):
    account_state.assert_active.side_effect = HTTPException(status_code=403, detail="Account banned")
    assert _as(app, CAPTAIN).get("/parts/config").status_code == 403


@pytest.mark.parametrize("method, path", [
    ("post", "/parts/nope/files"), ("post", "/parts/files/nope/confirm"), ("post", "/parts/files/nope/main"),
    ("get", "/parts/files/nope/download"), ("delete", "/parts/files/nope"),
])
def test_a_malformed_id_is_422(app, store, method, path):
    assert getattr(_as(app, CAPTAIN), method)(path).status_code == 422


def test_unknown_ids_are_404(app, store):
    client = _as(app, CAPTAIN)
    missing = uuid.uuid4()
    assert _upload(client, missing).status_code == 404
    assert client.post(f"/parts/files/{missing}/confirm").status_code == 404
    assert client.post(f"/parts/files/{missing}/main").status_code == 404
    # Not followed: the app would answer 404 for the bucket's URL too.
    assert client.get(f"/parts/files/{missing}/download", follow_redirects=False).status_code == 404
    assert client.delete(f"/parts/files/{missing}").status_code == 404


def test_archived_parts_take_no_writes(app, store):
    part = store.add_part(archived_at=NOW)
    checked = store.add_file(part)
    waiting = store.add_file(part, confirmed=False)
    client = _as(app, CAPTAIN)
    for resp in (
        _upload(client, part),
        client.post(f"/parts/files/{waiting}/confirm"),
        client.post(f"/parts/files/{checked}/main"),
        client.delete(f"/parts/files/{checked}"),
    ):
        assert resp.status_code == 409 and "archived" in resp.json()["detail"], resp.text
    assert len(store.files) == 2 and len(store.objects) == 2
    # Reading stays allowed.
    assert client.get(f"/parts/files/{checked}/download", follow_redirects=False).status_code == 302
    assert [f["id"] for f in client.get(f"/parts/{part}").json()["files"]] == [checked]


# ── Uploading ───────────────────────────────────────────────────────────

@pytest.mark.parametrize("filename, kind, content_type", [
    ("a.pdf", "pdf", "application/pdf"), ("a.DXF", "dxf", "application/dxf"),
    ("a.step", "step", "application/step"), ("a.Stp", "step", "application/step"),
])
def test_upload_request(app, store, filename, kind, content_type):
    part = store.add_part()
    body = _upload(_as(app, CAD), part, filename).json()
    file = store.files[body["file_id"]]
    assert file["storage_key"] == f"parts/{part}/{body['file_id']}"
    assert (file["kind"], file["confirmed_at"]) == (kind, None)
    assert body["headers"] == {"Content-Type": content_type, "If-None-Match": "*"}
    assert body["upload_url"].endswith("?put") and body["expires_in"] == 600


@pytest.mark.parametrize("filename, size, code", [
    ("a.exe", 10, 400), ("pdf", 10, 400), ("a.pdf.txt", 10, 400), ("", 10, 400), ("a.pdf/", 10, 400),
    ("a.pdf", 0, 400), ("a.pdf", -1, 400), ("a.pdf", 52428801, 400), ("a.pdf", 52428800, 200),
])
def test_upload_type_and_size(app, store, filename, size, code):
    part = store.add_part()
    assert _upload(_as(app, CAD), part, filename, size).status_code == code
    assert len(store.files) == (code == 200)


@pytest.mark.parametrize("sent, stored", [
    ("C:\\cad\\plate.pdf", "plate.pdf"), ("../../etc/plate.pdf", "plate.pdf"),
    ("pla\r\nte\u202e.pdf", "plate.pdf"), ("x" * 300 + ".step", "x" * 195 + ".step"),
])
def test_filenames_are_cleaned(app, store, sent, stored):
    part = store.add_part()
    file_id = _upload(_as(app, CAD), part, sent).json()["file_id"]
    assert store.files[file_id]["filename"] == stored


def test_a_part_holds_a_hundred_files(app, store):
    part = store.add_part()
    for _ in range(99):
        store.add_file(part)
    client = _as(app, CAD)
    assert _upload(client, part).status_code == 200
    resp = _upload(client, part)
    assert resp.status_code == 409 and "100" in resp.json()["detail"]


def test_abandoned_uploads_are_cleared(app, store):
    part = store.add_part()
    old = store.add_file(part, confirmed=False, created_at=NOW - timedelta(hours=25))
    recent = store.add_file(part, confirmed=False)
    checked = store.add_file(part, created_at=NOW - timedelta(days=9))
    assert _upload(_as(app, CAD), part).status_code == 200
    assert old not in store.files and {recent, checked} <= set(store.files)
    assert len(store.objects) == 2


def test_unreachable_storage_is_503(app, store):
    part = store.add_part()
    checked = store.add_file(part)
    waiting = store.add_file(part, confirmed=False)
    store.broken = True
    client = _as(app, CAD)
    assert client.post(f"/parts/files/{waiting}/confirm").status_code == 503
    assert waiting in store.files
    assert client.get(f"/parts/files/{checked}/download", follow_redirects=False).status_code == 503
    assert _upload(client, part).status_code == 503
    # A URL that couldn't be signed leaves nothing holding one of the places.
    assert set(store.files) == {checked, waiting}
    # The row goes first; a failed object delete only strands the object.
    assert client.delete(f"/parts/files/{checked}").status_code == 204
    assert checked not in store.files


# ── Confirming ──────────────────────────────────────────────────────────

@pytest.mark.parametrize("kind, data", [
    ("pdf", PDF), ("pdf", b"junk" * 100 + PDF), ("step", STEP), ("step", b"ISO-10303-21;\n"),
    ("dxf", DXF), ("dxf", b"0\nSECTION\n"), ("dxf", b"\xef\xbb\xbf  0\r\nSECTION\r\n"),
    ("dxf", b"AutoCAD Binary DXF\r\n\x1a\x00rest"),
])
def test_confirm_accepts_real_headers_and_returns_the_part(app, store, kind, data):
    store.add_user("cad_member-1", "Cad One", role="cad_member")
    part = store.add_part()
    file = store.add_file(part, confirmed=False, kind=kind, data=data, uploaded_by="cad_member-1")
    client = _as(app, CAD)
    first = client.post(f"/parts/files/{file}/confirm")
    assert first.status_code == 200, first.text
    assert first.json() == client.get(f"/parts/{part}").json()
    (listed,) = first.json()["files"]
    assert set(listed) == {"id", "kind", "filename", "size_bytes", "main", "uploaded_by_name", "created_at"}
    assert (listed["id"], listed["main"], listed["uploaded_by_name"]) == (file, True, "Cad One")
    assert client.post(f"/parts/files/{file}/confirm").json() == first.json()


@pytest.mark.parametrize("action", ["confirm", "main"])
def test_the_returned_part_shows_the_viewer_their_own_picture(app, store, action):
    part = store.add_part(maker_id=CAD["sub"], maker_picture=None)
    file = store.add_file(part, confirmed=action == "main")
    body = _as(app, {**CAD, "picture": "mine"}).post(f"/parts/files/{file}/{action}").json()
    assert body["maker_picture"] == "mine"


@pytest.mark.parametrize("kind, data", [
    ("pdf", b"hello"), ("pdf", b"x" * 1024 + PDF), ("step", PDF), ("step", b"HEADER;"),
    ("dxf", PDF), ("dxf", b"0\nEOF\n"), ("dxf", b"999\nonly a comment\n"), ("dxf", b"SECTION\n"),
])
def test_confirm_deletes_the_wrong_content(app, store, kind, data):
    part = store.add_part()
    file = store.add_file(part, confirmed=False, kind=kind, data=data)
    resp = _as(app, CAD).post(f"/parts/files/{file}/confirm")
    assert resp.status_code == 400 and kind.upper() in resp.json()["detail"]
    assert not store.files and not store.objects


@pytest.mark.parametrize("data, declared", [(b"", 5), (PDF, len(PDF) + 1), (PDF, len(PDF) - 1)])
def test_confirm_checks_the_real_size(app, store, data, declared):
    file = store.add_file(store.add_part(), confirmed=False, data=data, size_bytes=declared)
    assert _as(app, CAD).post(f"/parts/files/{file}/confirm").status_code == 400
    assert not store.files and not store.objects


def test_confirm_refuses_an_object_over_the_limit(app, store, monkeypatch):
    monkeypatch.setattr(routes, "MAX_FILE_BYTES", 4)
    file = store.add_file(store.add_part(), confirmed=False)
    resp = _as(app, CAD).post(f"/parts/files/{file}/confirm")
    assert resp.status_code == 400 and "limit" in resp.json()["detail"]
    assert not store.files and not store.objects


def test_confirm_before_the_upload_finishes_keeps_the_file(app, store):
    file = store.add_file(store.add_part(), confirmed=False, data=None)
    resp = _as(app, CAD).post(f"/parts/files/{file}/confirm")
    assert resp.status_code == 409 and "hasn't finished" in resp.json()["detail"]
    assert file in store.files


def test_an_archive_that_lands_during_a_confirm_is_409(app, store, monkeypatch):
    part = store.add_part()
    file = store.add_file(part, confirmed=False)
    read_start = store.read_start

    async def archived_meanwhile(key, n):
        store.parts[part]["archived_at"] = NOW
        return await read_start(key, n)

    monkeypatch.setattr(storage, "read_start", archived_meanwhile)
    resp = _as(app, CAD).post(f"/parts/files/{file}/confirm")
    assert resp.status_code == 409 and "archived" in resp.json()["detail"]
    assert store.files[file]["confirmed_at"] is None and len(store.objects) == 1


def test_an_object_that_vanishes_during_a_confirm_keeps_the_file(app, store, monkeypatch):
    file = store.add_file(store.add_part(), confirmed=False)
    monkeypatch.setattr(storage, "read_start", AsyncMock(return_value=None))
    resp = _as(app, CAD).post(f"/parts/files/{file}/confirm")
    assert resp.status_code == 409 and "hasn't finished" in resp.json()["detail"]
    assert file in store.files


def test_unconfirmed_files_never_show(app, store):
    part = store.add_part()
    waiting = store.add_file(part, confirmed=False)
    client = _as(app, CAD)
    detail = client.get(f"/parts/{part}").json()
    assert detail["files"] == [] and detail["drawing"] is None
    assert client.get(f"/parts/files/{waiting}/download", follow_redirects=False).status_code == 404
    assert client.post(f"/parts/files/{waiting}/main").status_code == 404


async def test_a_failed_check_keeps_an_object_confirmed_meanwhile(store):
    file_id = store.add_file(store.add_part(), confirmed=False)
    stale = await store.get_part_file(file_id)
    await store.confirm_part_file(file_id)
    await routes._reject_upload(stale, "no")
    assert file_id in store.files and len(store.objects) == 1


# ── Which file is the main one ──────────────────────────────────────────

def test_the_main_file_follows_uploads_picks_and_removals_per_kind(app, store):
    part = store.add_part()
    client = _as(app, CAD)

    def upload(filename, data):
        file_id = _upload(client, part, filename, len(data)).json()["file_id"]
        store.objects[store.files[file_id]["storage_key"]] = data
        return file_id, client.post(f"/parts/files/{file_id}/confirm").json()

    first, body = upload("one.pdf", PDF)
    assert body["drawing"] == {"id": first, "filename": "one.pdf", "created_at": NOW.isoformat()}
    step, _ = upload("one.step", STEP)
    second, body = upload("two.pdf", PDF)
    assert body["drawing"]["id"] == second and _mains(body) == {"pdf": second, "step": step}
    assert [f["id"] for f in body["files"]] == [second, step, first]

    body = client.post(f"/parts/files/{first}/main").json()
    assert body["drawing"]["id"] == first and _mains(body) == {"pdf": first, "step": step}
    assert [f["id"] for f in body["files"]] == [first, second, step]

    assert client.delete(f"/parts/files/{first}").status_code == 204
    body = client.get(f"/parts/{part}").json()
    assert body["drawing"]["id"] == second and _mains(body) == {"pdf": second, "step": step}
    assert client.delete(f"/parts/files/{second}").status_code == 204
    body = client.get(f"/parts/{part}").json()
    assert body["drawing"] is None and _mains(body) == {"step": step}


@pytest.mark.parametrize("route", ["confirm", "main"])
def test_a_new_main_drawing_warns_the_shop_when_the_write_says_to(app, store, monkeypatch, route):
    part = store.add_part(name="Plate")
    file_id = store.add_file(part, confirmed=route == "main")
    sent = []
    monkeypatch.setattr(push_notify, "notify_part_drawing", lambda p, who: sent.append((p["name"], who)))

    async def changed(_file_id, actor_id):
        assert actor_id == CAD["sub"]
        return part, ({"id": part, "name": "Plate"}, ["maker"])

    monkeypatch.setattr(db, f"{'confirm' if route == 'confirm' else 'make_main'}_part_file", changed)
    assert _as(app, CAD).post(f"/parts/files/{file_id}/{route}").status_code == 200
    assert sent == [("Plate", ["maker"])]


def test_two_uploads_confirmed_together_leave_one_main(app, store, monkeypatch):
    part = store.add_part()
    first, second = (store.add_file(part, confirmed=False) for _ in range(2))
    confirm = store.confirm_part_file

    async def overtaken(file_id, actor_id):
        # The other request finishes between this one's check and its write.
        if str(file_id) == first:
            await confirm(second)
        return await confirm(file_id)

    monkeypatch.setattr(db, "confirm_part_file", overtaken)
    body = _as(app, CAD).post(f"/parts/files/{first}/confirm").json()
    assert [(f["id"], f["main"]) for f in body["files"]] == [(first, True), (second, False)]
    assert body["drawing"]["id"] == first


@pytest.mark.parametrize("change", ["upload", "delete"])
def test_the_drawing_agrees_with_the_files_when_they_change_mid_read(app, store, monkeypatch, change):
    part = store.add_part()
    old = store.add_file(part)
    list_files = store.list_part_files
    expected = []

    async def changed_meanwhile(part_id):
        # The part row, with its drawing, has already been read.
        if change == "upload":
            expected.append(store.add_file(part, filename="new.pdf"))
        else:
            del store.files[old]
        return await list_files(part_id)

    monkeypatch.setattr(db, "list_part_files", changed_meanwhile)
    body = _as(app, CAD).get(f"/parts/{part}").json()
    assert (body["drawing"] and body["drawing"]["id"]) == _mains(body).get("pdf")
    assert _mains(body).get("pdf") == (expected[0] if expected else None)


def test_every_part_response_carries_the_drawing(app, store):
    part = store.add_part()
    file = store.add_file(part)
    store.add_file(part, kind="step", filename="a.step")
    bare = store.add_part()
    client = _as(app, CAPTAIN)
    expected = {"id": file, "filename": "plate.pdf", "created_at": NOW.isoformat()}

    listed = {p["id"]: p for p in client.get("/parts").json()}
    assert listed[part]["drawing"] == expected and listed[bare]["drawing"] is None
    assert "files" not in listed[part]
    assert client.get(f"/parts/{part}").json()["drawing"] == expected
    booted = {p["id"]: p for p in client.get("/bootstrap").json()["parts"]}
    assert booted[part]["drawing"] == expected
    assert client.patch(f"/parts/{part}", json={"notes": "n"}).json()["drawing"] == expected
    progressed = client.post(f"/parts/{part}/progress", json={"expected_stage": "design", "stage": "ready"})
    assert progressed.json()["drawing"] == expected
    assert client.post(f"/parts/{part}/archive").json()["drawing"] == expected
    assert client.post(f"/parts/{part}/restore").json()["drawing"] == expected
    task = client.post("/tasks", json={"title": "T", "bucket": "general", "part_ids": [part]})
    assert task.status_code == 200, task.text
    (linked,) = client.get(f"/tasks/{task.json()['id']}/parts").json()
    assert linked["drawing"] == expected
    assert client.post("/parts", json={"name": "New"}).json()["drawing"] is None


def test_detail_hides_storage_and_banned_uploaders(app, store):
    store.add_user("captain-1", "Cap", banned_at=NOW)
    part = store.add_part()
    store.add_file(part)
    detail = _as(app, CAD).get(f"/parts/{part}").json()
    assert detail["files"][0]["uploaded_by_name"] is None
    assert "storage_key" not in str(detail) and f"parts/{part}/" not in str(detail)


# ── Downloading and deleting ────────────────────────────────────────────

@pytest.mark.parametrize("kind, inline", [("pdf", 1), ("dxf", 0), ("step", 0)])
def test_download_redirects(app, store, kind, inline):
    file = store.add_file(store.add_part(), kind=kind)
    resp = _as(app, SHOP).get(f"/parts/files/{file}/download", follow_redirects=False)
    assert resp.status_code == 302
    assert resp.headers["location"].endswith(f"?inline={inline}")
    assert resp.headers["cache-control"] == "no-store"


@pytest.mark.parametrize("confirmed", [True, False])
def test_delete_a_file(app, store, confirmed):
    file = store.add_file(store.add_part(), confirmed=confirmed)
    assert _as(app, CAD).delete(f"/parts/files/{file}").status_code == 204
    assert not store.files and not store.objects


# ── db/part_files.py against a fake connection ──────────────────────────

class FakeConnection:
    """Records each statement and answers the lookups the writes make."""

    def __init__(self, archived_at=None, confirmed_at=None, file_count=0, stale=()):
        self.archived_at, self.confirmed_at, self.file_count = archived_at, confirmed_at, file_count
        self.stale = stale
        self.statements: list[str] = []

    def _note(self, query):
        self.statements.append(" ".join(query.split()))
        return self.statements[-1]

    def writes(self):
        return [s for s in self.statements if s.startswith(("INSERT", "UPDATE", "DELETE"))]

    async def fetchval(self, query, *args):
        query = self._note(query)
        if query.startswith("SELECT banned_at"):
            return False
        return self.file_count if query.startswith("SELECT count(*)") else "some-id"

    async def fetchrow(self, query, *args):
        self._note(query)
        return {
            "id": "some-id", "name": "Plate", "stage": "design", "part_id": "p", "kind": "pdf", "uploaded_by": "u", "designer_id": "someone",
            "archived_at": self.archived_at, "confirmed_at": self.confirmed_at,
        }

    async def fetch(self, query, *args):
        query = self._note(query)
        return [{"storage_key": key} for key in self.stale] if query.startswith("DELETE") else []

    async def execute(self, query, *args):
        self._note(query)

    @asynccontextmanager
    async def transaction(self):
        yield


def _use_connection(monkeypatch, conn):
    @asynccontextmanager
    async def connect(_name):
        yield conn

    monkeypatch.setattr(parts_db, "db_connection", connect)
    return conn


_WRITES = {
    "add": lambda: db.add_part_file("p", "f", "pdf", "k", "a.pdf", 1, "u", 100),
    "confirm": lambda: db.confirm_part_file("f", "u"),
    "main": lambda: db.make_main_part_file("f", "u"),
    "delete": lambda: db.delete_part_file("f", "u"),
}


def _for(name, monkeypatch, **state):
    # Only a checked file can be made the main one.
    if name == "main":
        state.setdefault("confirmed_at", NOW)
    return _use_connection(monkeypatch, FakeConnection(**state))


@pytest.mark.parametrize("name", list(_WRITES))
async def test_writes_lock_the_part_then_the_file(monkeypatch, name):
    conn = _for(name, monkeypatch)
    await _WRITES[name]()
    locks = [s for s in conn.statements if s.endswith("FOR UPDATE")]
    assert "FROM parts" in locks[0]
    assert all("FROM part_files" in s for s in locks[1:]) and len(locks) == (1 if name == "add" else 2)


@pytest.mark.parametrize("name", list(_WRITES))
async def test_archived_parts_are_never_written(monkeypatch, name):
    conn = _for(name, monkeypatch, archived_at=NOW)
    with pytest.raises(db.PartArchivedError):
        await _WRITES[name]()
    assert conn.writes() == []


@pytest.mark.parametrize("name, change", [
    ("confirm", "UPDATE part_files SET confirmed_at = clock_timestamp(), main_at = clock_timestamp()"),
    ("main", "UPDATE part_files SET main_at = clock_timestamp()"),
    ("delete", None),
])
async def test_changes_people_see_bump_the_part_and_leave_its_stage(monkeypatch, name, change):
    conn = _for(name, monkeypatch)
    await _WRITES[name]()
    writes = conn.writes() if change else [s for s in conn.statements if not s.startswith("SELECT")]
    assert writes[-1] == "UPDATE parts SET updated_at = clock_timestamp() WHERE id = $1"
    if change:
        assert writes[0].startswith(change)
    assert not any("stage" in s for s in conn.writes())


async def test_confirming_again_writes_nothing(monkeypatch):
    conn = _use_connection(monkeypatch, FakeConnection(confirmed_at=NOW, archived_at=NOW))
    assert await db.confirm_part_file("f", "u") == ("p", None)
    assert conn.writes() == []


async def test_an_unfinished_upload_cannot_be_the_main_one(monkeypatch):
    conn = _use_connection(monkeypatch, FakeConnection())
    assert await db.make_main_part_file("f", "u") is None
    assert conn.writes() == []


async def test_add_clears_only_old_unfinished_uploads_and_counts_to_the_limit(monkeypatch):
    conn = _use_connection(monkeypatch, FakeConnection(file_count=99, stale=["old-key"]))
    # Handed back so that their objects get deleted too.
    assert await _WRITES["add"]() == ["old-key"]
    stale = next(s for s in conn.statements if s.startswith("DELETE"))
    assert "part_id = $1 AND confirmed_at IS NULL AND created_at < now() - interval '24 hours'" in stale
    assert conn.writes()[-1].startswith("INSERT INTO part_files")

    full = _use_connection(monkeypatch, FakeConnection(file_count=100))
    with pytest.raises(db.TooManyFilesError):
        await _WRITES["add"]()
    assert not [s for s in full.writes() if s.startswith("INSERT")]


async def test_discarding_a_failed_upload_spares_a_confirmed_file(monkeypatch):
    conn = _use_connection(monkeypatch, FakeConnection())
    await db.discard_unconfirmed_file("f")
    (statement,) = conn.statements
    assert statement == "DELETE FROM part_files WHERE id = $1 AND confirmed_at IS NULL RETURNING storage_key"


async def test_reads_hide_unfinished_uploads_and_banned_people(monkeypatch):
    conn = _use_connection(monkeypatch, FakeConnection())
    await db.list_part_files("p")
    (files,) = conn.statements
    assert "f.confirmed_at IS NOT NULL ORDER BY f.main_at DESC, f.id DESC" in files
    assert "CASE WHEN u.banned_at IS NULL THEN u.display_name END" in files
    part = " ".join(parts_db._SELECT_PART.split())
    # A part with no drawing must still be listed.
    assert "LEFT JOIN LATERAL (" in part
    assert ("f.part_id = p.id AND f.kind = 'pdf' AND f.confirmed_at IS NOT NULL "
            "ORDER BY f.main_at DESC, f.id DESC LIMIT 1") in part


async def test_the_schema_is_migration_22():
    ddl = " ".join(schema._PART_FILES_DDL.split())
    assert "part_id UUID NOT NULL REFERENCES parts(id) ON DELETE CASCADE" in ddl
    assert "kind TEXT NOT NULL CHECK (kind IN ('pdf','dxf','step'))" in ddl
    assert "storage_key TEXT NOT NULL UNIQUE" in ddl
    assert "confirmed_at TIMESTAMPTZ, main_at TIMESTAMPTZ" in ddl
    assert "CREATE INDEX IF NOT EXISTS part_files_part_id_idx ON part_files (part_id)" in ddl
    assert (22, schema._migration_0022_part_files) in schema._MIGRATIONS
    conn = FakeConnection()
    await schema._migration_0022_part_files(conn)
    assert conn.statements == [ddl]
    assert "execute(_PART_FILES_DDL)" in inspect.getsource(schema.init_db)


# ── core/storage.py (presigning needs no network) ───────────────────────

@pytest.fixture
def bucket(monkeypatch):
    for name, value in (
        ("STORAGE_ENDPOINT_URL", "https://account.example.test"), ("STORAGE_BUCKET", "drawings"),
        ("STORAGE_ACCESS_KEY_ID", "key-id"), ("STORAGE_SECRET_ACCESS_KEY", "key-secret"),
    ):
        monkeypatch.setenv(name, value)
    monkeypatch.delenv("STORAGE_REGION", raising=False)
    monkeypatch.setattr(storage, "_client", None)


@pytest.mark.parametrize("name", storage._REQUIRED_SETTINGS)
def test_a_missing_or_blank_setting_disables_storage(bucket, monkeypatch, name):
    assert storage.enabled()
    monkeypatch.setenv(name, "  ")
    assert not storage.enabled()
    monkeypatch.delenv(name)
    assert not storage.enabled()


async def test_upload_url_signs_type_size_and_no_overwrite(bucket):
    url = urlsplit(await storage.presign_upload("parts/a/b/c", "application/pdf", 12))
    query = parse_qs(url.query)
    assert url.path == "/drawings/parts/a/b/c"
    assert query["X-Amz-SignedHeaders"] == ["content-length;content-type;host;if-none-match"]
    assert query["X-Amz-Expires"] == ["600"] and "/auto/s3/" in query["X-Amz-Credential"][0]
    assert "checksum" not in url.query.lower()


async def test_download_url(bucket):
    url = await storage.presign_download("parts/a/b/c", 'Pl"at\u00e9.pdf', True)
    query = parse_qs(urlsplit(url).query)
    assert query["X-Amz-Expires"] == ["300"]
    assert query["response-content-type"] == ["application/pdf"]
    assert query["response-content-disposition"] == [
        "inline; filename=\"Plat.pdf\"; filename*=UTF-8''Pl%22at%C3%A9.pdf",
    ]
    other = parse_qs(urlsplit(await storage.presign_download("k", "a.dxf", False)).query)
    assert "response-content-type" not in other
    assert other["response-content-disposition"][0].startswith("attachment;")


async def test_failures_are_storage_errors_and_log_no_url(bucket, monkeypatch, caplog):
    class Broken:
        def head_object(self, **kwargs):
            raise RuntimeError("Could not connect to https://account.example.test/drawings/secret")

    monkeypatch.setattr(storage, "_client", Broken())
    with caplog.at_level(logging.ERROR), pytest.raises(storage.StorageError):
        await storage.head("k")
    assert "RuntimeError" in caplog.text and "account.example.test" not in caplog.text


def _client_error(code):
    return ClientError({"Error": {"Code": code}}, "Operation")


class MissingObject:
    """HEAD says only 404; GET names what is missing, or `head` fails outright."""

    def __init__(self, get_code="NoSuchKey", head_code="404"):
        self.get_code, self.head_code = get_code, head_code
        self.ranges: list[str] = []
        self.threads: list[str] = []

    def head_object(self, **kwargs):
        self.threads.append(threading.current_thread().name)
        raise _client_error(self.head_code)

    def get_object(self, **kwargs):
        self.ranges.append(kwargs["Range"])
        raise _client_error(self.get_code)


async def test_a_missing_object_is_none_and_runs_on_the_storage_threads(bucket, monkeypatch):
    client = MissingObject()
    monkeypatch.setattr(storage, "_client", client)
    assert await storage.head("k") is None
    assert await storage.read_start("k", 5) is None
    assert client.ranges == ["bytes=0-0", "bytes=0-4"]
    assert client.threads[0].startswith("storage")


@pytest.mark.parametrize("client", [
    MissingObject(get_code="NoSuchBucket"), MissingObject(head_code="403"),
], ids=["missing bucket", "forbidden"])
async def test_other_head_failures_are_storage_errors(bucket, monkeypatch, client):
    monkeypatch.setattr(storage, "_client", client)
    with pytest.raises(storage.StorageError):
        await storage.head("k")
