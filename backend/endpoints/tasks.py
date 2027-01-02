import json
import uuid
from datetime import date

from fastapi import APIRouter, Depends, HTTPException, status
from pydantic import BaseModel, Field

import db
from core import push_notify
from core.permissions import can, get_permissions_for_role, has_task_authority, role_requires_approval, task_buckets
from core.security import require_access
from .parts import row_to_part

router = APIRouter()

# Reading the board needs `tasks.view` (everyone but visitors); changing
# anything on it -- creating, claiming, joining, moving, reviewing, notes --
# needs `tasks.participate`, which alumni don't have, so they see a read-only
# board. Both layer in the banned/pending-approval re-check (require_access).
require_task_view = require_access(permissions="tasks.view")
require_task_participate = require_access(permissions="tasks.participate")
require_task_parts_view = require_access(permissions=["tasks.view", "parts.view"])
# Linking is open on any task, whoever made it or is on it.
require_task_parts_link = require_access(permissions=["tasks.participate", "parts.view"])

_VALID_PRIORITIES = {"critical", "high", "med", "low"}
# "Perish if not done" -- sits above high, and only the authority set may set
# it (or take it off), so it stays a signal from leads rather than noise.
_AUTHORITY_PRIORITIES = {"critical"}
# `done` is deliberately excluded -- it is reachable only through /review, never
# a bare PATCH (see the contract's state-transition rules).
_PATCHABLE_STATUSES = {"todo", "doing", "review"}
_MAX_NOTE_LENGTH = 2000
_MAX_PARTS_PER_REQUEST = 50


class NoteCreate(BaseModel):
    """Body for `POST /tasks/{id}/notes`. `body` is stripped before storing;
    blank (400) and overlong (400) bodies are both rejected."""

    body: str


class TaskCreate(BaseModel):
    """Body for `POST /tasks`. `assignee_id` is only usable by the authority set;
    `part_ids` needs `parts.view`."""

    title: str
    bucket: str
    area: str | None = None
    priority: str = "med"
    due_date: date | None = None
    assignee_id: str | None = None
    event_key: str | None = None
    part_ids: list[uuid.UUID] = Field(default_factory=list, max_length=_MAX_PARTS_PER_REQUEST)
    # Whether the task shows a Parts section. Sending `part_ids` turns it on too.
    uses_parts: bool = False


class TaskPartsAdd(BaseModel):
    """Body for `POST /tasks/{id}/parts`."""

    part_ids: list[uuid.UUID] = Field(min_length=1, max_length=_MAX_PARTS_PER_REQUEST)


class ContributorAdd(BaseModel):
    """Optional body for `POST /tasks/{id}/contributors`. Omitted (or `user_id`
    left `None`) means "add me"; the authority set may instead name someone
    else to add."""

    user_id: str | None = None


class TaskUpdate(BaseModel):
    """Body for `PATCH /tasks/{id}`. Every field is optional -- only the ones
    actually present in the request are applied (see `exclude_unset` usage in
    the handler), so a field can be explicitly cleared (`null`) without
    disturbing the others."""

    title: str | None = None
    area: str | None = None
    bucket: str | None = None
    priority: str | None = None
    status: str | None = None
    assignee_id: str | None = None
    due_date: date | None = None
    event_key: str | None = None
    uses_parts: bool | None = None


def _authorize_edit(user: dict, task) -> None:
    """Ensure `user` may edit/delete `task`, else 403.

    The authority set (tasks.assign) may touch any task; otherwise only the
    task's own creator may.
    """
    if not (has_task_authority(user.get("role")) or task["created_by"] == user["sub"]):
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="You don't have permission to edit this task")


def _is_on_task(user: dict, task) -> bool:
    """True if `user` is `task`'s assignee or one of its contributors."""
    if task["assignee_id"] == user["sub"]:
        return True
    return any(c["id"] == user["sub"] for c in _decode_contributors(task["contributors"]))


def _part_link_error(error: db.PartLinkError) -> HTTPException:
    if error.reason == "archived":
        return HTTPException(status_code=status.HTTP_409_CONFLICT, detail="That part is archived")
    return HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Unknown part_ids")


async def _validate_assignee(assignee_id: str | None) -> None:
    """Raise 400 if `assignee_id` is non-null and doesn't name a real user."""
    if assignee_id is not None and await db.get_user(assignee_id) is None:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Unknown assignee_id")


