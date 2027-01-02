"""Tests for drawings and revisions (endpoints/part_revisions.py).

No database and no bucket: the `db.*` calls are monkeypatched to an in-memory
store that extends the parts tests' PartsStore, and `core.storage` to a dict.
db/part_revisions.py is run against a fake connection, and core/storage.py only
as far as it works offline (presigning).
"""

import logging
import threading
import uuid
from contextlib import asynccontextmanager
from datetime import datetime, timedelta, timezone
from urllib.parse import parse_qs, urlsplit
from unittest.mock import AsyncMock

import asyncpg
import pytest
from fastapi import FastAPI, HTTPException
from botocore.exceptions import ClientError
from fastapi.testclient import TestClient

import db
import endpoints
from core import account_state, storage
from core.permissions import ROLE_DEFINITIONS
from core.security import get_current_user
from db import part_revisions as revisions_db
from db import parts as parts_db
from db import schema
from endpoints import part_revisions as routes
from test_parts_endpoints import (
    ALUMNI, CAD, CAPTAIN, LEAD, SHOP, PartsStore, _as, _expected_flags, _user,
)

PDF = b"%PDF-1.7\n%stuff\n"
STEP = b"\xef\xbb\xbf\r\n ISO-10303-21;\r\nHEADER;"
DXF = b"999\r\nmade by hand\r\n  0\r\nSECTION\r\n  2\r\nHEADER\r\n"
NOW = datetime.now(timezone.utc)


