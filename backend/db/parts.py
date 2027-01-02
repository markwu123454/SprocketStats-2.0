"""Queries for parts and their links to tasks.

Expected outcomes the caller has to turn into a response (a taken part number,
an archived part, a stale stage, a bad link) are raised as `PartError`
subclasses; anything else is logged and becomes a 500, like db.tasks.
"""

import logging
from contextlib import asynccontextmanager
from typing import NamedTuple

import asyncpg
from fastapi import HTTPException

from core.permissions import may_be_on_part
from .connection import DB_NAME, db_connection

logger = logging.getLogger(__name__)

# The unique index behind "one live part per number per season" (see db.schema).
_NUMBER_INDEX = "parts_season_number_key"


class PartError(Exception):
    """Base for the expected failures below."""


class DuplicatePartNumberError(PartError):
    """Another live part already has this number in this season."""


class PartArchivedError(PartError):
    """The part is archived, so it can't be changed."""


class StaleStageError(PartError):
    """The part is no longer at the stage the caller expected."""


class PartInstalledError(PartError):
    """The part is installed, so it can't be claimed or joined."""


class PartAssignedError(PartError):
    """Someone already owns the part."""


class PartUnclaimedError(PartError):
    """Nobody owns the part, so there is nothing to join."""


class AlreadyAssigneeError(PartError):
    """The person being added or handed the part already owns it."""


class PartHandedOnError(PartError):
    """The owner is no longer who the caller expected."""


class PartLinkError(PartError):
    """Parts can't be linked; `reason` is "unknown" or "archived"."""

    def __init__(self, reason: str):
        super().__init__(reason)
        self.reason = reason


class Handover(NamedTuple):
    """A change of owner. `previous` is who lost the part, None if nobody did."""

    previous: str | None


# A banned member's name and id read as NULL without changing the stored row,
# and a hidden picture as NULL, as on tasks (see db.tasks._SELECT_TASK).
_SELECT_PART = """
    SELECT p.id, p.part_number, p.name, p.season, p.subsystem, p.material, p.process, p.notes,
           p.qty_needed, p.qty_made, p.stage, p.source,
           CASE WHEN c.banned_at IS NULL THEN p.created_by END AS created_by,
           p.archived_at, p.created_at, p.updated_at,
           CASE WHEN c.banned_at IS NULL THEN c.display_name END AS created_by_name,
           (SELECT count(*) FROM task_parts l WHERE l.part_id = p.id) AS task_count,
           rel.id AS released_revision_id, rel.label AS released_revision_label,
           -- Drafts with something to look at: these are waiting for a decision.
           (SELECT count(*) FROM part_revisions d
            WHERE d.part_id = p.id AND d.status = 'draft'
              AND EXISTS (SELECT 1 FROM part_files f
                          WHERE f.revision_id = d.id AND f.confirmed_at IS NOT NULL)) AS pending_revision_count,
           CASE WHEN a.banned_at IS NULL THEN p.assignee_id END AS assignee_id,
           CASE WHEN a.banned_at IS NULL THEN a.display_name END AS assignee_name,
           CASE WHEN a.banned_at IS NULL AND NOT a.hide_picture THEN a.picture END AS assignee_picture,
           COALESCE(
               (SELECT json_agg(json_build_object(
                           'id', u.id, 'display_name', u.display_name,
                           'picture', CASE WHEN u.hide_picture THEN NULL ELSE u.picture END
                       ) ORDER BY pc.added_at, u.id)
                FROM part_contributors pc
                JOIN users u ON u.id = pc.user_id
                WHERE pc.part_id = p.id AND u.banned_at IS NULL),
               '[]'::json
           ) AS contributors
    FROM parts p
    LEFT JOIN users c ON c.id = p.created_by
    LEFT JOIN users a ON a.id = p.assignee_id
    LEFT JOIN part_revisions rel ON rel.part_id = p.id AND rel.status = 'released'
"""