async def _validate_event_key(event_key: str | None) -> None:
    """Raise 400 if `event_key` is non-null and doesn't name an event hub."""
    if event_key is not None and await db.get_comp_event(event_key) is None:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Unknown event_key")


async def _normalize_area(raw: str | None, task_id: str | None = None) -> str:
    """Strip `raw` (blank -> "General") and, if another task already uses the
    same area in different casing, adopt that spelling so areas never split
    on case alone."""
    area = (raw or "").strip() or "General"
    return await db.find_task_area(area, task_id) or area


def _decode_contributors(value) -> list[dict]:
    """Normalize the joined `contributors` column into a list of dicts.

    asyncpg hands the `json_agg(...)` column back as a string; FakeStore (and
    any row already shaped in Python) hands back a list directly -- accept
    either so callers don't need to care which store produced the row.
    """
    if isinstance(value, str):
        value = json.loads(value)
    return value or []


@router.get("")
async def list_tasks(event_key: str | None = None, user: dict = Depends(require_task_view)):
    """Every task, or with `?event_key=` only the ones linked to that event."""
    rows = await db.list_tasks(event_key)
    return [_row_to_task(r, user) for r in rows]


@router.get("/people")
async def list_people(_: dict = Depends(require_task_view)):
    """Assignable people: approved, onboarded, non-banned, and able to take
    part in tasks (not alumni or visitors). Names + ids only -- never email,
    unlike the leads-only `/members` roster."""
    rows = await db.list_task_people()
    return [
        {"id": r["id"], "display_name": r["display_name"]}
        for r in rows
        if not (role_requires_approval(r["role"]) and r["approved_by"] is None)
        and can(get_permissions_for_role(r["role"]), "tasks.participate")
    ]


@router.post("")
async def create_task(body: TaskCreate, user: dict = Depends(require_task_participate)):
    """Create a task. Anyone may create one; only the authority set may set
    `assignee_id` on creation (403 otherwise)."""
    title = body.title.strip()
    if not title:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Title is required")

    area = await _normalize_area(body.area)

    if body.bucket not in task_buckets():
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=f"Unknown bucket: {body.bucket}")

    priority = body.priority or "med"
    if priority not in _VALID_PRIORITIES:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=f"Unknown priority: {priority}")
    if priority in _AUTHORITY_PRIORITIES and not has_task_authority(user.get("role")):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN, detail="Only the authority set may set this priority"
        )

    if body.assignee_id is not None and not has_task_authority(user.get("role")):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN, detail="Only the authority set may assign a task"
        )
    part_ids = list(dict.fromkeys(body.part_ids))
    if part_ids and not can(get_permissions_for_role(user.get("role")), "parts.view"):
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Insufficient permissions")
    await _validate_assignee(body.assignee_id)
    await _validate_event_key(body.event_key)

    try:
        row = await db.create_task(
            title, area, body.bucket, priority, body.due_date, body.assignee_id, user["sub"], body.event_key,
            part_ids,
            body.uses_parts,
        )
    except db.PartLinkError as e:
        raise _part_link_error(e)
    if body.assignee_id is not None:
        push_notify.notify_task_assigned(row, body.assignee_id, user)
    return _row_to_task(row, user)


