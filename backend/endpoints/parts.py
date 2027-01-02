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
from core.permissions import PART_WORK, can, get_permissions_for_role, may_be_on_part, role_requires_approval
from core.security import require_access
from .people import decode_contributors, picture_for

router = APIRouter()

require_part_view = require_access(permissions="parts.view")
require_part_edit = require_access(permissions="parts.edit")
require_part_release = require_access(permissions="parts.release")
# Which of the two a progress update needs depends on the body; holding neither
# is refused before anything is read.
require_part_progress = require_access(permissions=["parts.make", "parts.release"], permissions_mode="any")
# Who may be on a part may put themselves on one.
require_part_work = require_access(permissions=list(PART_WORK), permissions_mode="any")
# Which of the two an edit needs depends on the fields sent.
require_part_patch = require_access(permissions=["parts.edit", "parts.release"], permissions_mode="any")

# How a part gets made. Validated here, with no DB CHECK, so adding one needs no migration.
PROCESSES = ("cnc_router", "mill", "lathe", "laser", "print_3d", "sheet_metal", "manual", "other")

Stage = Literal["design", "ready", "making", "made", "installed"]

_MAX_QTY = 100_000
# Text limits. The number is indexed, and Postgres refuses an index row over
# about 2700 bytes; the rest keep the list and bootstrap payloads sane.
_MAX_LENGTHS = {"name": 200, "part_number": 100, "subsystem": 100, "material": 100, "notes": 5000}
_MIN_SEASON, _MAX_SEASON = 1992, 2100
_MAX_HANDOFF_NOTE = 500
# Columns that can't be cleared.
_REQUIRED = ("name", "season", "qty_needed")


class PartCreate(BaseModel):
    """Body for `POST /parts`. Only `name` is required; `assignee_id` needs
    `parts.release`."""

    model_config = ConfigDict(extra="forbid")

    name: str
    part_number: str | None = None
    season: int | None = Field(None, ge=_MIN_SEASON, le=_MAX_SEASON)
    subsystem: str | None = None
    material: str | None = None
    process: str | None = None
    notes: str | None = None
    qty_needed: int = Field(1, ge=1, le=_MAX_QTY)
    assignee_id: str | None = None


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
    assignee_id: str | None = None


class ContributorAdd(BaseModel):
    """Optional body for `POST /parts/{id}/contributors`. Omitted (or `user_id`
    left `None`) means "add me"."""

    user_id: str | None = None


class PartHandoff(BaseModel):
    """Body for `POST /parts/{id}/handoff`. A null `user_id` frees the part.
    `expected_assignee_id` is the owner the caller was looking at."""

    model_config = ConfigDict(extra="forbid")

    user_id: str | None
    expected_assignee_id: str | None
    note: str | None = None


class PartProgress(BaseModel):
    """Body for `POST /parts/{id}/progress`. `expected_stage` is the stage the
    caller was looking at, so a change someone else made first isn't overwritten."""

    model_config = ConfigDict(extra="forbid")

    expected_stage: Stage
    stage: Stage | None = None
    qty_made: int | None = Field(None, ge=0, le=_MAX_QTY)
    # With a move to `making`, become the owner even if someone else is.
    take_over: bool = False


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


def _has(user: dict, *paths: str) -> bool:
    perms = get_permissions_for_role(user.get("role"))
    return any(can(perms, path) for path in paths)


def _require_assigner(user: dict, detail: str) -> None:
    """Putting someone else on a part, or taking them off, needs `parts.release`."""
    if not _has(user, "parts.release"):
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail=detail)


async def _check_assignable(user_id: str) -> None:
    check_text("user_id", user_id)
    person = await db.get_user(user_id)
    if person is None or not may_be_on_part(person):
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="That person can't be put on a part")