# Columns update_part() may touch. Stage and quantity made only move through
# progress_part(), which is why they aren't here.
_UPDATABLE_COLUMNS = {
    "part_number",
    "name",
    "season",
    "subsystem",
    "material",
    "process",
    "notes",
    "qty_needed",
    "assignee_id",
}


@asynccontextmanager
async def _query(name: str, failure: str):
    """A connection whose unexpected errors are logged and surfaced as a 500.

    `PartError`s pass through, and so does a violation of the part-number index,
    which is reported as `DuplicatePartNumberError`.
    """
    async with db_connection(DB_NAME) as conn:
        try:
            yield conn
        except PartError:
            raise
        except asyncpg.UniqueViolationError as e:
            if e.constraint_name == _NUMBER_INDEX:
                raise DuplicatePartNumberError from e
            logger.error("%s failed: %s", name, e)
            raise HTTPException(status_code=500, detail=failure)
        except Exception as e:
            logger.error("%s failed: %s", name, e)
            raise HTTPException(status_code=500, detail=failure)


async def list_parts(archived: bool = False) -> list[asyncpg.Record]:
    """Return the live parts, or only the archived ones, newest first."""
    condition = "p.archived_at IS NOT NULL" if archived else "p.archived_at IS NULL"
    async with _query("list_parts", "Failed to fetch parts") as conn:
        return await conn.fetch(f"{_SELECT_PART} WHERE {condition} ORDER BY p.created_at DESC")


async def get_part(part_id) -> asyncpg.Record | None:
    """Return one part by id, archived or not, or None."""
    async with _query("get_part", "Failed to fetch part") as conn:
        return await conn.fetchrow(_SELECT_PART + " WHERE p.id = $1", part_id)


async def list_part_tasks(part_id) -> list[asyncpg.Record]:
    """Return id/title/status of every task the part is linked to, oldest link first."""
    async with _query("list_part_tasks", "Failed to fetch tasks") as conn:
        # A banned member's claimed task reads as unclaimed, as on the board.
        return await conn.fetch(
            """
            SELECT t.id, t.title,
                   CASE WHEN a.banned_at IS NOT NULL AND t.status = 'doing' THEN 'todo' ELSE t.status END AS status
            FROM task_parts l
            JOIN tasks t ON t.id = l.task_id
            LEFT JOIN users a ON a.id = t.assignee_id
            WHERE l.part_id = $1
            ORDER BY l.added_at ASC, t.id
            """,
            part_id,
        )


async def find_part_subsystem(subsystem: str, exclude_part_id=None) -> str | None:
    """Return the stored spelling of an existing subsystem matching `subsystem`
    case-insensitively, or None. `exclude_part_id` skips one part, so the only
    part in a subsystem can still have its casing fixed.
    """
    async with _query("find_part_subsystem", "Failed to look up subsystem") as conn:
        return await conn.fetchval(
            """
            SELECT subsystem FROM parts
            WHERE lower(subsystem) = lower($1)
              AND ($2::uuid IS NULL OR id <> $2::uuid)
            ORDER BY created_at ASC
            LIMIT 1
            """,
            subsystem,
            exclude_part_id,
        )


async def create_part(fields: dict, created_by: str) -> asyncpg.Record:
    """Insert a manual part and return it in the joined shape.

    :param fields: Column -> value, restricted to `_UPDATABLE_COLUMNS`.
    :raises DuplicatePartNumberError: If the number is taken this season.
    """
    unknown = set(fields) - _UPDATABLE_COLUMNS
    if unknown:
        raise ValueError(f"create_part got unknown column(s): {sorted(unknown)}")
    values = {col: value for col, value in fields.items() if col != "assignee_id"}
    columns = [*values, "created_by"]
    placeholders = ", ".join(f"${i}" for i in range(1, len(columns) + 1))
    async with _query("create_part", "Failed to create part") as conn:
        async with conn.transaction():
            part_id = await conn.fetchval(
                f"INSERT INTO parts ({', '.join(columns)}) VALUES ({placeholders}) RETURNING id",
                *values.values(),
                created_by,
            )
            if fields.get("assignee_id"):
                await _hand_over(conn, part_id, {"assignee_id": None}, fields["assignee_id"], created_by)
    return await get_part(part_id)