@router.patch("/{task_id}")
async def update_task(task_id: str, body: TaskUpdate, user: dict = Depends(require_task_participate)):
    """Edit a task. Caller must be in the authority set or the task's creator,
    except that the assignee and contributors may send a status-only change,
    and anyone may send a `review` task back to `doing`. Moving a `done` task
    back always requires the authority set;
    changing `assignee_id` additionally always requires the authority set, even
    for the task's own creator. `status` can never be set to `done` here --
    only `/tasks/{id}/review` may finish a review.
    """
    existing = await db.get_task(task_id)
    if existing is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Task not found")

    changes = body.model_dump(exclude_unset=True)
    is_authority = has_task_authority(user.get("role"))
    status_only = set(changes) <= {"status"}
    # Anyone may send a review task back to doing; the assignee and
    # contributors may move it between any open statuses. Editing anything
    # else stays with the creator / authority set.
    reopening_review = status_only and existing["status"] == "review" and changes.get("status") == "doing"
    if not (reopening_review or (status_only and _is_on_task(user, existing))):
        _authorize_edit(user, existing)

    if "status" in changes and existing["status"] == "done" and not is_authority:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN, detail="Only the authority set may move a done task back"
        )

    if "assignee_id" in changes and not is_authority:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN, detail="Only the authority set may assign or reassign tasks"
        )

    if changes.get("status") == "done":
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST, detail="Use /tasks/{id}/review to mark a task done"
        )

    fields: dict = {}

    if "title" in changes:
        title = (changes["title"] or "").strip()
        if not title:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Title is required")
        fields["title"] = title

    if "area" in changes:
        fields["area"] = await _normalize_area(changes["area"], task_id)

    if "bucket" in changes:
        bucket = changes["bucket"]
        if bucket not in task_buckets():
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=f"Unknown bucket: {bucket}")
        fields["bucket"] = bucket

    if "priority" in changes:
        priority = changes["priority"]
        if priority not in _VALID_PRIORITIES:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=f"Unknown priority: {priority}")
        # Resending the unchanged value is fine (edit forms send every field).
        touches_authority_priority = priority != existing["priority"] and (
            priority in _AUTHORITY_PRIORITIES or existing["priority"] in _AUTHORITY_PRIORITIES
        )
        if touches_authority_priority and not is_authority:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN, detail="Only the authority set may set or clear this priority"
            )
        fields["priority"] = priority

    if "due_date" in changes:
        fields["due_date"] = changes["due_date"]

    if changes.get("uses_parts") is not None:
        fields["uses_parts"] = changes["uses_parts"]

    if "event_key" in changes:
        await _validate_event_key(changes["event_key"])
        fields["event_key"] = changes["event_key"]

    releasing_assignee = False
    new_assignee_id = None
    if "assignee_id" in changes:
        assignee_id = changes["assignee_id"]
        await _validate_assignee(assignee_id)
        if assignee_id is None and existing["assignee_id"] is not None:
            # Handled after the rest of `fields` is applied, via release_assignee
            # (which may promote a contributor instead of leaving it unassigned).
            releasing_assignee = True
        else:
            fields["assignee_id"] = assignee_id
            new_assignee_id = assignee_id

    if "status" in changes:
        new_status = changes["status"]
        if new_status not in _PATCHABLE_STATUSES:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=f"Unknown status: {new_status}")
        fields["status"] = new_status
        if new_status == "review":
            # Only record the finisher the first time a task reaches review --
            # bouncing between review and doing without reopening shouldn't
            # reassign credit for finishing it.
            if existing["finished_by"] is None:
                fields["finished_by"] = user["sub"]
            # Moving an unassigned task straight to review makes the mover its
            # owner, so a review-stage task always has someone attached to it.
            effective_assignee = changes["assignee_id"] if "assignee_id" in changes else existing["assignee_id"]
            if existing["status"] != "review" and effective_assignee is None and not releasing_assignee:
                fields["assignee_id"] = user["sub"]
        else:  # todo / doing
            fields["finished_by"] = None
            fields["reviewed_by"] = None

    if not fields and not releasing_assignee:
        return _row_to_task(existing, user)

    row = existing
    if fields:
        try:
            row = await db.update_task(task_id, fields)
        except db.PartsStillLinkedError:
            raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="Unlink its parts first")
        if row is None:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Task not found")

    if releasing_assignee:
        # Applied last so it sees the other fields already committed -- it may
        # promote the earliest contributor to assignee instead of leaving the
        # task unassigned, and drops `doing` back to `todo` when no one is left.
        row = await db.release_assignee(task_id)
        if row is None:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Task not found")
    elif new_assignee_id is not None:
        # The new assignee shouldn't also be listed as a contributor.
        contributor_ids = {c["id"] for c in _decode_contributors(existing["contributors"])}
        if new_assignee_id in contributor_ids:
            row = await db.remove_contributor(task_id, new_assignee_id)
            if row is None:
                raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Task not found")
        # Re-sending the current assignee (edit forms send every field) isn't
        # a new assignment.
        if new_assignee_id != existing["assignee_id"]:
            push_notify.notify_task_assigned(row, new_assignee_id, user)

    return _row_to_task(row, user)


@router.post("/{task_id}/claim")
async def claim_task(task_id: str, user: dict = Depends(require_task_participate)):
    """Claim any unassigned task, in any bucket: assigns the caller to
    themselves and bumps `todo` -> `doing`. Open to everyone who can take part."""
    existing = await db.get_task(task_id)
    if existing is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Task not found")
    if existing["assignee_id"] is not None:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="Task is already assigned")

    row = await db.claim_task(task_id, user["sub"])
    if row is None:
        # Lost a race with a concurrent claim between the check above and the update.
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="Task is already assigned")
    return _row_to_task(row, user)