class RevisionStore(PartsStore):
    """PartsStore plus `part_revisions`, `part_files` and the bucket."""

    def __init__(self):
        super().__init__()
        self.revisions: dict[str, dict] = {}
        self.files: dict[str, dict] = {}
        self.objects: dict[str, bytes] = {}
        self.configured = True
        self.broken = False

    # ── Helpers ─────────────────────────────────────────────────────────

    def add_revision(self, part_id, label="A", status="draft", **overrides) -> str:
        revision = {
            "id": str(uuid.uuid4()), "part_id": part_id, "label": label, "status": status, "review_note": None,
            "created_by": "captain-1", "reviewed_by": None, "reviewed_at": None,
            "created_at": NOW + timedelta(seconds=len(self.revisions)),
        }
        revision.update(overrides)
        self.revisions[revision["id"]] = revision
        return revision["id"]

    def add_file(self, revision_id, confirmed=True, kind="pdf", filename="plate.pdf", data=PDF, **overrides) -> str:
        file_id = str(uuid.uuid4())
        file = {
            "id": file_id, "revision_id": revision_id, "kind": kind, "filename": filename,
            "storage_key": f"parts/x/{revision_id}/{file_id}", "size_bytes": len(data or b""),
            "uploaded_by": "captain-1", "created_at": NOW, "confirmed_at": NOW if confirmed else None,
        }
        file.update(overrides)
        self.files[file_id] = file
        if data is not None:
            self.objects[file["storage_key"]] = data
        return file_id

    def _name(self, user_id):
        user = self.users.get(user_id, {})
        return None if user.get("banned_at") else user.get("display_name")

    def _banned(self, user_id):
        return self.users.get(user_id, {}).get("banned_at") is not None

    def _file_row(self, f):
        revision = self.revisions[f["revision_id"]]
        return {
            **f, "uploaded_by_name": self._name(f["uploaded_by"]), "revision_status": revision["status"],
            "part_archived_at": self.parts[revision["part_id"]]["archived_at"],
        }

    def _revision_row(self, r):
        files = sorted(
            (f for f in self.files.values() if f["revision_id"] == r["id"] and f["confirmed_at"]),
            key=lambda f: (f["kind"], f["filename"]),
        )
        return {
            **r,
            "created_by": None if self._banned(r["created_by"]) else r["created_by"],
            "created_by_name": self._name(r["created_by"]),
            "reviewed_by": None if self._banned(r["reviewed_by"]) else r["reviewed_by"],
            "reviewed_by_name": self._name(r["reviewed_by"]),
            "files": [self._file_row(f) for f in files],
        }

    def _joined_part(self, p):
        row = super()._joined_part(p)
        mine = [r for r in self.revisions.values() if r["part_id"] == p["id"]]
        released = next((r for r in mine if r["status"] == "released"), None)
        row["released_revision_id"] = released and released["id"]
        row["released_revision_label"] = released and released["label"]
        row["pending_revision_count"] = sum(
            r["status"] == "draft" and bool(self._revision_row(r)["files"]) for r in mine
        )
        return row

    def _require_draft(self, revision_id):
        revision = self.revisions[revision_id]
        if self.parts[revision["part_id"]]["archived_at"] is not None:
            raise db.PartArchivedError
        if revision["status"] != "draft":
            raise db.RevisionNotDraftError(revision["status"])
        return revision

    # ── db ──────────────────────────────────────────────────────────────

    async def list_revisions(self, part_id):
        mine = [r for r in self.revisions.values() if r["part_id"] == str(part_id)]
        return [self._revision_row(r) for r in sorted(mine, key=lambda r: r["created_at"], reverse=True)]

    async def get_revision(self, revision_id):
        r = self.revisions.get(str(revision_id))
        return self._revision_row(r) if r else None

    async def get_part_file(self, file_id):
        f = self.files.get(str(file_id))
        return self._file_row(f) if f else None

    async def create_revision(self, part_id, label, created_by):
        part = self.parts.get(str(part_id))
        if part is None:
            return None
        if part["archived_at"] is not None:
            raise db.PartArchivedError
        if any(r["part_id"] == part["id"] and r["label"].lower() == label.lower() for r in self.revisions.values()):
            raise db.DuplicateRevisionLabelError
        return self.add_revision(part["id"], label, created_by=created_by)

    async def add_part_file(self, revision_id, file_id, kind, storage_key, filename, size_bytes, uploaded_by,
                            max_files):
        revision_id = str(revision_id)
        if revision_id not in self.revisions:
            return None
        self._require_draft(revision_id)
        mine = [f for f in self.files.values() if f["revision_id"] == revision_id]
        stale = [f for f in mine if not f["confirmed_at"] and f["created_at"] < NOW - timedelta(hours=24)]
        if len(mine) - len(stale) >= max_files:
            raise db.TooManyFilesError
        for f in stale:
            del self.files[f["id"]]
        self.files[str(file_id)] = {
            "id": str(file_id), "revision_id": revision_id, "kind": kind, "storage_key": storage_key,
            "filename": filename, "size_bytes": size_bytes, "uploaded_by": uploaded_by,
            "created_at": NOW, "confirmed_at": None,
        }
        return [f["storage_key"] for f in stale]

    async def confirm_part_file(self, file_id):
        f = self.files.get(str(file_id))
        if f is None:
            return None
        if not f["confirmed_at"]:
            self._require_draft(f["revision_id"])
            f["confirmed_at"] = NOW
        return self._file_row(f)

    async def discard_unconfirmed_file(self, file_id):
        f = self.files.get(str(file_id))
        if f is None or f["confirmed_at"]:
            return None
        return self.files.pop(f["id"])["storage_key"]

    def _drop_unconfirmed(self, revision_id):
        dropped = [f for f in self.files.values() if f["revision_id"] == revision_id and not f["confirmed_at"]]
        for f in dropped:
            del self.files[f["id"]]
        return [f["storage_key"] for f in dropped]

    async def delete_part_file(self, file_id):
        f = self.files.get(str(file_id))
        if f is None:
            return None
        self._require_draft(f["revision_id"])
        return self.files.pop(f["id"])["storage_key"]

    async def release_revision(self, revision_id, reviewed_by):
        if str(revision_id) not in self.revisions:
            return None
        revision = self._require_draft(str(revision_id))
        if not self._revision_row(revision)["files"]:
            raise db.RevisionEmptyError
        for other in self.revisions.values():
            if other["part_id"] == revision["part_id"] and other["status"] == "released":
                other["status"] = "obsolete"
        revision.update(status="released", reviewed_by=reviewed_by, reviewed_at=NOW)
        part = self.parts[revision["part_id"]]
        part["stage"] = "ready" if part["stage"] == "design" else part["stage"]
        return uuid.UUID(part["id"]), self._drop_unconfirmed(revision["id"])

    async def reject_revision(self, revision_id, reviewed_by, note):
        if str(revision_id) not in self.revisions:
            return None
        revision = self._require_draft(str(revision_id))
        revision.update(status="rejected", reviewed_by=reviewed_by, reviewed_at=NOW, review_note=note)
        return uuid.UUID(revision["part_id"]), self._drop_unconfirmed(revision["id"])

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
    "get_part", "list_parts", "list_part_tasks", "list_part_handoffs", "list_revisions", "get_revision", "get_part_file",
    "create_revision", "add_part_file", "confirm_part_file", "discard_unconfirmed_file", "delete_part_file",
    "release_revision", "reject_revision",
)
_STORAGE_CALLS = ("enabled", "presign_upload", "head", "read_start", "presign_download", "delete")


