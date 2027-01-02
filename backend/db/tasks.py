import asyncpg
import logging
from fastapi import HTTPException
from .connection import DB_NAME, db_connection
from .parts import PartLinkError, insert_task_parts

logger = logging.getLogger(__name__)

# Shared join backing both list_tasks() and get_task() -- every reader needs the
# same four display names (assignee/creator/finisher/reviewer), plus the profile
# pictures of the people the board draws avatars for (assignee, contributors),
# so there is one canonical joined shape rather than a raw variant and a joined
# variant that could drift apart. A picture is NULL when its owner hid it from
# others (users.hide_picture); endpoints.tasks puts the viewer's own back.
#
# A banned member disappears from every task while banned, without changing the
# stored row, so unbanning brings them back: their id and name read as NULL
# wherever they appear, so a task they had claimed reads as unclaimed (and a
# `doing` one as `todo`), anyone can claim it (see claim_task), and their
# contributions and notes don't show or count. The columns are listed rather
# than `t.*` so those masks replace the stored values.
_SELECT_TASK = """
    SELECT t.id, t.title, t.area, t.bucket, t.priority,
           CASE WHEN a.banned_at IS NOT NULL AND t.status = 'doing' THEN 'todo' ELSE t.status END AS status,
           CASE WHEN a.banned_at IS NULL THEN t.assignee_id END AS assignee_id,
           t.due_date,
           CASE WHEN c.banned_at IS NULL THEN t.created_by END AS created_by,
           CASE WHEN f.banned_at IS NULL THEN t.finished_by END AS finished_by,
           CASE WHEN r.banned_at IS NULL THEN t.reviewed_by END AS reviewed_by,
           t.event_key, t.uses_parts, t.created_at, t.updated_at,
           CASE WHEN a.banned_at IS NULL THEN a.display_name END AS assignee_name,
           CASE WHEN a.banned_at IS NULL AND NOT a.hide_picture THEN a.picture END AS assignee_picture,
           CASE WHEN c.banned_at IS NULL THEN c.display_name END AS created_by_name,
           CASE WHEN f.banned_at IS NULL THEN f.display_name END AS finished_by_name,
           CASE WHEN r.banned_at IS NULL THEN r.display_name END AS reviewed_by_name,
           COALESCE(
               (SELECT json_agg(json_build_object(
                           'id', u.id, 'display_name', u.display_name,
                           'picture', CASE WHEN u.hide_picture THEN NULL ELSE u.picture END
                       ) ORDER BY tc.added_at)
                FROM task_contributors tc
                JOIN users u ON u.id = tc.user_id
                WHERE tc.task_id = t.id AND u.banned_at IS NULL),
               '[]'::json
           ) AS contributors,
           (SELECT count(*) FROM task_notes n
            LEFT JOIN users nu ON nu.id = n.author_id
            WHERE n.task_id = t.id AND nu.banned_at IS NULL) AS note_count,
           (SELECT count(*) FROM task_parts tp JOIN parts p ON p.id = tp.part_id
            WHERE tp.task_id = t.id AND p.archived_at IS NULL) AS part_count,
           (SELECT count(*) FROM task_parts tp JOIN parts p ON p.id = tp.part_id
            WHERE tp.task_id = t.id AND p.archived_at IS NULL
              AND p.stage IN ('made', 'installed')) AS parts_made_count
    FROM tasks t
    LEFT JOIN users a ON a.id = t.assignee_id
    LEFT JOIN users c ON c.id = t.created_by
    LEFT JOIN users f ON f.id = t.finished_by
    LEFT JOIN users r ON r.id = t.reviewed_by
"""

# Shared join backing the task-notes reads -- mirrors _SELECT_TASK's pattern of
# one canonical joined shape rather than a raw variant and a joined variant
# that could drift apart. `author_id` is ON DELETE SET NULL, so a note from a
# deleted user still reads back (with a null author_name) instead of vanishing.
_SELECT_NOTE = """
    SELECT n.*,
           u.display_name AS author_name,
           CASE WHEN u.hide_picture THEN NULL ELSE u.picture END AS author_picture
    FROM task_notes n
    LEFT JOIN users u ON u.id = n.author_id
"""