async def update_part(part_id, fields: dict, actor_id: str | None = None):
    """Apply a partial edit. Returns the joined row and the `Handover` if the
    owner changed (else None), or None if there is no such part.

    `updated_at` only moves if a value actually changes. A new `assignee_id`
    stops being a contributor; a null one releases the part, so the earliest
    contributor takes over.

    :param fields: Column -> new value, restricted to `_UPDATABLE_COLUMNS`.
    :param actor_id: Who is editing, for the handoff history.
    :raises PartArchivedError: If the part is archived.
    :raises DuplicatePartNumberError: If the number is taken this season.
    """
    if not fields:
        raise ValueError("update_part requires at least one field to set")
    unknown = set(fields) - _UPDATABLE_COLUMNS
    if unknown:
        raise ValueError(f"update_part got unknown column(s): {sorted(unknown)}")

    columns = {col: value for col, value in fields.items() if col != "assignee_id"}
    assignments = ", ".join(f"{col} = ${i}" for i, col in enumerate(columns, start=2))
    differs = " OR ".join(f"{col} IS DISTINCT FROM ${i}" for i, col in enumerate(columns, start=2))
    query = (
        f"UPDATE parts SET {assignments}, "
        f"updated_at = CASE WHEN {differs} THEN now() ELSE updated_at END "
        "WHERE id = $1 AND archived_at IS NULL RETURNING id"
    )
    handover = None
    async with _query("update_part", "Failed to update part") as conn:
        async with conn.transaction():
            part = await _lock_part(conn, part_id)
            if part is None:
                return None
            if columns:
                await conn.fetchval(query, part_id, *columns.values())
            if "assignee_id" in fields:
                if fields["assignee_id"] is None:
                    handover = await _release_assignee(conn, part_id, part, actor_id)
                else:
                    handover = await _hand_over(conn, part_id, part, fields["assignee_id"], actor_id)
    return await get_part(part_id), handover


async def _lock_part(conn, part_id):
    """Lock a part for the rest of the transaction, so that changes to who is on
    it take turns. Returns None if there is no such part.

    :raises PartArchivedError: If the part is archived.
    """
    part = await conn.fetchrow(
        "SELECT assignee_id, archived_at, stage FROM parts WHERE id = $1 FOR NO KEY UPDATE", part_id,
    )
    if part is not None and part["archived_at"] is not None:
        raise PartArchivedError
    return part


async def _visible(conn, user_id: str | None) -> str | None:
    """An owner as everyone sees them: a banned one counts as nobody."""
    if user_id is None or await conn.fetchval("SELECT banned_at IS NOT NULL FROM users WHERE id = $1", user_id):
        return None
    return user_id


async def _drop_contributor(conn, part_id, user_id: str) -> None:
    await conn.execute("DELETE FROM part_contributors WHERE part_id = $1 AND user_id = $2", part_id, user_id)


async def _hand_over(conn, part_id, part, to_user: str | None, by_user: str | None,
                     note: str | None = None) -> Handover | None:
    """The one place a part's owner changes, and where its history is written.

    `part` is the row as locked by this transaction. The new owner stops being a
    contributor. Nothing happens if `to_user` already owns the part.
    """
    from_user = part["assignee_id"]
    if from_user == to_user:
        return None
    previous = await _visible(conn, from_user)
    await conn.execute("UPDATE parts SET assignee_id = $2, updated_at = now() WHERE id = $1", part_id, to_user)
    if to_user is not None:
        await _drop_contributor(conn, part_id, to_user)
    await conn.execute(
        "INSERT INTO part_handoffs (part_id, from_user, to_user, by_user, note) VALUES ($1, $2, $3, $4, $5)",
        part_id, from_user, to_user, by_user, note,
    )
    return Handover(previous)