@router.post("/{task_id}/contributors")
async def add_contributor(task_id: str, body: ContributorAdd | None = None, user: dict = Depends(require_task_participate)):
    """Add a contributor to an already-assigned task. Any active user may add
    themselves (the default, bodyless call); naming someone else via
    `user_id` requires the authority set. Adding someone who is already a
    contributor does nothing (idempotent)."""
    target = (body.user_id if body else None) or user["sub"]

    existing = await db.get_task(task_id)
    if existing is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Task not found")

    if target != user["sub"] and not has_task_authority(user.get("role")):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Only the authority set may add other people as contributors",
        )
    if target != user["sub"]:
        await _validate_assignee(target)

    if existing["assignee_id"] is None:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Claim the task instead")
    if existing["status"] == "done":
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Task is already done")
    if existing["assignee_id"] == target:
        detail = "You are already the assignee" if target == user["sub"] else "That person is already the assignee"
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=detail)

    already_contributor = any(c["id"] == target for c in _decode_contributors(existing["contributors"]))
    row = await db.add_contributor(task_id, target)
    if row is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Task not found")
    if not already_contributor:
        push_notify.notify_task_assigned(row, target, user, as_contributor=True)
    return _row_to_task(row, user)


@router.delete("/{task_id}/contributors/{user_id}")
async def remove_contributor(task_id: str, user_id: str, user: dict = Depends(require_task_participate)):
    """Remove someone from a task's contributor list; a no-op if they weren't
    one. The literal `user_id` `"me"` resolves to the caller, so removing
    yourself needs no authority. Removing someone else requires the authority
    set. If the caller removes themselves while they're the assignee, the
    task is released (the earliest contributor takes over, else it goes
    back to unassigned)."""
    target = user["sub"] if user_id == "me" else user_id

    if target != user["sub"] and not has_task_authority(user.get("role")):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN, detail="Only the authority set may remove other contributors"
        )

    existing = await db.get_task(task_id)
    if existing is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Task not found")

    if target == user["sub"] and existing["assignee_id"] == target:
        row = await db.release_assignee(task_id)
    else:
        row = await db.remove_contributor(task_id, target)
    if row is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Task not found")
    return _row_to_task(row, user)


@router.post("/{task_id}/review")
async def review_task(task_id: str, user: dict = Depends(require_task_participate)):
    """Mark an in-review task reviewed (-> `done`). The authority set may review
    their own finished work; everyone else may not -- enforced here, not just
    hidden in the UI."""
    existing = await db.get_task(task_id)
    if existing is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Task not found")
    if existing["status"] != "review":
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Task is not awaiting review")
    if existing["finished_by"] == user["sub"] and not has_task_authority(user.get("role")):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN, detail="You cannot review a task you finished yourself"
        )

    row = await db.review_task(task_id, user["sub"])
    if row is None:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Task is not awaiting review")
    return _row_to_task(row, user)


@router.post("/{task_id}/unreview")
async def unreview_task(task_id: str, user: dict = Depends(require_task_participate)):
    """Reopen a done task for re-review (-> `review`, clears `reviewed_by`).
    Authority set only."""
    existing = await db.get_task(task_id)
    if existing is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Task not found")
    if not has_task_authority(user.get("role")):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN, detail="Only the authority set may move a done task back"
        )
    if existing["status"] != "done":
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Only a done task can be unreviewed")

    row = await db.unreview_task(task_id)
    if row is None:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Only a done task can be unreviewed")
    return _row_to_task(row, user)