@pytest.fixture
def store(monkeypatch):
    fake = RevisionStore()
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


def _draft(store, **part) -> tuple[str, str]:
    part_id = store.add_part(**part)
    return part_id, store.add_revision(part_id)


def _upload(client, revision_id, filename="plate.pdf", size=len(PDF)):
    return client.post(f"/parts/revisions/{revision_id}/files", json={"filename": filename, "size_bytes": size})


# ── Config, disabled storage and permissions ────────────────────────────

def test_config(app, store):
    client = _as(app, ALUMNI)
    assert client.get("/parts/config").json() == {"uploads_enabled": True, "max_file_bytes": 52428800}
    store.configured = False
    assert client.get("/parts/config").json()["uploads_enabled"] is False


def test_without_storage_only_the_file_routes_stop(app, store):
    store.configured = False
    part, revision = _draft(store)
    file = store.add_file(revision)
    client = _as(app, CAPTAIN)
    assert _upload(client, revision).status_code == 503
    assert client.post(f"/parts/files/{file}/confirm").status_code == 503
    assert client.get(f"/parts/files/{file}/download", follow_redirects=False).status_code == 503
    assert client.delete(f"/parts/files/{file}").status_code == 503
    assert file in store.files
    assert client.get(f"/parts/{part}").status_code == 200
    assert client.get("/parts").status_code == 200
    assert client.post(f"/parts/{part}/revisions", json={"label": "B"}).status_code == 200
    assert client.post(f"/parts/revisions/{revision}/release").status_code == 200
    other = store.add_revision(part, "C")
    assert client.post(f"/parts/revisions/{other}/reject", json={"note": "no"}).status_code == 200


@pytest.mark.parametrize("role", list(ROLE_DEFINITIONS))
def test_every_route_enforces_the_permissions(app, store, role):
    view, edit, _, release = _expected_flags(role)
    part, revision = _draft(store)
    checked = store.add_file(revision)
    waiting = store.add_file(revision, confirmed=False)
    rejected = store.add_revision(part, "R")
    client = _as(app, _user(role))

    def expect(resp, allowed, code=200):
        assert resp.status_code == (code if allowed else 403), (resp.request.method, resp.request.url, resp.text)

    expect(client.get("/parts/config"), view)
    expect(client.get(f"/parts/files/{checked}/download", follow_redirects=False), view, 302)
    expect(client.post(f"/parts/{part}/revisions", json={"label": "B"}), edit)
    expect(_upload(client, revision), edit)
    expect(client.post(f"/parts/files/{waiting}/confirm"), edit)
    expect(client.delete(f"/parts/files/{waiting}"), edit, 204)
    expect(client.post(f"/parts/revisions/{rejected}/reject", json={"note": "redo"}), release)
    expect(client.post(f"/parts/revisions/{revision}/release"), release)


def test_banned_accounts_are_refused(app, store):
    account_state.assert_active.side_effect = HTTPException(status_code=403, detail="Account banned")
    assert _as(app, CAPTAIN).get("/parts/config").status_code == 403


@pytest.mark.parametrize("method, path", [
    ("post", "/parts/nope/revisions"), ("post", "/parts/revisions/nope/files"), ("post", "/parts/files/nope/confirm"),
    ("get", "/parts/files/nope/download"), ("delete", "/parts/files/nope"),
    ("post", "/parts/revisions/nope/release"), ("post", "/parts/revisions/nope/reject"),
])
def test_a_malformed_id_is_422(app, store, method, path):
    assert getattr(_as(app, CAPTAIN), method)(path).status_code == 422


def test_unknown_ids_are_404(app, store):
    client = _as(app, CAPTAIN)
    missing = uuid.uuid4()
    assert client.post(f"/parts/{missing}/revisions", json={"label": "A"}).status_code == 404
    assert _upload(client, missing).status_code == 404
    assert client.post(f"/parts/files/{missing}/confirm").status_code == 404
    # Not followed: the app would answer 404 for the bucket's URL too.
    assert client.get(f"/parts/files/{missing}/download", follow_redirects=False).status_code == 404
    assert client.delete(f"/parts/files/{missing}").status_code == 404
    assert client.post(f"/parts/revisions/{missing}/release").status_code == 404
    assert client.post(f"/parts/revisions/{missing}/reject", json={"note": "x"}).status_code == 404