# Columns update_task() is ever allowed to touch. Defensive whitelist so a bug
# building the `fields` dict upstream fails loudly instead of interpolating an
# arbitrary column name into SQL.
_UPDATABLE_COLUMNS = {
    "title",
    "area",
    "bucket",
    "priority",
    "status",
    "assignee_id",
    "due_date",
    "finished_by",
    "reviewed_by",
    "event_key",
    "uses_parts",
}


class PartsStillLinkedError(Exception):
    """A task can't drop its Parts section while live parts are linked to it."""


async def list_tasks(event_key: str | None = None) -> list[asyncpg.Record]:
    """Return every task (or only those linked to `event_key`), newest first,
    with assignee/creator/finisher/reviewer names joined in."""
    async with db_connection(DB_NAME) as conn:
        try:
            if event_key is not None:
                return await conn.fetch(_SELECT_TASK + " WHERE t.event_key = $1 ORDER BY t.created_at DESC", event_key)
            return await conn.fetch(_SELECT_TASK + " ORDER BY t.created_at DESC")
        except Exception as e:
            logger.error("list_tasks failed: %s", e)
            raise HTTPException(status_code=500, detail="Failed to fetch tasks")


async def get_task(task_id: str) -> asyncpg.Record | None:
    """Return one task by id with the same joined names as list_tasks(), or None."""
    async with db_connection(DB_NAME) as conn:
        try:
            return await conn.fetchrow(_SELECT_TASK + " WHERE t.id = $1", task_id)
        except Exception as e:
            logger.error("get_task failed: %s", e)
            raise HTTPException(status_code=500, detail="Failed to fetch task")


async def list_task_people() -> list[asyncpg.Record]:
    """Return id/display_name/role/approved_by for every onboarded, non-banned user.

    Backs `GET /tasks/people`, which any authenticated user may call and which
    must expose only names -- never email (contrast `db.list_all_users`, which
    is leads-only and does return email). `role` and `approved_by` are included
    only so the caller can apply the same "pending approval" rule
    `core.account_state` uses (a role that doesn't require approval is eligible
    even with a null `approved_by`); the endpoint strips both before returning
    the `Person` shape.
    """
    async with db_connection(DB_NAME) as conn:
        try:
            return await conn.fetch(
                """
                SELECT id, display_name, role, approved_by
                FROM users
                WHERE onboarding_complete = true
                  AND banned_at IS NULL
                ORDER BY display_name ASC
                """
            )
        except Exception as e:
            logger.error("list_task_people failed: %s", e)
            raise HTTPException(status_code=500, detail="Failed to fetch people")


async def find_task_area(area: str, exclude_task_id: str | None = None) -> str | None:
    """Return the stored spelling of an existing area matching `area`
    case-insensitively, or None. `exclude_task_id` skips one task, so a task
    that is the only one in its area can still have that area's casing fixed.
    """
    async with db_connection(DB_NAME) as conn:
        try:
            return await conn.fetchval(
                """
                SELECT area FROM tasks
                WHERE lower(area) = lower($1)
                  AND ($2::uuid IS NULL OR id <> $2::uuid)
                ORDER BY created_at ASC
                LIMIT 1
                """,
                area,
                exclude_task_id,
            )
        except Exception as e:
            logger.error("find_task_area failed: %s", e)
            raise HTTPException(status_code=500, detail="Failed to look up area")


async def create_task(
    title: str,
    area: str,
    bucket: str,
    priority: str,
    due_date,
    assignee_id: str | None,
    created_by: str,
    event_key: str | None = None,
    part_ids: list | None = None,
    uses_parts: bool = False,
) -> asyncpg.Record:
    """Insert a new task and return it in the joined shape callers expect.

    Status always starts at the column default (`todo`) -- creation never takes
    a status, matching the contract (only PATCH/claim/review move it). The task
    and its part links are one transaction: a bad part id creates nothing.

    :raises PartLinkError: If any of `part_ids` is unknown or archived.
    """
    async with db_connection(DB_NAME) as conn:
        try:
            async with conn.transaction():
                row = await conn.fetchrow(
                    """
                    INSERT INTO tasks (title, area, bucket, priority, due_date, assignee_id, created_by, event_key,
                                       uses_parts)
                    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
                    RETURNING id
                    """,
                    title,
                    area,
                    bucket,
                    priority,
                    due_date,
                    assignee_id,
                    created_by,
                    event_key,
                    uses_parts or bool(part_ids),
                )
                if part_ids:
                    await insert_task_parts(conn, row["id"], part_ids, created_by)
        except PartLinkError:
            raise
        except Exception as e:
            logger.error("create_task failed: %s", e)
            raise HTTPException(status_code=500, detail="Failed to create task")
    return await get_task(row["id"])


