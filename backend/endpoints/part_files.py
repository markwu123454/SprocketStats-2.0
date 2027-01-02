"""A part's drawings and CAD files. Mounted under /parts.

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
from core import push_notify, storage
from .parts import check_text, part_detail, require_part_edit, require_part_view

logger = logging.getLogger(__name__)

router = APIRouter()

MAX_FILE_BYTES = 50 * 1024 * 1024
MAX_FILES_PER_PART = 100
_MAX_FILENAME = 200
# Enough for any real header, including a DXF that opens with comments.
_HEADER_BYTES = 64 * 1024

_KINDS = {".pdf": "pdf", ".dxf": "dxf", ".step": "step", ".stp": "step"}
_CONTENT_TYPES = {"pdf": "application/pdf", "dxf": "application/dxf", "step": "application/step"}

_NOT_FINISHED = "The upload hasn't finished. Try again."


class FileCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    filename: str
    size_bytes: int


def _bad(detail: str) -> HTTPException:
    return HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=detail)


def _missing(what: str) -> HTTPException:
    return HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=f"{what} not found")


def _conflict(error: db.PartError) -> HTTPException:
    detail = {
        db.PartArchivedError: "That part is archived",
        db.TooManyFilesError: f"A part can hold {MAX_FILES_PER_PART} files",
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


async def upload_url(key: str, kind: str, size: int) -> tuple[str, dict]:
    """Where to PUT one file, and the headers to send with it."""
    content_type = _CONTENT_TYPES[kind]
    url = await _stored(storage.presign_upload(key, content_type, size))
    # Content-Length is signed too, but the browser sets that itself.
    return url, {"Content-Type": content_type, "If-None-Match": "*"}


def kind_of(filename: str) -> str:
    kind = next((kind for ext, kind in _KINDS.items() if filename.lower().endswith(ext)), None)
    if kind is None:
        raise _bad("Only PDF, DXF and STEP files can be uploaded")
    return kind


def check_size(size_bytes: int) -> None:
    if not 1 <= size_bytes <= MAX_FILE_BYTES:
        raise _bad("Files must be between 1 byte and 50 MB")


async def upload_problem(file_key: str, kind: str, expected_size: int) -> str | None:
    """Why what was uploaded can't be accepted, or None if it can. A 409 if it
    hasn't arrived. The upload URL isn't trusted to have enforced anything."""
    size = await _stored(storage.head(file_key))
    if size is None:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=_NOT_FINISHED)
    if size == 0:
        return "That file is empty"
    if size > MAX_FILE_BYTES:
        return "That file is over the 50 MB limit"
    if size != expected_size:
        return "The upload doesn't match the file you chose. Upload it again"
    data = await _stored(storage.read_start(file_key, _HEADER_BYTES))
    if data is None:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=_NOT_FINISHED)
    if not _header_matches(kind, data):
        return f"That doesn't look like a {kind.upper()} file"
    return None


async def _new_main(result, user: dict) -> dict:
    """Answer a change of main file, warning the shop if it should."""
    if result is None:
        raise _missing("File")
    part_id, notice = result
    if notice:
        push_notify.notify_part_drawing(*notice)
    return await part_detail(part_id, user)


@router.get("/config")
async def config(user: dict = Depends(require_part_view)):
    """Whether this server takes uploads, and how big they may be."""
    return {"uploads_enabled": storage.enabled(), "max_file_bytes": MAX_FILE_BYTES}


@router.post("/{part_id}/files")
async def create_upload(part_id: uuid.UUID, body: FileCreate, user: dict = Depends(require_part_edit)):
    """Reserve a file on a part and return where to PUT its bytes."""
    _require_storage()
    filename = _clean_filename(body.filename)
    kind = kind_of(filename)
    check_size(body.size_bytes)

    file_id = uuid.uuid4()
    # Generated, never from the filename.
    key = f"parts/{part_id}/{file_id}"
    # Before the row: if signing fails the client never learns the file's id,
    # so a row left behind would hold one of the part's places.
    url, headers = await upload_url(key, kind, body.size_bytes)
    try:
        stale = await db.add_part_file(
            part_id, file_id, kind, key, filename, body.size_bytes, user["sub"], MAX_FILES_PER_PART,
        )
    except (db.PartArchivedError, db.TooManyFilesError) as e:
        raise _conflict(e)
    if stale is None:
        raise _missing("Part")
    await _discard(stale)
    return {
        "file_id": str(file_id),
        "upload_url": url,
        "headers": headers,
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
    """Check what was uploaded, then make it the main file of its kind. Safe to
    repeat. Returns the part."""
    _require_storage()
    file = await db.get_part_file(file_id)
    if file is None:
        raise _missing("File")
    if file["confirmed_at"] is not None:
        return await part_detail(file["part_id"], user)
    if file["part_archived_at"] is not None:
        raise _conflict(db.PartArchivedError())

    problem = await upload_problem(file["storage_key"], file["kind"], file["size_bytes"])
    if problem:
        raise await _reject_upload(file, problem)

    try:
        result = await db.confirm_part_file(file_id, user["sub"])
    except db.PartArchivedError as e:
        raise _conflict(e)
    return await _new_main(result, user)


@router.post("/files/{file_id}/main")
async def make_main(file_id: uuid.UUID, user: dict = Depends(require_part_edit)):
    """Make an older file the main one of its kind. Returns the part."""
    try:
        result = await db.make_main_part_file(file_id, user["sub"])
    except db.PartArchivedError as e:
        raise _conflict(e)
    return await _new_main(result, user)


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
    """Remove a file from a part."""
    _require_storage()
    try:
        result = await db.delete_part_file(file_id, user["sub"])
    except db.PartArchivedError as e:
        raise _conflict(e)
    if result is None:
        raise _missing("File")
    key, notice = result
    if notice:
        push_notify.notify_part_drawing(*notice)
    await _discard([key])
    return Response(status_code=status.HTTP_204_NO_CONTENT)