def row_to_part(r, viewer: dict) -> dict:
    """Shape a joined `parts` row (see `db.parts._SELECT_PART`) into the `Part` JSON shape."""
    d = dict(r)
    released = d.get("released_revision_id")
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
        "assignee_id": d.get("assignee_id"),
        "assignee_name": d.get("assignee_name"),
        "assignee_picture": picture_for(viewer, d.get("assignee_id"), d.get("assignee_picture")),
        "contributors": [
            {"id": c["id"], "display_name": c["display_name"], "picture": picture_for(viewer, c["id"], c.get("picture"))}
            for c in decode_contributors(d.get("contributors"))
        ],
        "task_count": d.get("task_count") or 0,
        "released_revision": {"id": str(released), "label": d["released_revision_label"]} if released else None,
        "pending_revision_count": d.get("pending_revision_count") or 0,
        "archived_at": d["archived_at"].isoformat() if d["archived_at"] else None,
        "created_at": d["created_at"].isoformat(),
        "updated_at": d["updated_at"].isoformat(),
    }


def file_to_json(f) -> dict:
    """Shape a `part_files` row; where it is stored is never sent out."""
    return {
        "id": str(f["id"]),
        "revision_id": str(f["revision_id"]),
        "kind": f["kind"],
        "filename": f["filename"],
        "size_bytes": f["size_bytes"],
        "uploaded_by_name": f["uploaded_by_name"],
        "created_at": f["created_at"].isoformat(),
    }


def revision_to_json(r: dict) -> dict:
    """Shape a revision and its files (see `db.part_revisions`)."""
    return {
        "id": str(r["id"]),
        "part_id": str(r["part_id"]),
        "label": r["label"],
        "status": r["status"],
        "review_note": r["review_note"],
        "created_by": r["created_by"],
        "created_by_name": r["created_by_name"],
        "reviewed_by": r["reviewed_by"],
        "reviewed_by_name": r["reviewed_by_name"],
        "created_at": r["created_at"].isoformat(),
        "reviewed_at": r["reviewed_at"].isoformat() if r["reviewed_at"] else None,
        "files": [file_to_json(f) for f in r["files"]],
    }


async def part_detail(part_id: uuid.UUID, viewer: dict) -> dict:
    """One part with its tasks, revisions and history; 404 if there is no such part."""
    row = await db.get_part(part_id)
    if row is None:
        raise _not_found()
    tasks = await db.list_part_tasks(part_id)
    revisions = await db.list_revisions(part_id)
    handoffs = await db.list_part_handoffs(part_id)
    return {
        **row_to_part(row, viewer),
        "tasks": [{"id": str(t["id"]), "title": t["title"], "status": t["status"]} for t in tasks],
        "revisions": [revision_to_json(r) for r in revisions],
        "handoffs": [
            {
                "id": str(h["id"]),
                "from_name": h["from_name"],
                "to_name": h["to_name"],
                "by_name": h["by_name"],
                "note": h["note"],
                "created_at": h["created_at"].isoformat(),
            }
            for h in handoffs
        ],
    }


def _not_found() -> HTTPException:
    return HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Part not found")


def _conflict(error: db.PartError) -> HTTPException:
    detail = {
        db.DuplicatePartNumberError: "That part number is already used this season",
        db.PartArchivedError: "That part is archived",
        db.StaleStageError: "This part has already moved on. Refresh and try again",
        db.PartAssignedError: "Part is already assigned",
        db.PartHandedOnError: "Someone else has this part now",
    }[type(error)]
    return HTTPException(status_code=status.HTTP_409_CONFLICT, detail=detail)


def _bad_request(detail: str) -> HTTPException:
    return HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=detail)


@router.get("")
async def list_parts(archived: bool = False, user: dict = Depends(require_part_view)):
    """Live parts, newest first; `?archived=true` lists the archived ones instead."""
    return [row_to_part(r, user) for r in await db.list_parts(archived)]


@router.get("/people")
async def list_people(_: dict = Depends(require_part_view)):
    """Who can be put on a part. Names and ids only, as `GET /tasks/people`."""
    return [
        {"id": r["id"], "display_name": r["display_name"]}
        for r in await db.list_task_people()
        if not (role_requires_approval(r["role"]) and r["approved_by"] is None) and _has(r, *PART_WORK)
    ]


@router.get("/{part_id}")
async def get_part(part_id: uuid.UUID, user: dict = Depends(require_part_view)):
    """One part, archived or not, with its tasks, revisions and history."""
    return await part_detail(part_id, user)