async def update_task(task_id: str, fields: dict) -> asyncpg.Record | None:
    """Apply a partial update to one task and return the joined row, or None if missing.

    `fields` is a column -> new value map for any subset of `_UPDATABLE_COLUMNS`,
    built by the endpoint from the PATCH body plus whatever the review/reopen
    state-transition rules derive alongside it (e.g. clearing `finished_by` when
    reopening to `todo`/`doing`). Built dynamically since a PATCH only touches
    the columns the caller actually named. Always bumps `updated_at`, matching
    the "every mutation bumps updated_at" rule. Raises `ValueError` if `fields`
    is empty or names a column outside the whitelist -- callers should treat an
    empty `fields` dict as a no-op *before* calling this, not rely on it here.

    :param task_id: The task to update.
    :param fields: Column -> new value, restricted to `_UPDATABLE_COLUMNS`.
    :returns: The updated, joined task row, or `None` if `task_id` doesn't exist.
    :raises PartsStillLinkedError: If `uses_parts` is being turned off while
        live parts are linked.
    """
    if not fields:
        raise ValueError("update_task requires at least one field to set")
    unknown = set(fields) - _UPDATABLE_COLUMNS
    if unknown:
        raise ValueError(f"update_task got unknown column(s): {sorted(unknown)}")

    set_clauses = []
    params: list = []
    for col, val in fields.items():
        params.append(val)
        set_clauses.append(f"{col} = ${len(params)}")
    params.append(task_id)

    query = f"UPDATE tasks SET {', '.join(set_clauses)}, updated_at = now() WHERE id = ${len(params)} RETURNING id"
    async with db_connection(DB_NAME) as conn:
        try:
            if fields.get("uses_parts") is False:
                async with conn.transaction():
                    # Linking locks the task too, so none can land between the check and the write.
                    await conn.execute("SELECT id FROM tasks WHERE id = $1 FOR UPDATE", task_id)
                    if await conn.fetchval(
                        """
                        SELECT 1 FROM task_parts tp JOIN parts p ON p.id = tp.part_id
                        WHERE tp.task_id = $1 AND p.archived_at IS NULL LIMIT 1
                        """,
                        task_id,
                    ):
                        raise PartsStillLinkedError
                    row = await conn.fetchrow(query, *params)
            else:
                row = await conn.fetchrow(query, *params)
        except PartsStillLinkedError:
            raise
        except Exception as e:
            logger.error("update_task failed: %s", e)
            raise HTTPException(status_code=500, detail="Failed to update task")
    if row is None:
        return None
    return await get_task(task_id)


async def claim_task(task_id: str, user_id: str) -> asyncpg.Record | None:
    """Assign `user_id` to an unassigned task, bumping `todo` -> `doing`.

    A task claimed by a member who is now banned counts as unassigned, as it
    reads (see _SELECT_TASK). The guard re-checks at the database level, so
    this is race-safe even though the endpoint already checked the task was
    unassigned before calling -- two simultaneous claims can't both succeed.

    :returns: The updated, joined task row, or `None` if `task_id` doesn't
        exist or was claimed by someone else first (the endpoint disambiguates
        the two via its own pre-check).
    """
    async with db_connection(DB_NAME) as conn:
        try:
            row = await conn.fetchrow(
                """
                UPDATE tasks
                SET assignee_id = $2,
                    status = CASE WHEN status = 'todo' THEN 'doing' ELSE status END,
                    updated_at = now()
                WHERE id = $1
                  AND (assignee_id IS NULL
                       OR assignee_id IN (SELECT id FROM users WHERE banned_at IS NOT NULL))
                RETURNING id
                """,
                task_id,
                user_id,
            )
        except Exception as e:
            logger.error("claim_task failed: %s", e)
            raise HTTPException(status_code=500, detail="Failed to claim task")
    if row is None:
        return None
    return await get_task(task_id)