@router.delete("/{task_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_task(task_id: str, user: dict = Depends(require_task_participate)):
    """Delete a task. Authority set or the task's creator only."""
    existing = await db.get_task(task_id)
    if existing is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Task not found")
    _authorize_edit(user, existing)
    await db.delete_task(task_id)


@router.get("/{task_id}/notes")
async def list_notes(task_id: str, user: dict = Depends(require_task_view)):
    """List a task's note thread, oldest first. Open to anyone who can see the board."""
    existing = await db.get_task(task_id)
    if existing is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Task not found")

    rows = await db.list_task_notes(task_id)
    return [_row_to_note(r, user) for r in rows]


@router.post("/{task_id}/notes")
async def create_note(task_id: str, body: NoteCreate, user: dict = Depends(require_task_participate)):
    """Add a note to a task. Open to anyone who can take part."""
    existing = await db.get_task(task_id)
    if existing is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Task not found")

    text = body.body.strip()
    if not text:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Note can't be empty")
    if len(text) > _MAX_NOTE_LENGTH:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Note is too long")

    row = await db.create_task_note(task_id, user["sub"], text)
    return _row_to_note(row, user)


@router.delete("/{task_id}/notes/{note_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_note(task_id: str, note_id: str, user: dict = Depends(require_task_participate)):
    """Delete a note. The note's own author or the authority set only; 404 if
    the note doesn't exist or belongs to a different task."""
    note = await db.get_task_note(note_id)
    if note is None or str(note["task_id"]) != task_id:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Note not found")
    if note["author_id"] != user["sub"] and not has_task_authority(user.get("role")):
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="You can only delete your own notes")

    await db.delete_task_note(note_id)


@router.get("/{task_id}/parts")
async def list_task_parts(task_id: uuid.UUID, user: dict = Depends(require_task_parts_view)):
    """The task's parts, oldest link first. Archived parts are left out."""
    if await db.get_task(str(task_id)) is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Task not found")
    return [row_to_part(r) for r in await db.list_task_parts(str(task_id))]


@router.post("/{task_id}/parts")
async def add_task_parts(task_id: uuid.UUID, body: TaskPartsAdd, user: dict = Depends(require_task_parts_link)):
    """Link parts to a task, all or none; linking one twice does nothing.
    Returns the task's parts."""
    if await db.get_task(str(task_id)) is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Task not found")

    try:
        linked = await db.link_task_parts(str(task_id), list(dict.fromkeys(body.part_ids)), user["sub"])
    except db.PartLinkError as e:
        raise _part_link_error(e)
    if not linked:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Task not found")
    return [row_to_part(r) for r in await db.list_task_parts(str(task_id))]


@router.delete("/{task_id}/parts/{part_id}", status_code=status.HTTP_204_NO_CONTENT)
async def remove_task_part(task_id: uuid.UUID, part_id: uuid.UUID, user: dict = Depends(require_task_parts_link)):
    """Unlink a part from a task; the part is kept. A no-op if it wasn't linked."""
    if await db.get_task(str(task_id)) is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Task not found")
    await db.unlink_task_part(str(task_id), part_id)


def _picture_for(viewer: dict, person_id: str | None, picture: str | None) -> str | None:
    """A person's photo as `viewer` should see it.

    The task queries already blank the photo of anyone who hid it from others
    (`users.hide_picture`); the viewer still sees their own, from their claims.
    """
    if person_id is not None and person_id == viewer.get("sub"):
        return viewer.get("picture")
    return picture


def _row_to_task(r, viewer: dict) -> dict:
    """Shape a joined `tasks` row (see `db.tasks._SELECT_TASK`) into the `Task` JSON shape."""
    d = dict(r)
    return {
        "id": str(d["id"]),
        "title": d["title"],
        "area": d["area"],
        "bucket": d["bucket"],
        "priority": d["priority"],
        "status": d["status"],
        "assignee_id": d["assignee_id"],
        "assignee_name": d.get("assignee_name"),
        "assignee_picture": _picture_for(viewer, d["assignee_id"], d.get("assignee_picture")),
        "contributors": [
            {"id": c["id"], "display_name": c["display_name"], "picture": _picture_for(viewer, c["id"], c.get("picture"))}
            for c in _decode_contributors(d.get("contributors"))
        ],
        "note_count": d.get("note_count") or 0,
        "part_count": d.get("part_count") or 0,
        "parts_made_count": d.get("parts_made_count") or 0,
        "uses_parts": bool(d.get("uses_parts") or d.get("part_count")),
        "due_date": d["due_date"].isoformat() if d["due_date"] else None,
        "event_key": d.get("event_key"),
        "created_by": d["created_by"],
        "created_by_name": d.get("created_by_name"),
        "finished_by": d["finished_by"],
        "finished_by_name": d.get("finished_by_name"),
        "reviewed_by": d["reviewed_by"],
        "reviewed_by_name": d.get("reviewed_by_name"),
        "created_at": d["created_at"].isoformat(),
        "updated_at": d["updated_at"].isoformat(),
    }


def _row_to_note(r, viewer: dict) -> dict:
    """Shape a joined `task_notes` row (see `db.tasks._SELECT_NOTE`) into the note JSON shape."""
    d = dict(r)
    return {
        "id": str(d["id"]),
        "task_id": str(d["task_id"]),
        "author_id": d["author_id"],
        "author_name": d.get("author_name"),
        "author_picture": _picture_for(viewer, d["author_id"], d.get("author_picture")),
        "body": d["body"],
        "created_at": d["created_at"].isoformat(),
    }