@router.post("")
async def create_part(body: PartCreate, user: dict = Depends(require_part_edit)):
    """Create a manual part. It starts in `design` with none made."""
    values = body.model_dump()
    assignee_id = values.pop("assignee_id")
    if assignee_id is not None:
        _require_assigner(user, "Only the authority set may assign a part")
        await _check_assignable(assignee_id)
    if values["season"] is None:
        values["season"] = current_season()
    fields = await _clean(values)
    if assignee_id is not None:
        fields["assignee_id"] = assignee_id
    try:
        row = await db.create_part(fields, user["sub"])
    except db.DuplicatePartNumberError as e:
        raise _conflict(e)
    if assignee_id is not None:
        push_notify.notify_part_assigned(row, assignee_id, user)
    return row_to_part(row, user)


@router.patch("/{part_id}")
async def update_part(part_id: uuid.UUID, body: PartUpdate, user: dict = Depends(require_part_patch)):
    """Edit a part's details, which needs `parts.edit`, or say who owns it,
    which needs `parts.release`. A null `assignee_id` releases the part, and the
    earliest contributor takes over."""
    changes = body.model_dump(exclude_unset=True)
    assigning = "assignee_id" in changes
    if assigning:
        _require_assigner(user, "Only the authority set may assign or reassign parts")
    if (not changes or set(changes) - {"assignee_id"}) and not _has(user, "parts.edit"):
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Insufficient permissions")

    existing = await db.get_part(part_id)
    if existing is None:
        raise _not_found()
    if existing["archived_at"] is not None:
        raise _conflict(db.PartArchivedError())

    assignee_id = changes.pop("assignee_id", None)
    # Re-sending the current owner (edit forms send every field) changes nothing.
    reassigned = assigning and assignee_id != existing.get("assignee_id")
    if reassigned and assignee_id is not None:
        await _check_assignable(assignee_id)
    fields = await _clean(changes, part_id)
    if reassigned:
        fields["assignee_id"] = assignee_id
    if not fields:
        return row_to_part(existing, user)
    try:
        result = await db.update_part(part_id, fields, user["sub"])
    except (db.DuplicatePartNumberError, db.PartArchivedError) as e:
        raise _conflict(e)
    if result is None:
        raise _not_found()
    row, handover = result
    if handover:
        if assignee_id is not None:
            push_notify.notify_part_assigned(row, assignee_id, user)
        push_notify.notify_part_replaced(row, handover.previous, user)
    return row_to_part(row, user)


@router.post("/{part_id}/claim")
async def claim_part(part_id: uuid.UUID, user: dict = Depends(require_part_work)):
    """Take a part nobody owns. Claiming doesn't change its stage."""
    try:
        row = await db.claim_part(part_id, user["sub"])
    except db.PartInstalledError:
        raise _bad_request("Part is already installed")
    except (db.PartArchivedError, db.PartAssignedError) as e:
        raise _conflict(e)
    if row is None:
        raise _not_found()
    return row_to_part(row, user)


@router.post("/{part_id}/handoff")
async def hand_off_part(part_id: uuid.UUID, body: PartHandoff, user: dict = Depends(require_part_view)):
    """Pass a part on. Anyone who may be on a part may take it over; the owner,
    or someone with `parts.release`, may give it to another person or to nobody.
    Only `parts.release` moves an installed part."""
    me = user["sub"]
    may_release = _has(user, "parts.release")
    # Trusting `expected_assignee_id` here is safe: the change only happens if it
    # is the part's real owner.
    if body.user_id == me:
        if not _has(user, *PART_WORK):
            raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Insufficient permissions")
    elif body.expected_assignee_id != me and not may_release:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Only the owner or the authority set may hand this part to someone else",
        )

    note = body.note
    if note is not None:
        check_text("note", note)
        note = note.strip() or None
        if note and len(note) > _MAX_HANDOFF_NOTE:
            raise _bad_request("note is too long")
    if body.user_id is not None:
        await _check_assignable(body.user_id)

    try:
        result = await db.hand_off_part(part_id, me, body.user_id, body.expected_assignee_id, note, may_release)
    except db.AlreadyAssigneeError:
        raise _bad_request("That is already who has this part")
    except db.PartInstalledError:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN, detail="Only the authority set may hand over an installed part"
        )
    except (db.PartArchivedError, db.PartHandedOnError) as e:
        raise _conflict(e)
    if result is None:
        raise _not_found()
    row, handover = result
    if body.user_id is not None:
        push_notify.notify_part_handed(row, body.user_id, user, note)
    push_notify.notify_part_replaced(row, handover.previous, user)
    return row_to_part(row, user)