async def _successor(conn, part_id) -> str | None:
    """The earliest contributor who may still be on a part: someone banned or
    moved to another role since joining is passed over."""
    rows = await conn.fetch(
        """
        SELECT c.user_id, u.role, u.approved_by, u.onboarding_complete, u.banned_at
        FROM part_contributors c
        JOIN users u ON u.id = c.user_id
        WHERE c.part_id = $1
        ORDER BY c.added_at ASC, c.user_id
        """,
        part_id,
    )
    return next((r["user_id"] for r in rows if may_be_on_part(r)), None)


async def _release_assignee(conn, part_id, part, by_user: str | None) -> Handover | None:
    """Take the owner off a locked part, promoting a contributor if one may own it."""
    if part["assignee_id"] is None:
        return None
    return await _hand_over(conn, part_id, part, await _successor(conn, part_id), by_user)


async def claim_part(part_id, user_id: str) -> asyncpg.Record | None:
    """Make `user_id` the owner of a part nobody owns. Returns the joined row,
    or None if there is no such part. The stage is left alone.

    :raises PartArchivedError: If the part is archived.
    :raises PartInstalledError: If it is installed.
    :raises PartAssignedError: If someone owns it, including one who claimed it first.
    """
    async with _query("claim_part", "Failed to claim part") as conn:
        async with conn.transaction():
            part = await _lock_part(conn, part_id)
            if part is None:
                return None
            if part["stage"] == "installed":
                raise PartInstalledError
            if await _visible(conn, part["assignee_id"]) is not None:
                raise PartAssignedError
            await _hand_over(conn, part_id, part, user_id, user_id)
    return await get_part(part_id)


async def hand_off_part(part_id, actor_id: str, to_user: str | None, expected_assignee_id: str | None,
                        note: str | None, may_move_installed: bool):
    """Give a part to `to_user` (None: to nobody), only if `expected_assignee_id`
    still owns it. Returns the joined row and the `Handover`, or None if there is
    no such part. Who may ask for which hand over is the caller's to check.

    :raises PartArchivedError: If the part is archived.
    :raises PartHandedOnError: If the owner is someone else by now.
    :raises AlreadyAssigneeError: If `to_user` already owns it.
    :raises PartInstalledError: If it is installed and `may_move_installed` is False.
    """
    async with _query("hand_off_part", "Failed to hand over part") as conn:
        async with conn.transaction():
            part = await _lock_part(conn, part_id)
            if part is None:
                return None
            owner = await _visible(conn, part["assignee_id"])
            if owner != expected_assignee_id:
                raise PartHandedOnError
            if owner == to_user:
                raise AlreadyAssigneeError
            if part["stage"] == "installed" and not may_move_installed:
                raise PartInstalledError
            handover = await _hand_over(conn, part_id, part, to_user, actor_id, note)
    return await get_part(part_id), handover


async def list_part_handoffs(part_id) -> list[asyncpg.Record]:
    """Return the part's last 50 changes of owner, newest first. Banned people
    are not named, and what they wrote is hidden, as with task notes."""
    async with _query("list_part_handoffs", "Failed to fetch history") as conn:
        return await conn.fetch(
            """
            SELECT h.id, h.created_at,
                   CASE WHEN b.banned_at IS NULL THEN h.note END AS note,
                   CASE WHEN f.banned_at IS NULL THEN f.display_name END AS from_name,
                   CASE WHEN t.banned_at IS NULL THEN t.display_name END AS to_name,
                   CASE WHEN b.banned_at IS NULL THEN b.display_name END AS by_name
            FROM part_handoffs h
            LEFT JOIN users f ON f.id = h.from_user
            LEFT JOIN users t ON t.id = h.to_user
            LEFT JOIN users b ON b.id = h.by_user
            WHERE h.part_id = $1
            ORDER BY h.created_at DESC, h.id
            LIMIT 50
            """,
            part_id,
        )


