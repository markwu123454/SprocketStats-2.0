"""Parts: the things the robot is built from.

Linking parts to tasks lives in endpoints/tasks.py, where the rules for who may
change a task are.
"""

import uuid
from datetime import datetime, timezone
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, status
from pydantic import BaseModel, ConfigDict, Field

import db
from core import push_notify
from core.permissions import can, get_permissions_for_role
from core.security import require_access

router = APIRouter()

require_part_view = require_access(permissions="parts.view")
require_part_edit = require_access(permissions="parts.edit")
require_part_release = require_access(permissions="parts.release")
# Which of these a progress update needs depends on the body; holding neither
# is refused before anything is read.
require_part_progress = require_access(permissions=["parts.make", "parts.edit"], permissions_mode="any")

# How a part gets made. Validated here, with no DB CHECK, so adding one needs no migration.
PROCESSES = ("cnc_router", "mill", "lathe", "laser", "print_3d", "manual", "other")

Stage = Literal["design", "ready", "making", "made", "installed"]

_MAX_QTY = 100_000
# Text limits. The number is indexed, and Postgres refuses an index row over
# about 2700 bytes; the rest keep the list and bootstrap payloads sane.
_MAX_LENGTHS = {"name": 200, "part_number": 100, "subsystem": 100, "material": 100, "notes": 5000}
_MIN_SEASON, _MAX_SEASON = 1992, 2100
# Columns that can't be cleared.
_REQUIRED = ("name", "season", "qty_needed")


class PartCreate(BaseModel):
    """Body for `POST /parts`. Only `name` is required."""

    model_config = ConfigDict(extra="forbid")

    name: str
    part_number: str | None = None
    season: int | None = Field(None, ge=_MIN_SEASON, le=_MAX_SEASON)
    subsystem: str | None = None
    material: str | None = None
    process: str | None = None
    notes: str | None = None
    qty_needed: int = Field(1, ge=1, le=_MAX_QTY)


class PartUpdate(BaseModel):
    """Body for `PATCH /parts/{id}`. Only the fields sent are applied. Stage,
    quantity made and source are refused: they aren't edited here."""

    model_config = ConfigDict(extra="forbid")

    name: str | None = None
    part_number: str | None = None
    season: int | None = Field(None, ge=_MIN_SEASON, le=_MAX_SEASON)
    subsystem: str | None = None
    material: str | None = None
    process: str | None = None
    notes: str | None = None
    qty_needed: int | None = Field(None, ge=1, le=_MAX_QTY)


class PartProgress(BaseModel):
    """Body for `POST /parts/{id}/progress`. `expected_stage` is the stage the
    caller was looking at, so a change someone else made first isn't overwritten."""

    model_config = ConfigDict(extra="forbid")

    expected_stage: Stage
    stage: Stage | None = None
    qty_made: int | None = Field(None, ge=0, le=_MAX_QTY)


def current_season(now: datetime | None = None) -> int:
    """The season a new part belongs to: the team's calendar year, or the next
    one from September on."""
    local = (now or datetime.now(timezone.utc)).astimezone(push_notify.TEAM_TZ)
    return local.year + 1 if local.month >= 9 else local.year


def check_text(key: str, value: str) -> None:
    """Refuse what Postgres can't store: a NUL or half a surrogate pair."""
    if "\x00" in value or any("\ud800" <= ch <= "\udfff" for ch in value):
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=f"{key} has invalid characters")


async def _clean(values: dict, part_id: uuid.UUID | None = None) -> dict:
    """Normalize and validate the text fields of a create or edit body."""
    # Checked here, not on the models: a length constraint there rejects a lone
    # surrogate first, and the 422 that echoes it back can't be encoded.
    for key, value in values.items():
        if not isinstance(value, str):
            continue
        check_text(key, value)
        if len(value) > _MAX_LENGTHS.get(key, len(value)):
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=f"{key} is too long")
    for key in _REQUIRED:
        if key in values and values[key] is None:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=f"{key} is required")
    if "name" in values:
        values["name"] = values["name"].strip()
        if not values["name"]:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Name is required")
    for key in ("part_number", "material", "notes"):
        if key in values:
            values[key] = (values[key] or "").strip() or None
    if values.get("process") is not None and values["process"] not in PROCESSES:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=f"Unknown process: {values['process']}")
    if "subsystem" in values:
        # Adopt an existing spelling so subsystems never split on case alone.
        subsystem = (values["subsystem"] or "").strip() or "General"
        values["subsystem"] = await db.find_part_subsystem(subsystem, part_id) or subsystem
    return values


def row_to_part(r) -> dict:
    """Shape a joined `parts` row (see `db.parts._SELECT_PART`) into the `Part` JSON shape."""
    d = dict(r)
    drawing_id = d.get("drawing_id")
    return {
        "id": str(d["id"]),
        "part_number": d["part_number"],
        "name": d["name"],
        "season": d["season"],
        "subsystem": d["subsystem"],
        "material": d["material"],
        "process": d["process"],
        "notes": d["notes"],
        "qty_needed": d["qty_needed"],
        "qty_made": d["qty_made"],
        "stage": d["stage"],
        "source": d["source"],
        "created_by": d["created_by"],
        "created_by_name": d.get("created_by_name"),
        "task_count": d.get("task_count") or 0,
        "drawing": {
            "id": str(drawing_id),
            "filename": d["drawing_filename"],
            "created_at": d["drawing_created_at"].isoformat(),
        } if drawing_id else None,
        # Its spares on the shelf, if it has an item for them.
        "inventory": {
            "id": str(d["inventory_id"]),
            "quantity": d["inventory_quantity"],
        } if d.get("inventory_id") else None,
        "archived_at": d["archived_at"].isoformat() if d["archived_at"] else None,
        "created_at": d["created_at"].isoformat(),
        "updated_at": d["updated_at"].isoformat(),
    }


