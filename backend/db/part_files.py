"""Queries for the files on a part.

Each kind has one main file: the confirmed one with the newest `main_at`, so
removing it makes the next newest the main one by itself.

Same error pattern as db.parts. Every write locks the part row, then the file,
so they can't deadlock each other, and nothing here touches storage.
"""

import asyncpg

from .parts import PartArchivedError, PartError, _hand_over, _query, _visible


class TooManyFilesError(PartError):
    """The part already holds as many files as allowed."""


# Banned people's names read as NULL, as on parts.
_SELECT_FILE = """
    SELECT f.id, f.part_id, f.kind, f.storage_key, f.filename, f.size_bytes, f.created_at, f.confirmed_at,
           CASE WHEN u.banned_at IS NULL THEN u.display_name END AS uploaded_by_name,
           p.archived_at AS part_archived_at
    FROM part_files f
    JOIN parts p ON p.id = f.part_id
    LEFT JOIN users u ON u.id = f.uploaded_by
"""


async def list_part_files(part_id) -> list[asyncpg.Record]:
    """The part's checked files, newest main first, so the first of each kind is
    its main one."""
    async with _query("list_part_files", "Failed to fetch files") as conn:
        return await conn.fetch(
            f"{_SELECT_FILE} WHERE f.part_id = $1 AND f.confirmed_at IS NOT NULL ORDER BY f.main_at DESC, f.id DESC",
            part_id,
        )


async def get_part_file(file_id) -> asyncpg.Record | None:
    """One file, checked or not, and whether its part is archived."""
    async with _query("get_part_file", "Failed to fetch file") as conn:
        return await conn.fetchrow(_SELECT_FILE + " WHERE f.id = $1", file_id)


# FOR UPDATE rather than SHARE: these writes go on to update the part row, and
# two holders of a share lock doing that would deadlock.
async def _lock_part(conn, part_id) -> asyncpg.Record | None:
    return await conn.fetchrow("SELECT id, designer_id, archived_at FROM parts WHERE id = $1 FOR UPDATE", part_id)


async def _lock_file(conn, file_id):
    """Lock the part, then the file, and return (part, file), or None if there
    is no such file."""
    part_id = await conn.fetchval("SELECT part_id FROM part_files WHERE id = $1", file_id)
    if part_id is None:
        return None
    part = await _lock_part(conn, part_id)
    file = await conn.fetchrow("SELECT part_id, kind, uploaded_by, confirmed_at FROM part_files WHERE id = $1 FOR UPDATE", file_id)
    if part is None or file is None:
        return None
    return part, file


def _require_live(part) -> None:
    if part["archived_at"] is not None:
        raise PartArchivedError


async def _touch_part(conn, part_id) -> None:
    # Not now(), for the reason given in confirm_part_file: updated_at mustn't
    # go backwards.
    await conn.execute("UPDATE parts SET updated_at = clock_timestamp() WHERE id = $1", part_id)


async def add_part_file(
    part_id, file_id, kind: str, storage_key: str, filename: str, size_bytes: int,
    uploaded_by: str, max_files: int,
) -> list[str] | None:
    """Record a file about to be uploaded, first dropping this part's uploads
    abandoned for over a day. Returns their storage keys, for the caller to
    delete, or None if there is no such part.

    :raises PartArchivedError: If the part is archived.
    :raises TooManyFilesError: If it already has `max_files`, checked or not.
    """
    async with _query("add_part_file", "Failed to add file") as conn:
        async with conn.transaction():
            # The part lock also keeps two uploads from both taking the last place.
            part = await _lock_part(conn, part_id)
            if part is None:
                return None
            _require_live(part)
            stale = await conn.fetch(
                "DELETE FROM part_files WHERE part_id = $1 AND confirmed_at IS NULL "
                "AND created_at < now() - interval '24 hours' RETURNING storage_key",
                part_id,
            )
            if await conn.fetchval("SELECT count(*) FROM part_files WHERE part_id = $1", part_id) >= max_files:
                raise TooManyFilesError
            await conn.execute(
                "INSERT INTO part_files (id, part_id, kind, storage_key, filename, size_bytes, uploaded_by) "
                "VALUES ($1, $2, $3, $4, $5, $6, $7)",
                file_id, part_id, kind, storage_key, filename, size_bytes, uploaded_by,
            )
    return [r["storage_key"] for r in stale]


async def confirm_part_file(file_id):
    """Mark a file as checked, which makes it the main one of its kind. Returns
    the part id, or None if the file is gone. Confirming twice changes nothing.
    A drawing on a part with no designer makes whoever added it the designer.

    :raises PartArchivedError: If the part was archived meanwhile.
    """
    async with _query("confirm_part_file", "Failed to confirm file") as conn:
        async with conn.transaction():
            locked = await _lock_file(conn, file_id)
            if locked is None:
                return None
            part, file = locked
            if file["confirmed_at"] is None:
                _require_live(part)
                # Not now(): that is when the transaction began, which can be
                # before one that got the lock first.
                await conn.execute(
                    "UPDATE part_files SET confirmed_at = clock_timestamp(), main_at = clock_timestamp() "
                    "WHERE id = $1",
                    file_id,
                )
                uploader = file["uploaded_by"]
                if file["kind"] == "pdf" and uploader and await _visible(conn, part["designer_id"]) is None:
                    await _hand_over(conn, file["part_id"], part, "designer", uploader, uploader)
                # Last: the handover's now() is earlier than this clock time.
                await _touch_part(conn, file["part_id"])
            return file["part_id"]


async def make_main_part_file(file_id):
    """Make a checked file the main one of its kind. Returns the part id, or
    None if there is no such checked file.

    :raises PartArchivedError: If the part is archived.
    """
    async with _query("make_main_part_file", "Failed to change the main file") as conn:
        async with conn.transaction():
            locked = await _lock_file(conn, file_id)
            if locked is None or locked[1]["confirmed_at"] is None:
                return None
            part, file = locked
            _require_live(part)
            await conn.execute("UPDATE part_files SET main_at = clock_timestamp() WHERE id = $1", file_id)
            await _touch_part(conn, file["part_id"])
            return file["part_id"]


async def discard_unconfirmed_file(file_id) -> str | None:
    """Drop the row of an upload that failed its check. Returns its storage key,
    or None if there was no unconfirmed row left to drop."""
    async with _query("discard_unconfirmed_file", "Failed to remove file") as conn:
        return await conn.fetchval(
            "DELETE FROM part_files WHERE id = $1 AND confirmed_at IS NULL RETURNING storage_key", file_id,
        )


async def delete_part_file(file_id) -> str | None:
    """Delete a file and return its storage key, or None if it's gone.

    :raises PartArchivedError: If the part is archived.
    """
    async with _query("delete_part_file", "Failed to delete file") as conn:
        async with conn.transaction():
            locked = await _lock_file(conn, file_id)
            if locked is None:
                return None
            part, file = locked
            _require_live(part)
            key = await conn.fetchval("DELETE FROM part_files WHERE id = $1 RETURNING storage_key", file_id)
            await _touch_part(conn, file["part_id"])
            return key


__all__ = [
    "TooManyFilesError",
    "list_part_files",
    "get_part_file",
    "add_part_file",
    "confirm_part_file",
    "make_main_part_file",
    "discard_unconfirmed_file",
    "delete_part_file",
]