@router.post("/{part_id}/contributors")
async def add_contributor(
        part_id: uuid.UUID, body: ContributorAdd | None = None, user: dict = Depends(require_part_work),
):
    """Join an owned part (the default, bodyless call), or with `parts.release`
    add someone else. Adding a contributor twice does nothing."""
    target = (body.user_id if body else None) or user["sub"]
    if target != user["sub"]:
        _require_assigner(user, "Only the authority set may add other people as contributors")
        await _check_assignable(target)

    try:
        result = await db.add_part_contributor(part_id, target)
    except db.PartUnclaimedError:
        raise _bad_request("Claim the part instead")
    except db.PartInstalledError:
        raise _bad_request("Part is already installed")
    except db.AlreadyAssigneeError:
        detail = "You are already the assignee" if target == user["sub"] else "That person is already the assignee"
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=detail)
    except db.PartArchivedError as e:
        raise _conflict(e)
    if result is None:
        raise _not_found()
    row, added = result
    if added:
        push_notify.notify_part_assigned(row, target, user, as_contributor=True)
    return row_to_part(row, user)


@router.delete("/{part_id}/contributors/{user_id}")
async def remove_contributor(part_id: uuid.UUID, user_id: str, user: dict = Depends(require_part_work)):
    """Take someone off a part's contributors; a no-op if they weren't one.
    `"me"` is the caller, and an owner who removes themselves releases the part:
    the earliest contributor takes over. Removing others needs `parts.release`."""
    target = user["sub"] if user_id == "me" else user_id
    if target != user["sub"]:
        _require_assigner(user, "Only the authority set may remove other contributors")
        check_text("user_id", target)

    try:
        row = await db.remove_part_contributor(part_id, target, leaving=target == user["sub"])
    except db.PartArchivedError as e:
        raise _conflict(e)
    if row is None:
        raise _not_found()
    return row_to_part(row, user)


@router.post("/{part_id}/progress")
async def progress_part(part_id: uuid.UUID, body: PartProgress, user: dict = Depends(require_part_progress)):
    """Move a part's stage and/or record how many are made.

    Moving into or out of `design` needs `parts.release`; other moves, and the
    quantity made, need `parts.make`. Moving a part nobody owns to `making`
    makes the caller its owner, as does `take_over` on an owned one.
    """
    if body.stage is None and body.qty_made is None:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Nothing to update")

    perms = get_permissions_for_role(user.get("role"))
    needed = set()
    # Trusting `expected_stage` here is safe: the update only matches if it is
    # the part's real stage.
    if body.stage is not None and body.stage != body.expected_stage:
        needed.add("parts.release" if "design" in (body.stage, body.expected_stage) else "parts.make")
    if body.qty_made is not None:
        needed.add("parts.make")
    if not all(can(perms, path) for path in needed):
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Insufficient permissions")

    try:
        result = await db.progress_part(
            part_id, body.expected_stage, body.stage, body.qty_made, user["sub"], body.take_over,
        )
    except (db.PartArchivedError, db.StaleStageError) as e:
        raise _conflict(e)
    if result is None:
        raise _not_found()
    row, handover = result
    if handover:
        push_notify.notify_part_replaced(row, handover.previous, user)
    return row_to_part(row, user)


@router.post("/{part_id}/archive")
async def archive_part(part_id: uuid.UUID, user: dict = Depends(require_part_release)):
    """Archive a part. Parts are never deleted."""
    row = await db.set_part_archived(part_id, True)
    if row is None:
        raise _not_found()
    return row_to_part(row, user)


@router.post("/{part_id}/restore")
async def restore_part(part_id: uuid.UUID, user: dict = Depends(require_part_release)):
    """Bring an archived part back, unless its number has been reused since."""
    try:
        row = await db.set_part_archived(part_id, False)
    except db.DuplicatePartNumberError as e:
        raise _conflict(e)
    if row is None:
        raise _not_found()
    return row_to_part(row, user)