# ── Revisions ───────────────────────────────────────────────────────────

def test_create_a_revision(app, store):
    store.add_user("cad_member-1", "Cad One", role="cad_member")
    part = store.add_part()
    body = _as(app, CAD).post(f"/parts/{part}/revisions", json={"label": " A "}).json()
    assert (body["part_id"], body["label"], body["status"], body["files"]) == (part, "A", "draft", [])
    assert (body["created_by"], body["created_by_name"]) == ("cad_member-1", "Cad One")
    assert body["reviewed_by"] is None and body["reviewed_at"] is None and body["review_note"] is None
    assert "fingerprint" not in body


@pytest.mark.parametrize("label, code", [("  ", 400), ("x" * 21, 400), ("x" * 20, 200), ("a\x00", 400)])
def test_label_rules(app, store, label, code):
    part = store.add_part()
    assert _as(app, CAD).post(f"/parts/{part}/revisions", json={"label": label}).status_code == code


def test_labels_are_unique_per_part_ignoring_case(app, store):
    first, second = store.add_part(), store.add_part()
    client = _as(app, CAD)
    assert client.post(f"/parts/{first}/revisions", json={"label": "a"}).status_code == 200
    assert client.post(f"/parts/{first}/revisions", json={"label": "A"}).status_code == 409
    assert client.post(f"/parts/{second}/revisions", json={"label": "A"}).status_code == 200


def test_archived_parts_take_no_writes(app, store):
    part, revision = _draft(store, archived_at=NOW)
    checked = store.add_file(revision)
    waiting = store.add_file(revision, confirmed=False)
    client = _as(app, CAPTAIN)
    for resp in (
        client.post(f"/parts/{part}/revisions", json={"label": "B"}),
        _upload(client, revision),
        client.post(f"/parts/files/{waiting}/confirm"),
        client.delete(f"/parts/files/{checked}"),
        client.post(f"/parts/revisions/{revision}/release"),
        client.post(f"/parts/revisions/{revision}/reject", json={"note": "x"}),
    ):
        assert resp.status_code == 409 and "archived" in resp.json()["detail"], resp.text
    assert len(store.files) == 2 and store.revisions[revision]["status"] == "draft"
    # Reading stays allowed.
    assert client.get(f"/parts/files/{checked}/download", follow_redirects=False).status_code == 302


@pytest.mark.parametrize("status, wording", [
    ("released", "already released"), ("rejected", "sent back"), ("obsolete", "replaced"),
])
def test_only_drafts_change(app, store, status, wording):
    part = store.add_part()
    revision = store.add_revision(part, status=status)
    checked = store.add_file(revision)
    waiting = store.add_file(revision, confirmed=False)
    client = _as(app, CAPTAIN)
    for resp in (
        _upload(client, revision),
        client.post(f"/parts/files/{waiting}/confirm"),
        client.delete(f"/parts/files/{checked}"),
        client.post(f"/parts/revisions/{revision}/release"),
        client.post(f"/parts/revisions/{revision}/reject", json={"note": "x"}),
    ):
        assert resp.status_code == 409 and wording in resp.json()["detail"], resp.text
    assert len(store.files) == 2 and len(store.objects) == 2


# ── Uploading ───────────────────────────────────────────────────────────

@pytest.mark.parametrize("filename, kind, content_type", [
    ("a.pdf", "pdf", "application/pdf"), ("a.DXF", "dxf", "application/dxf"),
    ("a.step", "step", "application/step"), ("a.Stp", "step", "application/step"),
])
def test_upload_request(app, store, filename, kind, content_type):
    part, revision = _draft(store)
    body = _upload(_as(app, CAD), revision, filename).json()
    file = store.files[body["file_id"]]
    assert file["storage_key"] == f"parts/{part}/{revision}/{body['file_id']}"
    assert (file["kind"], file["confirmed_at"]) == (kind, None)
    assert body["headers"] == {"Content-Type": content_type, "If-None-Match": "*"}
    assert body["upload_url"].endswith("?put") and body["expires_in"] == 600


@pytest.mark.parametrize("filename, size, code", [
    ("a.exe", 10, 400), ("pdf", 10, 400), ("a.pdf.txt", 10, 400), ("", 10, 400), ("a.pdf/", 10, 400),
    ("a.pdf", 0, 400), ("a.pdf", -1, 400), ("a.pdf", 52428801, 400), ("a.pdf", 52428800, 200),
])
def test_upload_type_and_size(app, store, filename, size, code):
    _, revision = _draft(store)
    assert _upload(_as(app, CAD), revision, filename, size).status_code == code
    assert len(store.files) == (code == 200)