def file_to_json(f, main: bool) -> dict:
    """Shape a `part_files` row; where it is stored is never sent out."""
    return {
        "id": str(f["id"]),
        "kind": f["kind"],
        "filename": f["filename"],
        "size_bytes": f["size_bytes"],
        "main": main,
        "uploaded_by_name": f["uploaded_by_name"],
        "created_at": f["created_at"].isoformat(),
    }


async def part_detail(part_id: uuid.UUID) -> dict:
    """One part with its tasks and files; 404 if there is no such part."""
    row = await db.get_part(part_id)
    if row is None:
        raise _not_found()
    tasks = await db.list_part_tasks(part_id)
    files, kinds = [], set()
    for f in await db.list_part_files(part_id):
        # Newest main first, so the first of each kind is the main one.
        files.append(file_to_json(f, f["kind"] not in kinds))
        kinds.add(f["kind"])
    # From the list above, not the part row: a file can change between the two
    # reads, and one answer mustn't name two different drawings.
    drawing = next((f for f in files if f["kind"] == "pdf"), None)
    return {
        **row_to_part(row),
        "drawing": drawing and {key: drawing[key] for key in ("id", "filename", "created_at")},
        "tasks": [{"id": str(t["id"]), "title": t["title"], "status": t["status"]} for t in tasks],
        "files": files,
    }


def _not_found() -> HTTPException:
    return HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Part not found")


def _conflict(error: db.PartError) -> HTTPException:
    detail = {
        db.DuplicatePartNumberError: "Another part already has that number",
        db.PartArchivedError: "That part is archived",
        db.StaleStageError: "This part has already moved on. Refresh and try again",
    }[type(error)]
    return HTTPException(status_code=status.HTTP_409_CONFLICT, detail=detail)


@router.get("")
async def list_parts(archived: bool = False, user: dict = Depends(require_part_view)):
    """Live parts, newest first; `?archived=true` lists the archived ones instead."""
    return [row_to_part(r) for r in await db.list_parts(archived)]


@router.get("/{part_id}")
async def get_part(part_id: uuid.UUID, user: dict = Depends(require_part_view)):
    """One part, archived or not, with its tasks and files."""
    return await part_detail(part_id)


@router.post("")
async def create_part(body: PartCreate, user: dict = Depends(require_part_edit)):
    """Create a manual part. It starts in `design` with none made."""
    values = body.model_dump()
    if values["season"] is None:
        values["season"] = current_season()
    fields = await _clean(values)
    try:
        row = await db.create_part(fields, user["sub"])
    except db.DuplicatePartNumberError as e:
        raise _conflict(e)
    return row_to_part(row)


@router.patch("/{part_id}")
async def update_part(part_id: uuid.UUID, body: PartUpdate, user: dict = Depends(require_part_edit)):
    """Edit a part's details."""
    existing = await db.get_part(part_id)
    if existing is None:
        raise _not_found()
    if existing["archived_at"] is not None:
        raise _conflict(db.PartArchivedError())

    fields = await _clean(body.model_dump(exclude_unset=True), part_id)
    if not fields:
        return row_to_part(existing)
    try:
        row = await db.update_part(part_id, fields)
    except (db.DuplicatePartNumberError, db.PartArchivedError) as e:
        raise _conflict(e)
    if row is None:
        raise _not_found()
    return row_to_part(row)


@router.post("/{part_id}/progress")
async def progress_part(part_id: uuid.UUID, body: PartProgress, user: dict = Depends(require_part_progress)):
    """Move a part's stage and/or record how many are made.

    Moving into or out of `design` needs `parts.edit`. Reaching or leaving a
    shop stage (anything past `ready`), and the quantity made, need `parts.make`.
    """
    if body.stage is None and body.qty_made is None:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Nothing to update")

    perms = get_permissions_for_role(user.get("role"))
    needed = set()
    # Trusting `expected_stage` here is safe: the update only matches if it is
    # the part's real stage.
    if body.stage is not None and body.stage != body.expected_stage:
        ends = {body.stage, body.expected_stage}
        if "design" in ends:
            needed.add("parts.edit")
        if ends - {"design", "ready"}:
            needed.add("parts.make")
    if body.qty_made is not None:
        needed.add("parts.make")
    if not all(can(perms, path) for path in needed):
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Insufficient permissions")

    try:
        row = await db.progress_part(part_id, body.expected_stage, body.stage, body.qty_made)
    except (db.PartArchivedError, db.StaleStageError) as e:
        raise _conflict(e)
    if row is None:
        raise _not_found()
    return row_to_part(row)


@router.post("/{part_id}/archive")
async def archive_part(part_id: uuid.UUID, user: dict = Depends(require_part_release)):
    """Archive a part. Parts are never deleted."""
    row = await db.set_part_archived(part_id, True)
    if row is None:
        raise _not_found()
    return row_to_part(row)


@router.post("/{part_id}/restore")
async def restore_part(part_id: uuid.UUID, user: dict = Depends(require_part_release)):
    """Bring an archived part back, unless its number has been reused since."""
    try:
        row = await db.set_part_archived(part_id, False)
    except db.DuplicatePartNumberError as e:
        raise _conflict(e)
    if row is None:
        raise _not_found()
    return row_to_part(row)
