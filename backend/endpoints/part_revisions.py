"""Drawings and CAD files, grouped into a part's revisions. Mounted under /parts.

A file is uploaded in three steps: ask for a URL, PUT the bytes straight to
storage, then confirm, which checks what arrived. Until then nothing shows it.
"""

import asyncio
import logging
import unicodedata
import uuid

from fastapi import APIRouter, Depends, HTTPException, Response, status
from fastapi.responses import RedirectResponse
from pydantic import BaseModel, ConfigDict

import db
from core import storage
from .parts import (
    check_text, file_to_json, part_detail, require_part_edit, require_part_release,
    require_part_view, revision_to_json,
)

logger = logging.getLogger(__name__)

router = APIRouter()

MAX_FILE_BYTES = 50 * 1024 * 1024
MAX_FILES_PER_REVISION = 20
_MAX_LABEL, _MAX_NOTE, _MAX_FILENAME = 20, 2000, 200
# Enough for any real header, including a DXF that opens with comments.
_HEADER_BYTES = 64 * 1024

_KINDS = {".pdf": "pdf", ".dxf": "dxf", ".step": "step", ".stp": "step"}
_CONTENT_TYPES = {"pdf": "application/pdf", "dxf": "application/dxf", "step": "application/step"}

_NOT_DRAFT = {
    "released": "That revision is already released. Add a new revision to make changes",
    "rejected": "That revision was sent back. Add a new revision to make changes",
    "obsolete": "That revision has been replaced. Add a new revision to make changes",
}
_NOT_FINISHED = "The upload hasn't finished. Try again."


class RevisionCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    label: str


class FileCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    filename: str
    size_bytes: int


class RevisionReject(BaseModel):
    model_config = ConfigDict(extra="forbid")

    note: str = ""


def _bad(detail: str) -> HTTPException:
    return HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=detail)


def _missing(what: str) -> HTTPException:
    return HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=f"{what} not found")


def _conflict(error: db.PartError) -> HTTPException:
    if isinstance(error, db.RevisionNotDraftError):
        detail = _NOT_DRAFT[error.status]
    else:
        detail = {
            db.PartArchivedError: "That part is archived",
            db.DuplicateRevisionLabelError: "This part already has a revision with that label",
            db.RevisionEmptyError: "Add a file before releasing this revision",
            db.TooManyFilesError: f"A revision can hold {MAX_FILES_PER_REVISION} files",
        }[type(error)]
    return HTTPException(status_code=status.HTTP_409_CONFLICT, detail=detail)


def _unavailable() -> HTTPException:
    return HTTPException(
        status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
        detail="File storage isn't available right now. Try again.",
    )


def _require_storage() -> None:
    if not storage.enabled():
        raise _unavailable()


async def _stored(call):
    """Await a storage call, turning its failure into a 503."""
    try:
        return await call
    except storage.StorageError:
        raise _unavailable()


async def _discard(keys: list[str]) -> None:
    """Delete objects whose rows are already gone. A failure only strands them."""

    async def one(key):
        try:
            await storage.delete(key)
        except storage.StorageError:
            logger.warning("Left an unused object in storage: %s", key)

    await asyncio.gather(*[one(key) for key in keys])


def _clean_filename(name: str) -> str:
    """The last path component without control characters, at most
    `_MAX_FILENAME` long with its extension kept."""
    check_text("filename", name)
    name = name.replace("\\", "/").rsplit("/", 1)[-1]
    name = "".join(ch for ch in name if unicodedata.category(ch) not in ("Cc", "Cf", "Zl", "Zp")).strip()
    if len(name) > _MAX_FILENAME:
        stem, dot, extension = name.rpartition(".")
        suffix = dot + extension
        if dot and len(suffix) < 10:
            name = stem[:_MAX_FILENAME - len(suffix)] + suffix
        else:
            name = name[:_MAX_FILENAME]
    return name


def _header_matches(kind: str, data: bytes) -> bool:
    """Whether the start of a file looks like its kind."""
    if kind == "pdf":
        return b"%PDF-" in data[:1024]
    if kind == "dxf" and data.startswith(b"AutoCAD Binary DXF"):
        return True
    text = data.removeprefix(b"\xef\xbb\xbf").lstrip()
    if kind == "step":
        return text.startswith(b"ISO-10303-21")
    # Text DXF is pairs of lines, a group code then its value; 999 is a comment.
    lines = [line.strip() for line in text.splitlines()]
    at = 0
    while lines[at:at + 1] == [b"999"]:
        at += 2
    return lines[at:at + 2] == [b"0", b"SECTION"]


@router.get("/config")
async def config(user: dict = Depends(require_part_view)):
    """Whether this server takes uploads, and how big they may be."""
    return {"uploads_enabled": storage.enabled(), "max_file_bytes": MAX_FILE_BYTES}


@router.post("/{part_id}/revisions")
async def create_revision(part_id: uuid.UUID, body: RevisionCreate, user: dict = Depends(require_part_edit)):
    """Start a draft revision."""
    check_text("label", body.label)
    label = body.label.strip()
    if not 1 <= len(label) <= _MAX_LABEL:
        raise _bad(f"A revision label needs 1 to {_MAX_LABEL} characters")
    try:
        revision_id = await db.create_revision(part_id, label, user["sub"])
    except (db.PartArchivedError, db.DuplicateRevisionLabelError) as e:
        raise _conflict(e)
    if revision_id is None:
        raise _missing("Part")
    return revision_to_json(await db.get_revision(revision_id))