async def review_task(task_id: str, reviewer_id: str) -> asyncpg.Record | None:
    """Mark a task reviewed: `review` -> `done`, `reviewed_by` = `reviewer_id`.

    The `WHERE status = 'review'` guard is race-safe at the database level; the
    endpoint still enforces the "not the finisher" rule and the status
    precondition before calling, since those need a friendlier error than a
    silent no-op.

    :returns: The updated, joined task row, or `None` if `task_id` doesn't
        exist or was no longer in `review`.
    """
    async with db_connection(DB_NAME) as conn:
        try:
            row = await conn.fetchrow(
                """
                UPDATE tasks
                SET status = 'done', reviewed_by = $2, updated_at = now()
                WHERE id = $1 AND status = 'review'
                RETURNING id
                """,
                task_id,
                reviewer_id,
            )
        except Exception as e:
            logger.error("review_task failed: %s", e)
            raise HTTPException(status_code=500, detail="Failed to review task")
    if row is None:
        return None
    return await get_task(task_id)


async def unreview_task(task_id: str) -> asyncpg.Record | None:
    """Reopen a done task for re-review: `done` -> `review`, `reviewed_by` cleared.

    `finished_by` is deliberately left untouched -- unlike reopening all the way
    to `todo`/`doing`, unreviewing does not erase who originally finished the
    task, since the review endpoint's "not the finisher" rule still needs it.

    :returns: The updated, joined task row, or `None` if `task_id` doesn't
        exist or wasn't `done`.
    """
    async with db_connection(DB_NAME) as conn:
        try:
            row = await conn.fetchrow(
                """
                UPDATE tasks
                SET status = 'review', reviewed_by = NULL, updated_at = now()
                WHERE id = $1 AND status = 'done'
                RETURNING id
                """,
                task_id,
            )
        except Exception as e:
            logger.error("unreview_task failed: %s", e)
            raise HTTPException(status_code=500, detail="Failed to unreview task")
    if row is None:
        return None
    return await get_task(task_id)


async def add_contributor(task_id: str, user_id: str) -> asyncpg.Record | None:
    """Add `user_id` as a contributor on `task_id`. Idempotent -- adding someone
    who is already a contributor is a no-op, not an error.

    :returns: The updated, joined task row, or `None` if `task_id` doesn't exist.
    """
    async with db_connection(DB_NAME) as conn:
        try:
            await conn.execute(
                """
                INSERT INTO task_contributors (task_id, user_id)
                VALUES ($1, $2)
                ON CONFLICT DO NOTHING
                """,
                task_id,
                user_id,
            )
        except Exception as e:
            logger.error("add_contributor failed: %s", e)
            raise HTTPException(status_code=500, detail="Failed to add contributor")
    return await get_task(task_id)


async def remove_contributor(task_id: str, user_id: str) -> asyncpg.Record | None:
    """Remove `user_id` from `task_id`'s contributor list, if present.

    :returns: The updated, joined task row, or `None` if `task_id` doesn't exist.
    """
    async with db_connection(DB_NAME) as conn:
        try:
            await conn.execute(
                "DELETE FROM task_contributors WHERE task_id = $1 AND user_id = $2",
                task_id,
                user_id,
            )
        except Exception as e:
            logger.error("remove_contributor failed: %s", e)
            raise HTTPException(status_code=500, detail="Failed to remove contributor")
    return await get_task(task_id)