async def add_part_contributor(part_id, user_id: str) -> tuple[asyncpg.Record, bool] | None:
    """Add a contributor to an owned part. Returns the joined row and whether
    they are new to it, or None if there is no such part.

    :raises PartArchivedError: If the part is archived.
    :raises PartUnclaimedError: If nobody owns it.
    :raises PartInstalledError: If it is installed.
    :raises AlreadyAssigneeError: If `user_id` is the owner.
    """
    async with _query("add_part_contributor", "Failed to add contributor") as conn:
        async with conn.transaction():
            part = await _lock_part(conn, part_id)
            if part is None:
                return None
            owner = await _visible(conn, part["assignee_id"])
            if owner is None:
                raise PartUnclaimedError
            if part["stage"] == "installed":
                raise PartInstalledError
            if owner == user_id:
                raise AlreadyAssigneeError
            result = await conn.execute(
                "INSERT INTO part_contributors (part_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING",
                part_id,
                user_id,
            )
    return await get_part(part_id), result != "INSERT 0 0"


async def remove_part_contributor(part_id, user_id: str, leaving: bool) -> asyncpg.Record | None:
    """Take a contributor off a part, if they are one. With `leaving` (they are
    removing themselves) an owner is released too, and the earliest contributor
    takes over. Returns the joined row, or None if there is no such part.

    :raises PartArchivedError: If the part is archived.
    """
    async with _query("remove_part_contributor", "Failed to remove contributor") as conn:
        async with conn.transaction():
            part = await _lock_part(conn, part_id)
            if part is None:
                return None
            # Read under the lock: they may have just been promoted to owner.
            if leaving and part["assignee_id"] == user_id:
                await _release_assignee(conn, part_id, part, user_id)
            else:
                await _drop_contributor(conn, part_id, user_id)
    return await get_part(part_id)


async def progress_part(part_id, expected_stage: str, stage: str | None, qty_made: int | None,
                        actor_id: str, take_over: bool = False):
    """Move a part's stage and/or quantity made, only if it is still at
    `expected_stage`. Returns the joined row and the `Handover` if the owner
    changed (else None), or None if there is no such part.

    The part is locked, so two people acting on the same stage can't both
    succeed. Moving to `made` raises the quantity made to at least the quantity
    needed. Moving to `making` makes `actor_id` the owner if nobody is, or if
    they asked to `take_over`.

    :raises PartArchivedError: If the part is archived.
    :raises StaleStageError: If it is no longer at `expected_stage`.
    """
    new_stage = "COALESCE($3::text, stage)"
    new_qty = (
        "CASE WHEN $3::text = 'made' AND stage <> 'made' "
        "THEN GREATEST(COALESCE($4::int, qty_made), qty_needed) "
        "ELSE COALESCE($4::int, qty_made) END"
    )
    handover = None
    async with _query("progress_part", "Failed to update part") as conn:
        async with conn.transaction():
            part = await _lock_part(conn, part_id)
            if part is None:
                return None
            if part["stage"] != expected_stage:
                raise StaleStageError
            await conn.execute(
                f"""
                UPDATE parts
                SET stage = {new_stage},
                    qty_made = {new_qty},
                    updated_at = CASE WHEN ({new_stage}) <> stage OR ({new_qty}) <> qty_made
                                      THEN now() ELSE updated_at END
                WHERE id = $1 AND stage = $2 AND archived_at IS NULL
                """,
                part_id,
                expected_stage,
                stage,
                qty_made,
            )
            if stage == "making" and expected_stage != "making":
                if take_over or await _visible(conn, part["assignee_id"]) is None:
                    handover = await _hand_over(conn, part_id, part, actor_id, actor_id)
    return await get_part(part_id), handover


async def set_part_archived(part_id, archived: bool) -> asyncpg.Record | None:
    """Archive or restore a part; repeating either changes nothing. Returns the
    joined row, or None if there is no such part.

    :raises DuplicatePartNumberError: If restoring would reuse a live number.
    """
    if archived:
        query = (
            "UPDATE parts SET archived_at = now(), updated_at = now() "
            "WHERE id = $1 AND archived_at IS NULL"
        )
    else:
        query = (
            "UPDATE parts SET archived_at = NULL, updated_at = now() "
            "WHERE id = $1 AND archived_at IS NOT NULL"
        )
    async with _query("set_part_archived", "Failed to update part") as conn:
        await conn.execute(query, part_id)
    return await get_part(part_id)


