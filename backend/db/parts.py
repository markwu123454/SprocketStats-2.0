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
# The most of one part that can be needed or made.
MAX_QTY = 100_000


class PartError(Exception):
    """Base for the expected failures below."""


class DuplicatePartNumberError(PartError):
    """Another live part already has this number in this season."""


class PartArchivedError(PartError):
    """The part is archived, so it can't be changed."""


class StaleStageError(PartError):
    """The part is no longer at the stage, or made count, the caller expected."""

    def __init__(self, stage: str | None = None, qty_made: int | None = None):
        super().__init__(stage, qty_made)
        self.stage = stage
        self.qty_made = qty_made


class PartInstalledError(PartError):
    """The part is installed, so it can't be claimed or joined."""


class PartAssignedError(PartError):
    """Someone is already making the part."""


class PartUnclaimedError(PartError):
    """Nobody is making the part, so there is nothing to join."""


class AlreadyHoldsPartError(PartError):
    """The person being added or handed the part already has that place on it."""


class PartHandedOnError(PartError):
    """The designer or maker is no longer who the caller expected."""


class PartLinkError(PartError):
    """Parts can't be linked; `reason` is "unknown" or "archived"."""

    def __init__(self, reason: str):
        super().__init__(reason)
        self.reason = reason


class Handover(NamedTuple):
    """A change of designer or maker. `previous` is who lost the role, None if
    nobody did."""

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
           d.id AS drawing_id, d.filename AS drawing_filename, d.created_at AS drawing_created_at,
           CASE WHEN ds.banned_at IS NULL THEN p.designer_id END AS designer_id,
           CASE WHEN ds.banned_at IS NULL THEN ds.display_name END AS designer_name,
           CASE WHEN ds.banned_at IS NULL AND NOT ds.hide_picture THEN ds.picture END AS designer_picture,
           CASE WHEN mk.banned_at IS NULL THEN p.maker_id END AS maker_id,
           CASE WHEN mk.banned_at IS NULL THEN mk.display_name END AS maker_name,
           CASE WHEN mk.banned_at IS NULL AND NOT mk.hide_picture THEN mk.picture END AS maker_picture,
           (SELECT count(*) FROM part_notes n
            LEFT JOIN users nu ON nu.id = n.author_id
            WHERE n.part_id = p.id AND nu.banned_at IS NULL) AS note_count,
           (SELECT n.id FROM part_notes n
            LEFT JOIN users nu ON nu.id = n.author_id
            WHERE n.part_id = p.id AND nu.banned_at IS NULL
            ORDER BY n.created_at DESC, n.id DESC LIMIT 1) AS last_note_id,
           (SELECT count(*) FROM part_notes n
            LEFT JOIN users nu ON nu.id = n.author_id
            WHERE n.part_id = p.id AND n.is_problem AND n.resolved_at IS NULL
              AND nu.banned_at IS NULL) AS problem_count,
           -- When the shop needs it: the soonest of its unfinished tasks.
           (SELECT min(t.due_date) FROM task_parts l JOIN tasks t ON t.id = l.task_id
            WHERE l.part_id = p.id AND t.status <> 'done') AS due_date,
           COALESCE(
               (SELECT json_agg(json_build_object(
                           'id', u.id, 'display_name', u.display_name,
                           'picture', CASE WHEN u.hide_picture THEN NULL ELSE u.picture END
                       ) ORDER BY pc.added_at, u.id)
                FROM part_contributors pc
                JOIN users u ON u.id = pc.user_id
                WHERE pc.part_id = p.id AND u.banned_at IS NULL),
               '[]'::json
           ) AS contributors,
           s.id AS inventory_id, s.quantity AS inventory_quantity
    FROM parts p
    LEFT JOIN inventory_items s ON s.part_id = p.id AND s.archived_at IS NULL
    LEFT JOIN users c ON c.id = p.created_by
    LEFT JOIN users ds ON ds.id = p.designer_id
    LEFT JOIN users mk ON mk.id = p.maker_id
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
    """Insert a manual part and return it in the joined shape. Whoever adds it is
    its designer until someone says otherwise.

    :param fields: Column -> value, restricted to `_UPDATABLE_COLUMNS`.
    :raises DuplicatePartNumberError: If the number is taken this season.
    """
    unknown = set(fields) - _UPDATABLE_COLUMNS
    if unknown:
        raise ValueError(f"create_part got unknown column(s): {sorted(unknown)}")
    columns = [*fields, "created_by", "designer_id"]
    placeholders = ", ".join(f"${i}" for i in range(1, len(columns) + 1))
    async with _query("create_part", "Failed to create part") as conn:
        part_id = await conn.fetchval(
            f"INSERT INTO parts ({', '.join(columns)}) VALUES ({placeholders}) RETURNING id",
            *fields.values(),
            created_by,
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
    if "qty_needed" in fields:
        # Raising what is needed past what is made puts a made part back in the shop.
        qty = f"${list(fields).index('qty_needed') + 2}"
        assignments.append(
            f"stage = CASE WHEN stage = 'made' AND {qty} > qty_needed AND {qty} > qty_made THEN 'making' ELSE stage END"
        )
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


async def _lock_part(conn, part_id):
    """Lock a part for the rest of the transaction, so that changes to who is on
    it and what is written on it take turns. Returns None if there is no such part.

    :raises PartArchivedError: If the part is archived.
    """
    part = await conn.fetchrow(
        "SELECT id, name, designer_id, maker_id, archived_at, stage, qty_made, qty_needed "
        "FROM parts WHERE id = $1 FOR NO KEY UPDATE",
        part_id,
    )
    if part is not None and part["archived_at"] is not None:
        raise PartArchivedError
    return part


async def _visible(conn, user_id: str | None) -> str | None:
    """A designer or maker as everyone sees them: a banned one counts as nobody."""
    if user_id is None or await conn.fetchval("SELECT banned_at IS NOT NULL FROM users WHERE id = $1", user_id):
        return None
    return user_id


async def _replaced(conn, user_id: str | None) -> str | None:
    """`user_id` if they are still someone a part is pushed to, as when they lose a
    role: a member who can see parts, and so has a switch for it."""
    if user_id is None:
        return None
    person = await conn.fetchrow(
        "SELECT role, approved_by, onboarding_complete, banned_at FROM users WHERE id = $1", user_id,
    )
    return user_id if person is not None and may_be_on_part(person) else None


async def _drop_contributor(conn, part_id, user_id: str) -> None:
    await conn.execute("DELETE FROM part_contributors WHERE part_id = $1 AND user_id = $2", part_id, user_id)


_ROLE_COLUMNS = {"designer": "designer_id", "maker": "maker_id"}


async def _hand_over(conn, part_id, part, role: str, to_user: str | None, by_user: str | None,
                     note: str | None = None) -> Handover | None:
    """The one place a part's designer or maker changes, and where the history of
    both is written.

    `part` is the row as locked by this transaction. A new maker stops being a
    helper. Nothing happens if `to_user` already has the role.
    """
    column = _ROLE_COLUMNS[role]
    from_user = part[column]
    if from_user == to_user:
        return None
    previous = await _replaced(conn, from_user)
    # Not now(): this may have waited for the lock, and updated_at mustn't go backwards.
    await conn.execute(f"UPDATE parts SET {column} = $2, updated_at = clock_timestamp() WHERE id = $1", part_id, to_user)
    if role == "maker" and to_user is not None:
        await _drop_contributor(conn, part_id, to_user)
    await conn.execute(
        "INSERT INTO part_handoffs (part_id, role, from_user, to_user, by_user, note) "
        "VALUES ($1, $2, $3, $4, $5, $6)",
        part_id, role, from_user, to_user, by_user, note,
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


async def claim_part(part_id, user_id: str) -> asyncpg.Record | None:
    """Make `user_id` the maker of a part nobody is making. Returns the joined
    row, or None if there is no such part. The stage is left alone.

    :raises PartArchivedError: If the part is archived.
    :raises PartInstalledError: If it is installed.
    :raises PartAssignedError: If someone is making it, including one who claimed it first.
    """
    async with _query("claim_part", "Failed to claim part") as conn:
        async with conn.transaction():
            part = await _lock_part(conn, part_id)
            if part is None:
                return None
            if part["stage"] == "installed":
                raise PartInstalledError
            if await _visible(conn, part["maker_id"]) is not None:
                raise PartAssignedError
            await _hand_over(conn, part_id, part, "maker", user_id, user_id)
    return await get_part(part_id)


async def hand_off_part(part_id, actor_id: str, role: str, to_user: str | None, expected_user_id: str | None,
                        note: str | None, may_move_installed: bool):
    """Make `to_user` (None: nobody) the part's `role`, only if `expected_user_id`
    still is. Returns the joined row and the `Handover`, or None if there is no
    such part. Who may ask is the caller's to check.

    :raises PartArchivedError: If the part is archived.
    :raises PartHandedOnError: If the role is someone else's by now.
    :raises AlreadyHoldsPartError: If `to_user` already has it.
    :raises PartInstalledError: If it is installed and `may_move_installed` is False.
    """
    async with _query("hand_off_part", "Failed to hand over part") as conn:
        async with conn.transaction():
            part = await _lock_part(conn, part_id)
            if part is None:
                return None
            holder = await _visible(conn, part[_ROLE_COLUMNS[role]])
            if holder != expected_user_id:
                raise PartHandedOnError
            if holder == to_user:
                raise AlreadyHoldsPartError
            if part["stage"] == "installed" and not may_move_installed:
                raise PartInstalledError
            handover = await _hand_over(conn, part_id, part, role, to_user, actor_id, note)
    return await get_part(part_id), handover


async def list_part_handoffs(part_id) -> list[asyncpg.Record]:
    """Return the part's last 50 changes of designer or maker, newest first.
    Banned people are not named, and what they wrote is hidden, as with task notes.
    So `kind` says what happened, from who is stored rather than who is named."""
    async with _query("list_part_handoffs", "Failed to fetch history") as conn:
        return await conn.fetch(
            """
            SELECT h.id, h.role, h.created_at,
                   CASE WHEN h.to_user IS NULL THEN 'free'
                        WHEN h.by_user IS NULL OR h.to_user <> h.by_user THEN 'handed'
                        WHEN h.from_user IS NULL THEN 'claimed'
                        ELSE 'took' END AS kind,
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
    """Add a helper to a part someone is making. Returns the joined row and whether
    they are new to it, or None if there is no such part.

    :raises PartArchivedError: If the part is archived.
    :raises PartUnclaimedError: If nobody is making it.
    :raises PartInstalledError: If it is installed.
    :raises AlreadyHoldsPartError: If `user_id` is the maker.
    """
    async with _query("add_part_contributor", "Failed to add contributor") as conn:
        async with conn.transaction():
            part = await _lock_part(conn, part_id)
            if part is None:
                return None
            maker = await _visible(conn, part["maker_id"])
            if maker is None:
                raise PartUnclaimedError
            if part["stage"] == "installed":
                raise PartInstalledError
            if maker == user_id:
                raise AlreadyHoldsPartError
            result = await conn.execute(
                "INSERT INTO part_contributors (part_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING",
                part_id,
                user_id,
            )
    return await get_part(part_id), result != "INSERT 0 0"


async def remove_part_contributor(part_id, user_id: str, leaving: bool,
                                  may_move_installed: bool) -> asyncpg.Record | None:
    """Take a helper off a part, if they are one. With `leaving` (they are
    removing themselves) a maker gives up the making too, and the earliest helper
    takes over. Returns the joined row, or None if there is no such part.

    :raises PartArchivedError: If the part is archived.
    :raises PartInstalledError: If the maker of an installed part is leaving and
        `may_move_installed` is False.
    """
    async with _query("remove_part_contributor", "Failed to remove contributor") as conn:
        async with conn.transaction():
            part = await _lock_part(conn, part_id)
            if part is None:
                return None
            # Read under the lock: they may have just been promoted to maker.
            if leaving and part["maker_id"] == user_id:
                if part["stage"] == "installed" and not may_move_installed:
                    raise PartInstalledError
                await _hand_over(conn, part_id, part, "maker", await _successor(conn, part_id), user_id)
            else:
                await _drop_contributor(conn, part_id, user_id)
    return await get_part(part_id)


def stage_after_count(stage: str, before: int, after: int, needed: int) -> str | None:
    """The stage a new made count implies, or None to leave it. Design and
    installed are never moved to or from by counting."""
    if after > before and stage in ("ready", "making"):
        if after >= needed:
            return "made"
        return "making" if stage == "ready" else None
    if after < before and stage == "made" and after < needed:
        return "making"
    return None


async def progress_part(part_id, expected_stage: str, stage: str | None, qty_made: int | None,
                        actor_id: str, qty_delta: int | None = None,
                        expected_qty_made: int | None = None) -> asyncpg.Record | None:
    """Move a part's stage and/or quantity made, only if it is still at
    `expected_stage` (and `expected_qty_made`, when given). Returns the joined
    row, or None if there is no such part.

    `qty_delta` instead adds to whatever is made now, so two people counting both
    count, and the stage follows from the result. It is refused only in design.

    The part is locked, so two people acting on the same stage can't both
    succeed. Moving to `made` raises the quantity made to at least the quantity
    needed. Starting it makes `actor_id` the maker if nobody is.

    :raises PartArchivedError: If the part is archived.
    :raises StaleStageError: If it is no longer as expected.
    """
    new_stage = "COALESCE($3::text, stage)"
    new_qty = (
        "CASE WHEN $3::text = 'made' AND stage <> 'made' "
        "THEN GREATEST(COALESCE($4::int, qty_made), qty_needed) "
        "ELSE COALESCE($4::int, qty_made) END"
    )
    async with _query("progress_part", "Failed to update part") as conn:
        async with conn.transaction():
            part = await _lock_part(conn, part_id)
            if part is None:
                return None
            if qty_delta is not None:
                if part["stage"] == "design":
                    raise StaleStageError(part["stage"], part["qty_made"])
                expected_stage = part["stage"]
                qty_made = min(max(part["qty_made"] + qty_delta, 0), MAX_QTY)
                stage = stage_after_count(expected_stage, part["qty_made"], qty_made, part["qty_needed"])
            elif part["stage"] != expected_stage or (
                    expected_qty_made is not None and part["qty_made"] != expected_qty_made):
                raise StaleStageError(part["stage"], part["qty_made"])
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
            # From `made` it is a correction, which says nothing about who makes it.
            if stage == "making" and expected_stage in ("design", "ready"):
                if await _visible(conn, part["maker_id"]) is None:
                    await _hand_over(conn, part_id, part, "maker", actor_id, actor_id)
    return await get_part(part_id)


# As db.tasks._SELECT_NOTE: a deleted author's note stays, with no name.
_SELECT_PART_NOTE = """
    SELECT n.*,
           u.display_name AS author_name,
           CASE WHEN u.hide_picture THEN NULL ELSE u.picture END AS author_picture,
           CASE WHEN r.banned_at IS NULL THEN r.display_name END AS resolved_by_name
    FROM part_notes n
    LEFT JOIN users u ON u.id = n.author_id
    LEFT JOIN users r ON r.id = n.resolved_by
"""


async def list_part_notes(part_id) -> list[asyncpg.Record]:
    """Return the part's notes, oldest first. A banned member's are hidden."""
    async with _query("list_part_notes", "Failed to fetch notes") as conn:
        return await conn.fetch(
            _SELECT_PART_NOTE + " WHERE n.part_id = $1 AND u.banned_at IS NULL ORDER BY n.created_at ASC, n.id",
            part_id,
        )


async def get_part_note(note_id) -> asyncpg.Record | None:
    async with _query("get_part_note", "Failed to fetch note") as conn:
        return await conn.fetchrow(_SELECT_PART_NOTE + " WHERE n.id = $1", note_id)


async def create_part_note(part_id, author_id: str, body: str, is_problem: bool = False):
    """Write a note on a part. Returns the note, the part's id and name, and who
    should hear of it: the designer, the maker and everyone who wrote on the part
    before, once each, without the author or anyone no longer a member who can
    see parts.
    None if there is no such part.

    :raises PartArchivedError: If the part is archived.
    """
    async with _query("create_part_note", "Failed to create note") as conn:
        async with conn.transaction():
            part = await _lock_part(conn, part_id)
            if part is None:
                return None
            note_id = await conn.fetchval(
                "INSERT INTO part_notes (part_id, author_id, body, is_problem) VALUES ($1, $2, $3, $4) RETURNING id",
                part_id, author_id, body, is_problem,
            )
            people = await conn.fetch(
                """
                SELECT id, role, approved_by, onboarding_complete, banned_at FROM users
                WHERE id <> $2 AND id IN (
                    SELECT designer_id FROM parts WHERE id = $1
                    UNION SELECT maker_id FROM parts WHERE id = $1
                    UNION SELECT author_id FROM part_notes WHERE part_id = $1
                )
                ORDER BY id
                """,
                part_id, author_id,
            )
    recipients = [p["id"] for p in people if may_be_on_part(p)]
    return await get_part_note(note_id), {"id": part["id"], "name": part["name"]}, recipients


async def resolve_part_problem(part_id, note_id, actor_id: str, resolved: bool):
    """Mark a problem fixed, or open again; doing either twice changes nothing.
    Returns the note, the part's id and name, and who to tell it is fixed: whoever
    reported it, if that is someone else still a member who can see parts. None if the part
    has no such problem (a banned author's is hidden, so it counts as none).

    :raises PartArchivedError: If the part is archived.
    """
    query = _SELECT_PART_NOTE + " WHERE n.id = $1 AND n.part_id = $2 AND n.is_problem AND u.banned_at IS NULL"
    async with _query("resolve_part_problem", "Failed to update the problem") as conn:
        async with conn.transaction():
            part = await _lock_part(conn, part_id)
            if part is None:
                return None
            note = await conn.fetchrow(query, note_id, part_id)
            if note is None:
                return None
            reporter = None
            if (note["resolved_at"] is not None) != resolved:
                await conn.execute(
                    "UPDATE part_notes SET resolved_at = CASE WHEN $2::boolean THEN now() END, "
                    "resolved_by = $3 WHERE id = $1",
                    note_id, resolved, actor_id if resolved else None,
                )
                if resolved and note["author_id"] != actor_id:
                    reporter = await _replaced(conn, note["author_id"])
                note = await conn.fetchrow(query, note_id, part_id)
    return note, {"id": part["id"], "name": part["name"]}, reporter


async def delete_part_note(part_id, note_id) -> None:
    """Delete a note from a part; one already gone is left at that.

    :raises PartArchivedError: If the part is archived.
    """
    async with _query("delete_part_note", "Failed to delete note") as conn:
        async with conn.transaction():
            await _lock_part(conn, part_id)
            await conn.execute("DELETE FROM part_notes WHERE id = $1 AND part_id = $2", note_id, part_id)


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


async def list_finished_tasks(part_id) -> list[asyncpg.Record]:
    """Return the part's tasks still to send to review whose live parts are all
    made: `id`, `title` and `owner_id`, who is on it or else who created it."""
    async with _query("list_finished_tasks", "Failed to fetch tasks") as conn:
        return await conn.fetch(
            """
            SELECT t.id, t.title, COALESCE(t.assignee_id, t.created_by) AS owner_id
            FROM task_parts l
            JOIN tasks t ON t.id = l.task_id
            WHERE l.part_id = $1 AND t.status IN ('todo', 'doing')
              AND NOT EXISTS (
                  SELECT 1 FROM task_parts o JOIN parts p ON p.id = o.part_id
                  WHERE o.task_id = t.id AND p.archived_at IS NULL AND p.stage NOT IN ('made', 'installed')
              )
            """,
            part_id,
        )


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
    "MAX_QTY",
    "stage_after_count",
    "PartLinkError",
    "PartInstalledError",
    "PartAssignedError",
    "PartUnclaimedError",
    "AlreadyHoldsPartError",
    "PartHandedOnError",
    "Handover",
    "hand_off_part",
    "list_part_handoffs",
    "list_part_notes",
    "get_part_note",
    "create_part_note",
    "delete_part_note",
    "resolve_part_problem",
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
    "list_finished_tasks",
    "link_task_parts",
    "unlink_task_part",
]
