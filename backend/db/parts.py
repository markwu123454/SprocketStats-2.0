"""Queries for parts and their links to tasks.

Expected outcomes the caller has to turn into a response (a taken part number,
an archived part, a stale stage, a bad link) are raised as `PartError`
subclasses; anything else is logged and becomes a 500, like db.tasks.
"""

import logging
from contextlib import asynccontextmanager

import asyncpg
from fastapi import HTTPException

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


class PartLinkError(PartError):
    """Parts can't be linked; `reason` is "unknown" or "archived"."""

    def __init__(self, reason: str):
        super().__init__(reason)
        self.reason = reason


# A banned member's name and id read as NULL without changing the stored row,
# as on tasks (see db.tasks._SELECT_TASK).
_SELECT_PART = """
    SELECT p.id, p.part_number, p.name, p.season, p.subsystem, p.material, p.process, p.notes,
           p.qty_needed, p.qty_made, p.stage, p.source,
           CASE WHEN c.banned_at IS NULL THEN p.created_by END AS created_by,
           p.archived_at, p.created_at, p.updated_at,
           CASE WHEN c.banned_at IS NULL THEN c.display_name END AS created_by_name,
           (SELECT count(*) FROM task_parts l WHERE l.part_id = p.id) AS task_count,
           d.id AS drawing_id, d.filename AS drawing_filename, d.created_at AS drawing_created_at
    FROM parts p
    LEFT JOIN users c ON c.id = p.created_by
    -- The drawing: the main PDF (see db.part_files).
    LEFT JOIN LATERAL (
        SELECT f.id, f.filename, f.created_at FROM part_files f
        WHERE f.part_id = p.id AND f.kind = 'pdf' AND f.confirmed_at IS NOT NULL
        ORDER BY f.main_at DESC, f.id DESC
        LIMIT 1
    ) d ON true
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
    columns = [*fields, "created_by"]
    placeholders = ", ".join(f"${i}" for i in range(1, len(columns) + 1))
    async with _query("create_part", "Failed to create part") as conn:
        part_id = await conn.fetchval(
            f"INSERT INTO parts ({', '.join(columns)}) VALUES ({placeholders}) RETURNING id",
            *fields.values(),
            created_by,
        )
    return await get_part(part_id)


async def _explain_no_match(part_id) -> asyncpg.Record | None:
    """Why a guarded update matched nothing: None if there is no such part,
    `PartArchivedError` if it's archived, else the row as it stands."""
    row = await get_part(part_id)
    if row is not None and row["archived_at"] is not None:
        raise PartArchivedError
    return row


async def update_part(part_id, fields: dict) -> asyncpg.Record | None:
    """Apply a partial edit and return the joined row, or None if missing.

    `updated_at` only moves if a value actually changes.

    :param fields: Column -> new value, restricted to `_UPDATABLE_COLUMNS`.
    :raises PartArchivedError: If the part is archived.
    :raises DuplicatePartNumberError: If the number is taken this season.
    """
    if not fields:
        raise ValueError("update_part requires at least one field to set")
    unknown = set(fields) - _UPDATABLE_COLUMNS
    if unknown:
        raise ValueError(f"update_part got unknown column(s): {sorted(unknown)}")

    assignments = [f"{col} = ${i}" for i, col in enumerate(fields, start=2)]
    differs = " OR ".join(f"{col} IS DISTINCT FROM ${i}" for i, col in enumerate(fields, start=2))
    query = (
        f"UPDATE parts SET {', '.join(assignments)}, "
        f"updated_at = CASE WHEN {differs} THEN now() ELSE updated_at END "
        "WHERE id = $1 AND archived_at IS NULL RETURNING id"
    )
    async with _query("update_part", "Failed to update part") as conn:
        matched = await conn.fetchval(query, part_id, *fields.values())
    if matched is None:
        if await _explain_no_match(part_id) is None:
            return None
        # Only reachable if it was restored between the update and the re-read.
        raise PartArchivedError
    return await get_part(part_id)


async def progress_part(part_id, expected_stage: str, stage: str | None, qty_made: int | None):
    """Move a part's stage and/or quantity made, only if it is still at
    `expected_stage`. Returns the joined row, or None if there is no such part.

    One statement, so two people acting on the same stage can't both succeed.
    Moving to `made` raises the quantity made to at least the quantity needed.

    :raises PartArchivedError: If the part is archived.
    :raises StaleStageError: If it is no longer at `expected_stage`.
    """
    new_stage = "COALESCE($3::text, stage)"
    new_qty = (
        "CASE WHEN $3::text = 'made' AND stage <> 'made' "
        "THEN GREATEST(COALESCE($4::int, qty_made), qty_needed) "
        "ELSE COALESCE($4::int, qty_made) END"
    )
    async with _query("progress_part", "Failed to update part") as conn:
        matched = await conn.fetchval(
            f"""
            UPDATE parts
            SET stage = {new_stage},
                qty_made = {new_qty},
                updated_at = CASE WHEN ({new_stage}) <> stage OR ({new_qty}) <> qty_made
                                  THEN now() ELSE updated_at END
            WHERE id = $1 AND stage = $2 AND archived_at IS NULL
            RETURNING id
            """,
            part_id,
            expected_stage,
            stage,
            qty_made,
        )
    if matched is None:
        if await _explain_no_match(part_id) is None:
            return None
        raise StaleStageError
    return await get_part(part_id)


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
                await conn.execute("UPDATE tasks SET uses_parts = true, updated_at = now() WHERE id = $1", task_id)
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
                # A live part leaving keeps the section, even if it was turned off while the part was archived.
                await conn.execute(
                    """
                    UPDATE tasks SET updated_at = now(), uses_parts = uses_parts
                        OR EXISTS (SELECT 1 FROM parts WHERE id = $2 AND archived_at IS NULL)
                    WHERE id = $1
                    """,
                    task_id,
                    part_id,
                )


__all__ = [
    "PartError",
    "DuplicatePartNumberError",
    "PartArchivedError",
    "StaleStageError",
    "PartLinkError",
    "list_parts",
    "get_part",
    "list_part_tasks",
    "find_part_subsystem",
    "create_part",
    "update_part",
    "progress_part",
    "set_part_archived",
    "list_task_parts",
    "link_task_parts",
    "unlink_task_part",
]
