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
from core.permissions import PART_WORK, can, get_perm, get_permissions_for_role, may_be_on_part
from core.security import require_access
from .people import decode_contributors, picture_for

router = APIRouter()

require_part_view = require_access(permissions="parts.view")
require_part_edit = require_access(permissions="parts.edit")
# Which of these a progress update needs depends on the body; holding neither
# is refused before anything is read.
require_part_progress = require_access(permissions=["parts.make", "parts.edit"], permissions_mode="any")
# Who may be on a part may put themselves on one, hand either role on and write.
require_part_work = require_access(permissions=PART_WORK)

# How a part gets made. Validated here, with no DB CHECK, so adding one needs no migration.
PROCESSES = ("cnc_router", "mill", "lathe", "laser", "print_3d", "manual", "other")

Stage = Literal["design", "ready", "making", "made", "installed"]

_MAX_QTY = db.MAX_QTY
_STAGE_NAMES = {"design": "In design", "ready": "Ready", "making": "Making", "made": "Made", "installed": "Installed"}
# Text limits. The number is indexed, and Postgres refuses an index row over
# about 2700 bytes; the rest keep the list and bootstrap payloads sane.
_MAX_LENGTHS = {"name": 200, "part_number": 100, "subsystem": 100, "material": 100, "notes": 5000}
_MIN_SEASON, _MAX_SEASON = 1992, 2100
_MAX_HANDOFF_NOTE = 500
# As a task note.
_MAX_NOTE_LENGTH = 2000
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


class ContributorAdd(BaseModel):
    """Optional body for `POST /parts/{id}/contributors`. Omitted (or `user_id`
    left `None`) means "add me"."""

    user_id: str | None = None


class PartHandoff(BaseModel):
    """Body for `POST /parts/{id}/handoff`. A null `user_id` frees the role.
    `expected_user_id` is who the caller saw holding it."""

    model_config = ConfigDict(extra="forbid")

    role: Literal["designer", "maker"]
    user_id: str | None
    expected_user_id: str | None
    note: str | None = None


class NoteCreate(BaseModel):
    """Body for `POST /parts/{id}/notes`. `body` is stripped before storing.
    `problem` flags it as something wrong with the part."""

    body: str
    problem: bool = False


class ProblemResolve(BaseModel):
    """Body for `POST /parts/{id}/notes/{note_id}/resolve`."""

    resolved: bool


class PartProgress(BaseModel):
    """Body for `POST /parts/{id}/progress`. `expected_stage` and
    `expected_qty_made` are what the caller was looking at, so a change someone
    else made first isn't overwritten. `qty_delta` counts on top of it instead."""

    model_config = ConfigDict(extra="forbid")

    expected_stage: Stage
    stage: Stage | None = None
    qty_made: int | None = Field(None, ge=0, le=_MAX_QTY)
    qty_delta: int | None = Field(None, ge=-_MAX_QTY, le=_MAX_QTY)
    expected_qty_made: int | None = Field(None, ge=0, le=_MAX_QTY)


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
    """Adding someone else as a helper, or removing them, needs `parts.release`."""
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
        "designer_id": d.get("designer_id"),
        "designer_name": d.get("designer_name"),
        "designer_picture": picture_for(viewer, d.get("designer_id"), d.get("designer_picture")),
        "maker_id": d.get("maker_id"),
        "maker_name": d.get("maker_name"),
        "maker_picture": picture_for(viewer, d.get("maker_id"), d.get("maker_picture")),
        "contributors": [
            {"id": c["id"], "display_name": c["display_name"], "picture": picture_for(viewer, c["id"], c.get("picture"))}
            for c in decode_contributors(d.get("contributors"))
        ],
        "note_count": d.get("note_count") or 0,
        "last_note_id": str(d["last_note_id"]) if d.get("last_note_id") else None,
        "problem_count": d.get("problem_count") or 0,
        "task_count": d.get("task_count") or 0,
        "due_date": d["due_date"].isoformat() if d.get("due_date") else None,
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