async def list_task_parts(task_id) -> list[asyncpg.Record]:
    """Return the task's live parts, oldest link first."""
    async with _query("list_task_parts", "Failed to fetch parts") as conn:
        return await conn.fetch(
            _SELECT_PART
            + " JOIN task_parts tp ON tp.part_id = p.id"
            + " WHERE tp.task_id = $1 AND p.archived_at IS NULL ORDER BY tp.added_at ASC, p.id",
            task_id,
        )


async def insert_task_parts(conn, task_id, part_ids: list, added_by: str) -> int:
    """Link `part_ids` (no duplicates) to a task inside the caller's transaction,
    returning how many links are new.

    The part rows stay share-locked until that transaction ends, so none can be
    archived between the check and the insert.

    :raises PartLinkError: If any id is unknown or archived; nothing is linked.
    """
    rows = await conn.fetch(
        "SELECT id, archived_at FROM parts WHERE id = ANY($1::uuid[]) ORDER BY id FOR SHARE", part_ids,
    )
    if len(rows) != len(part_ids):
        raise PartLinkError("unknown")
    if any(r["archived_at"] is not None for r in rows):
        raise PartLinkError("archived")
    # One transaction has one now(), so the position keeps "oldest link first"
    # in the order the ids were given.
    result = await conn.execute(
        """
        INSERT INTO task_parts (task_id, part_id, added_by, added_at)
        SELECT $1, u.part_id, $3, now() + u.position * interval '1 microsecond'
        FROM unnest($2::uuid[]) WITH ORDINALITY AS u(part_id, position)
        ON CONFLICT DO NOTHING
        """,
        task_id,
        part_ids,
        added_by,
    )
    return int(result.split()[-1])


async def link_task_parts(task_id, part_ids: list, added_by: str) -> bool:
    """Link parts to a task, all or none. Returns False if the task is gone.

    :raises PartLinkError: If any id is unknown or archived.
    """
    async with _query("link_task_parts", "Failed to link parts") as conn:
        async with conn.transaction():
            if await conn.fetchval("SELECT id FROM tasks WHERE id = $1 FOR UPDATE", task_id) is None:
                return False
            if await insert_task_parts(conn, task_id, part_ids, added_by):
                await conn.execute("UPDATE tasks SET updated_at = now() WHERE id = $1", task_id)
    return True


async def unlink_task_part(task_id, part_id) -> None:
    """Remove a link if there is one; the part itself is kept."""
    async with _query("unlink_task_part", "Failed to unlink part") as conn:
        async with conn.transaction():
            # Task first, then the link, the same order as linking and deleting a
            # task; the other way round the two deadlock.
            await conn.execute("SELECT id FROM tasks WHERE id = $1 FOR UPDATE", task_id)
            result = await conn.execute(
                "DELETE FROM task_parts WHERE task_id = $1 AND part_id = $2", task_id, part_id,
            )
            if result != "DELETE 0":
                await conn.execute("UPDATE tasks SET updated_at = now() WHERE id = $1", task_id)


__all__ = [
    "PartError",
    "DuplicatePartNumberError",
    "PartArchivedError",
    "StaleStageError",
    "PartLinkError",
    "PartInstalledError",
    "PartAssignedError",
    "PartUnclaimedError",
    "AlreadyAssigneeError",
    "PartHandedOnError",
    "Handover",
    "hand_off_part",
    "list_part_handoffs",
    "list_parts",
    "get_part",
    "list_part_tasks",
    "find_part_subsystem",
    "create_part",
    "update_part",
    "progress_part",
    "set_part_archived",
    "claim_part",
    "add_part_contributor",
    "remove_part_contributor",
    "list_task_parts",
    "link_task_parts",
    "unlink_task_part",
]