async def release_assignee(task_id: str) -> asyncpg.Record | None:
    """Clear a task's assignee, promoting the earliest contributor if there is one.

    Locks the task row for the duration of the transaction so a concurrent
    contributor add/remove can't race the promotion decision. If a contributor
    exists, the earliest one (by `added_at`) becomes the new assignee and their
    contributor row is deleted; `status` is left untouched. Otherwise the task
    goes fully unassigned and, per the "no assignee means To do" rule, `doing`
    drops back to `todo` -- `review` and `done` are unaffected since they no
    longer depend on having an assignee.

    :returns: The updated, joined task row, or `None` if `task_id` doesn't exist.
    """
    async with db_connection(DB_NAME) as conn:
        try:
            async with conn.transaction():
                locked = await conn.fetchval("SELECT id FROM tasks WHERE id = $1 FOR UPDATE", task_id)
                if locked is None:
                    return None

                contributor = await conn.fetchrow(
                    """
                    SELECT user_id FROM task_contributors
                    WHERE task_id = $1
                    ORDER BY added_at ASC
                    LIMIT 1
                    """,
                    task_id,
                )

                if contributor is not None:
                    await conn.execute(
                        "UPDATE tasks SET assignee_id = $2, updated_at = now() WHERE id = $1",
                        task_id,
                        contributor["user_id"],
                    )
                    await conn.execute(
                        "DELETE FROM task_contributors WHERE task_id = $1 AND user_id = $2",
                        task_id,
                        contributor["user_id"],
                    )
                else:
                    await conn.execute(
                        """
                        UPDATE tasks
                        SET assignee_id = NULL,
                            status = CASE WHEN status = 'doing' THEN 'todo' ELSE status END,
                            updated_at = now()
                        WHERE id = $1
                        """,
                        task_id,
                    )
        except Exception as e:
            logger.error("release_assignee failed: %s", e)
            raise HTTPException(status_code=500, detail="Failed to release assignee")
    return await get_task(task_id)


async def list_task_notes(task_id: str) -> list[asyncpg.Record]:
    """Return every note on `task_id`, oldest first, with the author's display name joined in."""
    async with db_connection(DB_NAME) as conn:
        try:
            # A banned member's notes are hidden while they're banned (see _SELECT_TASK).
            return await conn.fetch(
                _SELECT_NOTE + " WHERE n.task_id = $1 AND u.banned_at IS NULL ORDER BY n.created_at ASC", task_id,
            )
        except Exception as e:
            logger.error("list_task_notes failed: %s", e)
            raise HTTPException(status_code=500, detail="Failed to fetch notes")


async def get_task_note(note_id: str) -> asyncpg.Record | None:
    """Return one note by id with the same joined author name as list_task_notes(), or None."""
    async with db_connection(DB_NAME) as conn:
        try:
            return await conn.fetchrow(_SELECT_NOTE + " WHERE n.id = $1", note_id)
        except Exception as e:
            logger.error("get_task_note failed: %s", e)
            raise HTTPException(status_code=500, detail="Failed to fetch note")


async def create_task_note(task_id: str, author_id: str, body: str) -> asyncpg.Record:
    """Insert a new note on `task_id` and return it in the joined shape callers expect."""
    async with db_connection(DB_NAME) as conn:
        try:
            row = await conn.fetchrow(
                """
                INSERT INTO task_notes (task_id, author_id, body)
                VALUES ($1, $2, $3)
                RETURNING id
                """,
                task_id,
                author_id,
                body,
            )
        except Exception as e:
            logger.error("create_task_note failed: %s", e)
            raise HTTPException(status_code=500, detail="Failed to create note")
    return await get_task_note(row["id"])


async def delete_task_note(note_id: str) -> bool:
    """Delete a note. Returns whether a row was actually removed."""
    async with db_connection(DB_NAME) as conn:
        try:
            result = await conn.execute("DELETE FROM task_notes WHERE id = $1", note_id)
        except Exception as e:
            logger.error("delete_task_note failed: %s", e)
            raise HTTPException(status_code=500, detail="Failed to delete note")
    return result == "DELETE 1"


async def delete_task(task_id: str) -> bool:
    """Delete a task. Returns whether a row was actually removed."""
    async with db_connection(DB_NAME) as conn:
        try:
            result = await conn.execute("DELETE FROM tasks WHERE id = $1", task_id)
        except Exception as e:
            logger.error("delete_task failed: %s", e)
            raise HTTPException(status_code=500, detail="Failed to delete task")
    return result == "DELETE 1"


__all__ = [
    "PartsStillLinkedError",
    "list_tasks",
    "get_task",
    "list_task_people",
    "find_task_area",
    "create_task",
    "update_task",
    "claim_task",
    "review_task",
    "unreview_task",
    "delete_task",
    "add_contributor",
    "remove_contributor",
    "release_assignee",
    "list_task_notes",
    "get_task_note",
    "create_task_note",
    "delete_task_note",
]