@pytest.mark.parametrize("sent, stored", [
    ("C:\\cad\\plate.pdf", "plate.pdf"), ("../../etc/plate.pdf", "plate.pdf"),
    ("pla\r\nte\u202e.pdf", "plate.pdf"), ("x" * 300 + ".step", "x" * 195 + ".step"),
])
def test_filenames_are_cleaned(app, store, sent, stored):
    _, revision = _draft(store)
    file_id = _upload(_as(app, CAD), revision, sent).json()["file_id"]
    assert store.files[file_id]["filename"] == stored


def test_a_revision_holds_twenty_files(app, store):
    _, revision = _draft(store)
    for _ in range(19):
        store.add_file(revision)
    client = _as(app, CAD)
    assert _upload(client, revision).status_code == 200
    assert _upload(client, revision).status_code == 409


def test_abandoned_uploads_are_cleared(app, store):
    _, revision = _draft(store)
    old = store.add_file(revision, confirmed=False, created_at=NOW - timedelta(hours=25))
    recent = store.add_file(revision, confirmed=False)
    checked = store.add_file(revision, created_at=NOW - timedelta(days=9))
    assert _upload(_as(app, CAD), revision).status_code == 200
    assert old not in store.files and {recent, checked} <= set(store.files)
    assert len(store.objects) == 2


def test_unreachable_storage_is_503(app, store):
    _, revision = _draft(store)
    checked = store.add_file(revision)
    waiting = store.add_file(revision, confirmed=False)
    store.broken = True
    client = _as(app, CAD)
    assert client.post(f"/parts/files/{waiting}/confirm").status_code == 503
    assert waiting in store.files
    assert client.get(f"/parts/files/{checked}/download", follow_redirects=False).status_code == 503
    assert _upload(client, revision).status_code == 503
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
def test_confirm_accepts_real_headers(app, store, kind, data):
    store.add_user("cad_member-1", "Cad One", role="cad_member")
    _, revision = _draft(store)
    file = store.add_file(revision, confirmed=False, kind=kind, data=data, uploaded_by="cad_member-1")
    client = _as(app, CAD)
    first = client.post(f"/parts/files/{file}/confirm")
    assert first.status_code == 200, first.text
    assert set(first.json()) == {"id", "revision_id", "kind", "filename", "size_bytes", "uploaded_by_name", "created_at"}
    assert first.json()["uploaded_by_name"] == "Cad One"
    assert client.post(f"/parts/files/{file}/confirm").json() == first.json()


@pytest.mark.parametrize("kind, data", [
    ("pdf", b"hello"), ("pdf", b"x" * 1024 + PDF), ("step", PDF), ("step", b"HEADER;"),
    ("dxf", PDF), ("dxf", b"0\nEOF\n"), ("dxf", b"999\nonly a comment\n"), ("dxf", b"SECTION\n"),
])
def test_confirm_deletes_the_wrong_content(app, store, kind, data):
    _, revision = _draft(store)
    file = store.add_file(revision, confirmed=False, kind=kind, data=data)
    resp = _as(app, CAD).post(f"/parts/files/{file}/confirm")
    assert resp.status_code == 400 and kind.upper() in resp.json()["detail"]
    assert not store.files and not store.objects


@pytest.mark.parametrize("data, declared", [(b"", 5), (PDF, len(PDF) + 1), (PDF, len(PDF) - 1)])
def test_confirm_checks_the_real_size(app, store, data, declared):
    _, revision = _draft(store)
    file = store.add_file(revision, confirmed=False, data=data, size_bytes=declared)
    assert _as(app, CAD).post(f"/parts/files/{file}/confirm").status_code == 400
    assert not store.files and not store.objects


def test_confirm_refuses_an_object_over_the_limit(app, store, monkeypatch):
    monkeypatch.setattr(routes, "MAX_FILE_BYTES", 4)
    _, revision = _draft(store)
    file = store.add_file(revision, confirmed=False)
    resp = _as(app, CAD).post(f"/parts/files/{file}/confirm")
    assert resp.status_code == 400 and "limit" in resp.json()["detail"]
    assert not store.files and not store.objects


def test_confirm_before_the_upload_finishes_keeps_the_file(app, store):
    _, revision = _draft(store)
    file = store.add_file(revision, confirmed=False, data=None)
    resp = _as(app, CAD).post(f"/parts/files/{file}/confirm")
    assert resp.status_code == 409 and "hasn't finished" in resp.json()["detail"]
    assert file in store.files