@router.post("/revisions/{revision_id}/files")
async def create_upload(revision_id: uuid.UUID, body: FileCreate, user: dict = Depends(require_part_edit)):
    """Reserve a file on a draft and return where to PUT its bytes."""
    _require_storage()
    filename = _clean_filename(body.filename)
    kind = next((kind for ext, kind in _KINDS.items() if filename.lower().endswith(ext)), None)
    if kind is None:
        raise _bad("Only PDF, DXF and STEP files can be uploaded")
    if not 1 <= body.size_bytes <= MAX_FILE_BYTES:
        raise _bad("Files must be between 1 byte and 50 MB")

    revision = await db.get_revision(revision_id)
    if revision is None:
        raise _missing("Revision")
    file_id = uuid.uuid4()
    # Generated, never from the filename.
    key = f"parts/{revision['part_id']}/{revision_id}/{file_id}"
    content_type = _CONTENT_TYPES[kind]
    # Before the row: if signing fails the client never learns the file's id,
    # so a row left behind would hold one of the revision's places.
    url = await _stored(storage.presign_upload(key, content_type, body.size_bytes))
    try:
        stale = await db.add_part_file(
            revision_id, file_id, kind, key, filename, body.size_bytes, user["sub"], MAX_FILES_PER_REVISION,
        )
    except (db.PartArchivedError, db.RevisionNotDraftError, db.TooManyFilesError) as e:
        raise _conflict(e)
    if stale is None:
        raise _missing("Revision")
    await _discard(stale)
    return {
        "file_id": str(file_id),
        "upload_url": url,
        # Content-Length is signed too, but the browser sets that itself.
        "headers": {"Content-Type": content_type, "If-None-Match": "*"},
        "expires_in": storage.UPLOAD_EXPIRES,
    }


async def _reject_upload(file, detail: str) -> HTTPException:
    # No row removed means another request got there first. If it confirmed the
    # file, the object has to stay.
    key = await db.discard_unconfirmed_file(file["id"])
    if key is not None:
        await _discard([key])
    return _bad(detail)


@router.post("/files/{file_id}/confirm")
async def confirm_upload(file_id: uuid.UUID, user: dict = Depends(require_part_edit)):
    """Check what was uploaded, then make it visible. Safe to repeat."""
    _require_storage()
    file = await db.get_part_file(file_id)
    if file is None:
        raise _missing("File")
    if file["confirmed_at"] is not None:
        return file_to_json(file)
    if file["part_archived_at"] is not None:
        raise _conflict(db.PartArchivedError())
    if file["revision_status"] != "draft":
        raise _conflict(db.RevisionNotDraftError(file["revision_status"]))

    # The upload URL isn't trusted to have enforced anything.
    size = await _stored(storage.head(file["storage_key"]))
    if size is None:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=_NOT_FINISHED)
    if size == 0:
        raise await _reject_upload(file, "That file is empty")
    if size > MAX_FILE_BYTES:
        raise await _reject_upload(file, "That file is over the 50 MB limit")
    if size != file["size_bytes"]:
        raise await _reject_upload(file, "The upload doesn't match the file you chose. Upload it again")
    data = await _stored(storage.read_start(file["storage_key"], _HEADER_BYTES))
    if data is None:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=_NOT_FINISHED)
    if not _header_matches(file["kind"], data):
        raise await _reject_upload(file, f"That doesn't look like a {file['kind'].upper()} file")

    try:
        confirmed = await db.confirm_part_file(file_id)
    except (db.PartArchivedError, db.RevisionNotDraftError) as e:
        raise _conflict(e)
    if confirmed is None:
        raise _missing("File")
    return file_to_json(confirmed)


@router.get("/files/{file_id}/download")
async def download_file(file_id: uuid.UUID, user: dict = Depends(require_part_view)):
    """Redirect to a short-lived URL. PDFs open in the browser; others download."""
    _require_storage()
    file = await db.get_part_file(file_id)
    if file is None or file["confirmed_at"] is None:
        raise _missing("File")
    url = await _stored(storage.presign_download(file["storage_key"], file["filename"], file["kind"] == "pdf"))
    return RedirectResponse(url, status_code=status.HTTP_302_FOUND, headers={"Cache-Control": "no-store"})


@router.delete("/files/{file_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_file(file_id: uuid.UUID, user: dict = Depends(require_part_edit)):
    """Remove a file from a draft."""
    _require_storage()
    try:
        key = await db.delete_part_file(file_id)
    except (db.PartArchivedError, db.RevisionNotDraftError) as e:
        raise _conflict(e)
    if key is None:
        raise _missing("File")
    await _discard([key])
    return Response(status_code=status.HTTP_204_NO_CONTENT)


async def _decided(result, viewer: dict) -> dict:
    """Finish a release or reject: delete the dropped uploads, return the part."""
    if result is None:
        raise _missing("Revision")
    part_id, dropped = result
    await _discard(dropped)
    return await part_detail(part_id, viewer)


@router.post("/revisions/{revision_id}/release")
async def release_revision(revision_id: uuid.UUID, user: dict = Depends(require_part_release)):
    """Make a draft the part's released revision."""
    try:
        released = await db.release_revision(revision_id, user["sub"])
    except (db.PartArchivedError, db.RevisionNotDraftError, db.RevisionEmptyError) as e:
        raise _conflict(e)
    return await _decided(released, user)


@router.post("/revisions/{revision_id}/reject")
async def reject_revision(revision_id: uuid.UUID, body: RevisionReject, user: dict = Depends(require_part_release)):
    """Send a draft back, saying why."""
    check_text("note", body.note)
    note = body.note.strip()
    if not note:
        raise _bad("Say what needs to change")
    if len(note) > _MAX_NOTE:
        raise _bad("note is too long")
    try:
        rejected = await db.reject_revision(revision_id, user["sub"], note)
    except (db.PartArchivedError, db.RevisionNotDraftError) as e:
        raise _conflict(e)
    return await _decided(rejected, user)