async def part_detail(part_id: uuid.UUID, viewer: dict) -> dict:
    """One part with its tasks, files and history; 404 if there is no such part."""
    row = await db.get_part(part_id)
    if row is None:
        raise _not_found()
    tasks = await db.list_part_tasks(part_id)
    handoffs = await db.list_part_handoffs(part_id)
    files, kinds = [], set()
    for f in await db.list_part_files(part_id):
        # Newest main first, so the first of each kind is the main one.
        files.append(file_to_json(f, f["kind"] not in kinds))
        kinds.add(f["kind"])
    # From the list above, not the part row: a file can change between the two
    # reads, and one answer mustn't name two different drawings.
    drawing = next((f for f in files if f["kind"] == "pdf"), None)
    return {
        **row_to_part(row, viewer),
        "drawing": drawing and {key: drawing[key] for key in ("id", "filename", "created_at")},
        "tasks": [{"id": str(t["id"]), "title": t["title"], "status": t["status"]} for t in tasks],
        "files": files,
        "handoffs": [
            {
                "id": str(h["id"]),
                "role": h["role"],
                "kind": h["kind"],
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


def _moved_on(error: db.StaleStageError, expected_stage: str) -> HTTPException:
    """Say where the part is now: the page refreshes itself, so there is nothing to ask for."""
    if error.stage is None:
        return _conflict(error)
    if error.stage != expected_stage:
        detail = f"Someone already moved this part. It's at {_STAGE_NAMES[error.stage]} now."
    else:
        detail = f"Someone else counted this part. It's at {error.qty_made} made now."
    return HTTPException(status_code=status.HTTP_409_CONFLICT, detail=detail)


def _conflict(error: db.PartError) -> HTTPException:
    detail = {
        db.DuplicatePartNumberError: "Another part already has that number",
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
    """Who can be put on a part: names and ids as `GET /tasks/people`, and the
    subteam, so the likely ones can be listed first."""
    return [
        {
            "id": r["id"],
            "display_name": r["display_name"],
            "subteam": get_perm(get_permissions_for_role(r["role"]), "subteam"),
        }
        # The query already leaves out the banned and the half-joined.
        for r in await db.list_task_people()
        if may_be_on_part({**r, "onboarding_complete": True, "banned_at": None})
    ]


@router.get("/{part_id}")
async def get_part(part_id: uuid.UUID, user: dict = Depends(require_part_view)):
    """One part, archived or not, with its tasks, files and history."""
    return await part_detail(part_id, user)


@router.post("")
async def create_part(body: PartCreate, user: dict = Depends(require_part_edit)):
    """Create a manual part. It starts in `design` with none made, designed by
    whoever adds it."""
    values = body.model_dump()
    if values["season"] is None:
        values["season"] = current_season()
    fields = await _clean(values)
    try:
        row = await db.create_part(fields, user["sub"])
    except db.DuplicatePartNumberError as e:
        raise _conflict(e)
    return row_to_part(row, user)


@router.patch("/{part_id}")
async def update_part(part_id: uuid.UUID, body: PartUpdate, user: dict = Depends(require_part_edit)):
    """Edit a part's details. Who designs and makes it changes by handoff only."""
    existing = await db.get_part(part_id)
    if existing is None:
        raise _not_found()
    if existing["archived_at"] is not None:
        raise _conflict(db.PartArchivedError())

    fields = await _clean(body.model_dump(exclude_unset=True), part_id)
    if not fields:
        return row_to_part(existing, user)
    try:
        row = await db.update_part(part_id, fields)
    except (db.DuplicatePartNumberError, db.PartArchivedError) as e:
        raise _conflict(e)
    if row is None:
        raise _not_found()
    return row_to_part(row, user)


@router.post("/{part_id}/claim")
async def claim_part(part_id: uuid.UUID, user: dict = Depends(require_part_work)):
    """Take the making of a part nobody is making. The stage doesn't change."""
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
async def hand_off_part(part_id: uuid.UUID, body: PartHandoff, user: dict = Depends(require_part_work)):
    """Change who designs or who makes a part: take the role over, give it to
    another member or set it free, whoever has it. Anyone could take it over
    first and then pass it on, so a holder-only rule would protect nothing. Only
    `parts.release` changes either on an installed part."""
    note = body.note
    if note is not None:
        check_text("note", note)
        note = note.strip() or None
        if note and len(note) > _MAX_HANDOFF_NOTE:
            raise _bad_request("note is too long")
    if body.user_id is not None:
        await _check_assignable(body.user_id)

    try:
        result = await db.hand_off_part(
            part_id, user["sub"], body.role, body.user_id, body.expected_user_id, note, _has(user, "parts.release"),
        )
    except db.AlreadyHoldsPartError:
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
        push_notify.notify_part_handed(row, body.role, body.user_id, user, note)
    push_notify.notify_part_replaced(row, body.role, handover.previous, user)
    return row_to_part(row, user)


@router.post("/{part_id}/contributors")
async def add_contributor(
        part_id: uuid.UUID, body: ContributorAdd | None = None, user: dict = Depends(require_part_work),
):
    """Help make a part (the default, bodyless call), or with `parts.release` add
    someone else. Adding a helper twice does nothing."""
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
    except db.AlreadyHoldsPartError:
        who = "You are" if target == user["sub"] else "That person is"
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=f"{who} already making this part")
    except db.PartArchivedError as e:
        raise _conflict(e)
    if result is None:
        raise _not_found()
    row, added = result
    if added:
        push_notify.notify_part_helper_added(row, target, user)
    return row_to_part(row, user)


@router.delete("/{part_id}/contributors/{user_id}")
async def remove_contributor(part_id: uuid.UUID, user_id: str, user: dict = Depends(require_part_work)):
    """Take someone off a part's helpers; a no-op if they weren't one. `"me"` is
    the caller, and a maker who removes themselves gives up the making: the
    earliest helper takes over. Removing others needs `parts.release`, and so does
    leaving the making of an installed part."""
    target = user["sub"] if user_id == "me" else user_id
    if target != user["sub"]:
        _require_assigner(user, "Only the authority set may remove other contributors")
        check_text("user_id", target)

    try:
        row = await db.remove_part_contributor(
            part_id, target, leaving=target == user["sub"], may_move_installed=_has(user, "parts.release"),
        )
    except db.PartInstalledError:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN, detail="Only the authority set may hand over an installed part"
        )
    except db.PartArchivedError as e:
        raise _conflict(e)
    if row is None:
        raise _not_found()
    return row_to_part(row, user)


def _note_to_json(r, viewer: dict) -> dict:
    return {
        "id": str(r["id"]),
        "part_id": str(r["part_id"]),
        "author_id": r["author_id"],
        "author_name": r["author_name"],
        "author_picture": picture_for(viewer, r["author_id"], r["author_picture"]),
        "body": r["body"],
        "created_at": r["created_at"].isoformat(),
        "is_problem": bool(r.get("is_problem")),
        "resolved_at": r["resolved_at"].isoformat() if r.get("resolved_at") else None,
        "resolved_by_name": r.get("resolved_by_name"),
    }


@router.get("/{part_id}/notes")
async def list_notes(part_id: uuid.UUID, user: dict = Depends(require_part_view)):
    """A part's questions and answers, oldest first."""
    if await db.get_part(part_id) is None:
        raise _not_found()
    return [_note_to_json(r, user) for r in await db.list_part_notes(part_id)]


@router.post("/{part_id}/notes")
async def create_note(part_id: uuid.UUID, body: NoteCreate, user: dict = Depends(require_part_work)):
    """Write on a part, at any stage; the designer, the maker and earlier writers
    are told."""
    check_text("body", body.body)
    text = body.body.strip()
    if not text:
        raise _bad_request("Note can't be empty")
    if len(text) > _MAX_NOTE_LENGTH:
        raise _bad_request("Note is too long")
    try:
        result = await db.create_part_note(part_id, user["sub"], text, body.problem)
    except db.PartArchivedError as e:
        raise _conflict(e)
    if result is None:
        raise _not_found()
    note, part, recipients = result
    if body.problem:
        push_notify.notify_part_problem(part, recipients, text)
    else:
        push_notify.notify_part_note(part, recipients, user, text)
    return _note_to_json(note, user)


@router.post("/{part_id}/notes/{note_id}/resolve")
async def resolve_problem(
        part_id: uuid.UUID, note_id: uuid.UUID, body: ProblemResolve, user: dict = Depends(require_part_work),
):
    """Mark a problem fixed or open again. It changes nothing else about the part."""
    try:
        result = await db.resolve_part_problem(part_id, note_id, user["sub"], body.resolved)
    except db.PartArchivedError as e:
        raise _conflict(e)
    if result is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Problem not found")
    note, part, reporter = result
    push_notify.notify_part_fixed(part, reporter, note["body"])
    return _note_to_json(note, user)


@router.delete("/{part_id}/notes/{note_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_note(part_id: uuid.UUID, note_id: uuid.UUID, user: dict = Depends(require_part_work)):
    """Delete a note: its author, or `parts.release`."""
    note = await db.get_part_note(note_id)
    if note is None or str(note["part_id"]) != str(part_id):
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Note not found")
    if note["author_id"] != user["sub"] and not _has(user, "parts.release"):
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="You can only delete your own notes")
    try:
        await db.delete_part_note(part_id, note_id)
    except db.PartArchivedError as e:
        raise _conflict(e)


@router.post("/{part_id}/progress")
async def progress_part(part_id: uuid.UUID, body: PartProgress, user: dict = Depends(require_part_progress)):
    """Move a part's stage and/or record how many are made.

    Moving into or out of `design` needs `parts.edit`. Reaching or leaving a
    shop stage (anything past `ready`), and the quantity made, need `parts.make`.
    Starting it makes the caller the maker if nobody is.
    """
    if body.stage is None and body.qty_made is None and not body.qty_delta:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Nothing to update")
    if body.qty_delta is not None and (body.stage is not None or body.qty_made is not None):
        raise _bad_request("Send a change to the count on its own")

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
    if body.qty_made is not None or body.qty_delta is not None:
        needed.add("parts.make")
    if not all(can(perms, path) for path in needed):
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Insufficient permissions")

    try:
        row = await db.progress_part(
            part_id, body.expected_stage, body.stage, body.qty_made, user["sub"],
            body.qty_delta, body.expected_qty_made,
        )
    except db.PartArchivedError as e:
        raise _conflict(e)
    except db.StaleStageError as e:
        raise _moved_on(e, body.expected_stage)
    if row is None:
        raise _not_found()
    # Only out of design: going back from making is a correction, not news.
    maker_id = row.get("maker_id")
    if body.expected_stage == "design" and body.stage == "ready" and maker_id:
        maker = await db.get_user(maker_id)
        if maker is not None and may_be_on_part(maker):
            push_notify.notify_part_ready(row, maker_id, user)
    if _just_made(body, row):
        push_notify.notify_parts_made(part_id, user)
    return row_to_part(row, user)


def _just_made(body: PartProgress, row) -> bool:
    """Whether this request is what finished the part (`row` is the part after it)."""
    done = ("made", "installed")
    if row["stage"] not in done:
        return False
    if body.qty_delta is not None:
        return row["qty_made"] - body.qty_delta < row["qty_needed"] <= row["qty_made"]
    return body.stage in done and body.expected_stage not in done


@router.post("/{part_id}/archive")
async def archive_part(part_id: uuid.UUID, user: dict = Depends(require_part_edit)):
    """Archive a part. Parts are never deleted."""
    row = await db.set_part_archived(part_id, True)
    if row is None:
        raise _not_found()
    return row_to_part(row, user)


@router.post("/{part_id}/restore")
async def restore_part(part_id: uuid.UUID, user: dict = Depends(require_part_edit)):
    """Bring an archived part back, unless its number has been reused since."""
    try:
        row = await db.set_part_archived(part_id, False)
    except db.DuplicatePartNumberError as e:
        raise _conflict(e)
    if row is None:
        raise _not_found()
    return row_to_part(row, user)