def test_unconfirmed_files_never_show(app, store):
    part, revision = _draft(store)
    waiting = store.add_file(revision, confirmed=False)
    client = _as(app, CAD)
    detail = client.get(f"/parts/{part}").json()
    assert detail["revisions"][0]["files"] == [] and detail["pending_revision_count"] == 0
    assert client.get(f"/parts/files/{waiting}/download", follow_redirects=False).status_code == 404


def test_detail_and_list_describe_revisions(app, store):
    store.add_user("captain-1", "Cap", banned_at=NOW)
    part = store.add_part()
    old = store.add_revision(part, "A", status="released", reviewed_by="captain-1", reviewed_at=NOW)
    new = store.add_revision(part, "B")
    store.add_file(new, kind="step", filename="b.step")
    store.add_file(new, filename="z.pdf")
    store.add_file(new, filename="a.pdf")
    client = _as(app, CAD)
    detail = client.get(f"/parts/{part}").json()
    assert [r["label"] for r in detail["revisions"]] == ["B", "A"]
    assert [f["filename"] for f in detail["revisions"][0]["files"]] == ["a.pdf", "z.pdf", "b.step"]
    assert "storage_key" not in str(detail) and "parts/x/" not in str(detail)
    banned = detail["revisions"][1]
    assert [banned[k] for k in ("created_by", "created_by_name", "reviewed_by", "reviewed_by_name")] == [None] * 4
    (listed,) = client.get("/parts").json()
    assert listed["released_revision"] == {"id": old, "label": "A"} and listed["pending_revision_count"] == 1


# ── Downloading and deleting ────────────────────────────────────────────

@pytest.mark.parametrize("kind, inline", [("pdf", 1), ("dxf", 0), ("step", 0)])
def test_download_redirects(app, store, kind, inline):
    _, revision = _draft(store)
    file = store.add_file(revision, kind=kind)
    resp = _as(app, SHOP).get(f"/parts/files/{file}/download", follow_redirects=False)
    assert resp.status_code == 302
    assert resp.headers["location"].endswith(f"?inline={inline}")
    assert resp.headers["cache-control"] == "no-store"


@pytest.mark.parametrize("confirmed", [True, False])
def test_delete_a_draft_file(app, store, confirmed):
    _, revision = _draft(store)
    file = store.add_file(revision, confirmed=confirmed)
    assert _as(app, CAD).delete(f"/parts/files/{file}").status_code == 204
    assert not store.files and not store.objects


async def test_a_failed_check_keeps_an_object_confirmed_meanwhile(store):
    _, revision = _draft(store)
    file_id = store.add_file(revision, confirmed=False)
    stale = await store.get_part_file(file_id)
    await store.confirm_part_file(file_id)
    await routes._reject_upload(stale, "no")
    assert file_id in store.files and len(store.objects) == 1


# ── Release and reject ──────────────────────────────────────────────────

def test_release_moves_design_to_ready_and_retires_the_old_one(app, store):
    part, first = _draft(store)
    store.add_file(first)
    client = _as(app, LEAD)
    body = client.post(f"/parts/revisions/{first}/release").json()
    assert body["stage"] == "ready" and body["released_revision"] == {"id": first, "label": "A"}
    assert body["revisions"][0]["reviewed_by"] == "cad_lead-1" and body["tasks"] == []

    second = store.add_revision(part, "B")
    store.add_file(second)
    body = client.post(f"/parts/revisions/{second}/release").json()
    assert [r["status"] for r in body["revisions"]] == ["released", "obsolete"]
    assert body["released_revision"]["id"] == second


@pytest.mark.parametrize("action", ["release", "reject"])
def test_leaving_draft_drops_unfinished_uploads(app, store, action):
    _, revision = _draft(store)
    checked = store.add_file(revision)
    store.add_file(revision, confirmed=False)
    resp = _as(app, LEAD).post(f"/parts/revisions/{revision}/{action}", json={"note": "x"})
    assert resp.status_code == 200, resp.text
    assert set(store.files) == {checked}
    assert list(store.objects) == [store.files[checked]["storage_key"]]


def test_release_leaves_later_stages_alone(app, store):
    _, revision = _draft(store, stage="making")
    store.add_file(revision)
    assert _as(app, LEAD).post(f"/parts/revisions/{revision}/release").json()["stage"] == "making"


def test_the_part_a_release_returns_shows_the_viewer_their_own_picture(app, store):
    _, revision = _draft(store, assignee_id=LEAD["sub"], assignee_picture=None)
    store.add_file(revision)
    body = _as(app, {**LEAD, "picture": "mine"}).post(f"/parts/revisions/{revision}/release").json()
    assert body["assignee_picture"] == "mine"


def test_release_needs_a_checked_file(app, store):
    part, revision = _draft(store)
    store.add_file(revision, confirmed=False)
    assert _as(app, LEAD).post(f"/parts/revisions/{revision}/release").status_code == 409
    assert store.parts[part]["stage"] == "design"


def test_reject_records_the_note(app, store):
    part, revision = _draft(store)
    client = _as(app, LEAD)
    for body in ({}, {"note": "  "}, {"note": "x" * 2001}, {"note": "a\x00"}):
        assert client.post(f"/parts/revisions/{revision}/reject", json=body).status_code == 400
    body = client.post(f"/parts/revisions/{revision}/reject", json={"note": " Holes are off "}).json()
    (rejected,) = body["revisions"]
    assert (rejected["status"], rejected["review_note"], rejected["reviewed_by"]) == (
        "rejected", "Holes are off", "cad_lead-1",
    )
    assert body["id"] == part and body["stage"] == "design"


# ── db/part_revisions.py against a fake connection ──────────────────────

class FakeConnection:
    """Records each statement and answers the lookups the writes make."""

    def __init__(self, status="draft", has_files=True, insert_error=None, archived_at=None, file_count=0):
        self.status, self.has_files, self.insert_error = status, has_files, insert_error
        self.archived_at, self.file_count = archived_at, file_count
        self.statements: list[str] = []
        self.args: list[tuple] = []

    def _note(self, query, args):
        self.statements.append(" ".join(query.split()))
        self.args.append(args)
        return self.statements[-1]

    def writes(self):
        return [s for s in self.statements if s.startswith(("INSERT", "UPDATE", "DELETE"))]

    async def fetchval(self, query, *args):
        query = self._note(query, args)
        if query.startswith("INSERT") and self.insert_error:
            raise self.insert_error
        if query.startswith("SELECT count(*)"):
            return self.file_count
        if query.startswith("SELECT EXISTS"):
            return self.has_files
        return "some-id"

    async def fetchrow(self, query, *args):
        self._note(query, args)
        return {"id": "some-id", "archived_at": self.archived_at, "status": self.status, "confirmed_at": None}

    async def fetch(self, query, *args):
        query = self._note(query, args)
        return [{"id": "some-id"}] if "FROM part_revisions r" in query else []

    async def execute(self, query, *args):
        self._note(query, args)

    @asynccontextmanager
    async def transaction(self):
        yield


def _use_connection(monkeypatch, conn):
    @asynccontextmanager
    async def connect(_name):
        yield conn

    monkeypatch.setattr(parts_db, "db_connection", connect)
    return conn


@pytest.mark.parametrize("write, part_lock", [
    (lambda: db.release_revision("r", "u"), "FOR UPDATE"),
    (lambda: db.reject_revision("r", "u", "n"), "FOR SHARE"),
    (lambda: db.confirm_part_file("f"), "FOR SHARE"),
    (lambda: db.delete_part_file("f"), "FOR SHARE"),
    (lambda: db.add_part_file("r", "f", "pdf", "k", "a.pdf", 1, "u", 20), "FOR SHARE"),
], ids=["release", "reject", "confirm", "delete", "add"])
async def test_writes_lock_the_part_then_the_revision(monkeypatch, write, part_lock):
    conn = _use_connection(monkeypatch, FakeConnection())
    await write()
    locks = [s for s in conn.statements if " FOR " in s]
    assert "FROM parts" in locks[0] and locks[0].endswith(part_lock)
    assert "FROM part_revisions" in locks[1] and locks[1].endswith("FOR UPDATE")


@pytest.mark.parametrize("conn, error", [
    (FakeConnection(status="released"), db.RevisionNotDraftError),
    (FakeConnection(has_files=False), db.RevisionEmptyError),
])
async def test_release_refusals_write_nothing(monkeypatch, conn, error):
    _use_connection(monkeypatch, conn)
    with pytest.raises(error):
        await db.release_revision("r", "u")
    assert not [s for s in conn.statements if s.startswith("UPDATE")]


@pytest.mark.parametrize("constraint, raised", [
    ("part_revisions_part_label_key", db.DuplicateRevisionLabelError), ("part_revisions_pkey", HTTPException),
])
async def test_only_the_label_index_violation_is_a_duplicate(monkeypatch, constraint, raised):
    error = asyncpg.UniqueViolationError("duplicate key")
    error.constraint_name = constraint
    _use_connection(monkeypatch, FakeConnection(insert_error=error))
    with pytest.raises(raised):
        await db.create_revision("p", "A", "u")


_WRITES = {
    "create": lambda: db.create_revision("p", "A", "u"),
    "add": lambda: db.add_part_file("r", "f", "pdf", "k", "a.pdf", 1, "u", 20),
    "confirm": lambda: db.confirm_part_file("f"),
    "delete": lambda: db.delete_part_file("f"),
    "release": lambda: db.release_revision("r", "u"),
    "reject": lambda: db.reject_revision("r", "u", "n"),
}


@pytest.mark.parametrize("name", list(_WRITES))
async def test_archived_parts_are_never_written(monkeypatch, name):
    conn = _use_connection(monkeypatch, FakeConnection(archived_at=NOW))
    with pytest.raises(db.PartArchivedError):
        await _WRITES[name]()
    assert conn.writes() == []


@pytest.mark.parametrize("status", ["released", "rejected", "obsolete"])
@pytest.mark.parametrize("name", [n for n in _WRITES if n != "create"])
async def test_only_drafts_are_written(monkeypatch, name, status):
    conn = _use_connection(monkeypatch, FakeConnection(status=status))
    with pytest.raises(db.RevisionNotDraftError):
        await _WRITES[name]()
    assert conn.writes() == []


async def test_release_retires_releases_moves_the_stage_and_tidies(monkeypatch):
    conn = _use_connection(monkeypatch, FakeConnection())
    await db.release_revision("r", "u")
    retire, release, stage, tidy = conn.writes()
    assert retire.startswith("UPDATE part_revisions SET status = 'obsolete'")
    assert retire.endswith("WHERE part_id = $1 AND status = 'released'")
    assert release.startswith("UPDATE part_revisions SET status = 'released'")
    assert stage.startswith("UPDATE parts SET stage = CASE WHEN stage = 'design' THEN 'ready' ELSE stage END")
    assert tidy.startswith("DELETE FROM part_files WHERE revision_id = $1 AND confirmed_at IS NULL")
    (check,) = [s for s in conn.statements if s.startswith("SELECT EXISTS")]
    assert "confirmed_at IS NOT NULL" in check


async def test_reject_stores_the_note_and_tidies(monkeypatch):
    conn = _use_connection(monkeypatch, FakeConnection())
    await db.reject_revision("r", "u", "Holes are off")
    reject, tidy = conn.writes()
    assert "status = 'rejected', review_note = $3" in reject
    assert conn.args[conn.statements.index(reject)] == ("r", "u", "Holes are off")
    assert tidy.startswith("DELETE FROM part_files WHERE revision_id = $1 AND confirmed_at IS NULL")


async def test_add_clears_only_old_unfinished_uploads_and_counts_to_the_limit(monkeypatch):
    conn = _use_connection(monkeypatch, FakeConnection(file_count=19))
    await _WRITES["add"]()
    stale, insert = conn.writes()
    assert "confirmed_at IS NULL AND created_at < now() - interval '24 hours'" in stale
    assert insert.startswith("INSERT INTO part_files")

    full = _use_connection(monkeypatch, FakeConnection(file_count=20))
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
    await db.list_revisions("p")
    revisions, files = conn.statements
    assert "CASE WHEN c.banned_at IS NULL THEN r.created_by END" in revisions
    assert "CASE WHEN v.banned_at IS NULL THEN r.reviewed_by END" in revisions
    assert "f.confirmed_at IS NOT NULL" in files
    part = " ".join(parts_db._SELECT_PART.split())
    assert "d.status = 'draft' AND EXISTS" in part and "f.confirmed_at IS NOT NULL" in part
    assert "rel.part_id = p.id AND rel.status = 'released'" in part


def test_the_schema_names_match():
    ddl = " ".join(schema._PART_REVISIONS_DDL.split())
    assert f"UNIQUE INDEX IF NOT EXISTS {revisions_db._LABEL_INDEX} " in ddl
    assert ("UNIQUE INDEX IF NOT EXISTS part_revisions_released_key ON part_revisions (part_id) "
            "WHERE status = 'released'") in ddl
    assert (22, schema._migration_0022_part_revisions) in schema._MIGRATIONS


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
