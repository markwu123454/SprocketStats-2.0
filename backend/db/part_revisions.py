"""Queries for part revisions and their files.

Same error pattern as db.parts. Every write locks the part row, then the
revision, then the file, so they can't deadlock each other, and nothing here
touches storage.
"""

import asyncpg

from .parts import PartArchivedError, PartError, _query

# The unique index behind "one label per part" (see db.schema).
_LABEL_INDEX = "part_revisions_part_label_key"


class DuplicateRevisionLabelError(PartError):
    """The part already has a revision with this label."""


class RevisionNotDraftError(PartError):
    """Only drafts can change; `status` is what the revision is instead."""

    def __init__(self, status: str):
        super().__init__(status)
        self.status = status


class RevisionEmptyError(PartError):
    """A revision with no checked file can't be released."""


class TooManyFilesError(PartError):
    """The revision already holds as many files as allowed."""


# Banned people's names and ids read as NULL, as on parts.
_SELECT_REVISION = """
    SELECT r.id, r.part_id, r.label, r.status, r.review_note, r.created_at, r.reviewed_at,
           CASE WHEN c.banned_at IS NULL THEN r.created_by END AS created_by,
           CASE WHEN c.banned_at IS NULL THEN c.display_name END AS created_by_name,
           CASE WHEN v.banned_at IS NULL THEN r.reviewed_by END AS reviewed_by,
           CASE WHEN v.banned_at IS NULL THEN v.display_name END AS reviewed_by_name
    FROM part_revisions r
    LEFT JOIN users c ON c.id = r.created_by
    LEFT JOIN users v ON v.id = r.reviewed_by
"""

_SELECT_FILE = """
    SELECT f.id, f.revision_id, f.kind, f.storage_key, f.filename, f.size_bytes, f.created_at, f.confirmed_at,
           CASE WHEN u.banned_at IS NULL THEN u.display_name END AS uploaded_by_name,
           r.status AS revision_status, p.archived_at AS part_archived_at
    FROM part_files f
    JOIN part_revisions r ON r.id = f.revision_id
    JOIN parts p ON p.id = r.part_id
    LEFT JOIN users u ON u.id = f.uploaded_by
"""


async def _with_files(conn, condition: str, value) -> list[dict]:
    """Revisions matching `condition`, newest first, each with its checked files."""
    revisions = await conn.fetch(f"{_SELECT_REVISION} WHERE {condition} ORDER BY r.created_at DESC, r.id", value)
    if not revisions:
        return []
    files = await conn.fetch(
        f"{_SELECT_FILE} WHERE f.revision_id = ANY($1::uuid[]) AND f.confirmed_at IS NOT NULL "
        "ORDER BY f.kind, f.filename, f.id",
        [r["id"] for r in revisions],
    )
    return [{**dict(r), "files": [f for f in files if f["revision_id"] == r["id"]]} for r in revisions]


async def list_revisions(part_id) -> list[dict]:
    async with _query("list_revisions", "Failed to fetch revisions") as conn:
        return await _with_files(conn, "r.part_id = $1", part_id)


async def get_revision(revision_id) -> dict | None:
    async with _query("get_revision", "Failed to fetch revision") as conn:
        found = await _with_files(conn, "r.id = $1", revision_id)
    return found[0] if found else None


async def get_part_file(file_id) -> asyncpg.Record | None:
    """One file, checked or not, with its revision's status and whether the part is archived."""
    async with _query("get_part_file", "Failed to fetch file") as conn:
        return await conn.fetchrow(_SELECT_FILE + " WHERE f.id = $1", file_id)


async def _lock_revision(conn, revision_id, part_lock: str = "SHARE"):
    """Lock the part, then the revision, and return (part, revision), or None if
    there is no such revision."""
    part_id = await conn.fetchval("SELECT part_id FROM part_revisions WHERE id = $1", revision_id)
    if part_id is None:
        return None
    part = await conn.fetchrow(f"SELECT id, archived_at FROM parts WHERE id = $1 FOR {part_lock}", part_id)
    revision = await conn.fetchrow("SELECT id, status FROM part_revisions WHERE id = $1 FOR UPDATE", revision_id)
    if part is None or revision is None:
        return None
    return part, revision


def _require_draft(part, revision) -> None:
    if part["archived_at"] is not None:
        raise PartArchivedError
    if revision["status"] != "draft":
        raise RevisionNotDraftError(revision["status"])


async def create_revision(part_id, label: str, created_by: str):
    """Add a draft and return its id, or None if there is no such part.

    :raises PartArchivedError: If the part is archived.
    :raises DuplicateRevisionLabelError: If the label is taken, ignoring case.
    """
    async with _query("create_revision", "Failed to create revision") as conn:
        async with conn.transaction():
            part = await conn.fetchrow("SELECT id, archived_at FROM parts WHERE id = $1 FOR SHARE", part_id)
            if part is None:
                return None
            if part["archived_at"] is not None:
                raise PartArchivedError
            try:
                return await conn.fetchval(
                    "INSERT INTO part_revisions (part_id, label, created_by) VALUES ($1, $2, $3) RETURNING id",
                    part_id, label, created_by,
                )
            except asyncpg.UniqueViolationError as e:
                if e.constraint_name == _LABEL_INDEX:
                    raise DuplicateRevisionLabelError from e
                raise


async def add_part_file(
    revision_id, file_id, kind: str, storage_key: str, filename: str, size_bytes: int,
    uploaded_by: str, max_files: int,
) -> list[str] | None:
    """Record a file about to be uploaded, first dropping this revision's uploads
    abandoned for over a day. Returns their storage keys, for the caller to
    delete, or None if there is no such revision.

    :raises PartArchivedError: If the part is archived.
    :raises RevisionNotDraftError: If the revision isn't a draft.
    :raises TooManyFilesError: If it already has `max_files`, checked or not.
    """
    async with _query("add_part_file", "Failed to add file") as conn:
        async with conn.transaction():
            locked = await _lock_revision(conn, revision_id)
            if locked is None:
                return None
            _require_draft(*locked)
            stale = await conn.fetch(
                "DELETE FROM part_files WHERE revision_id = $1 AND confirmed_at IS NULL "
                "AND created_at < now() - interval '24 hours' RETURNING storage_key",
                revision_id,
            )
            # The revision lock keeps two uploads from both taking the last place.
            if await conn.fetchval("SELECT count(*) FROM part_files WHERE revision_id = $1", revision_id) >= max_files:
                raise TooManyFilesError
            await conn.execute(
                "INSERT INTO part_files (id, revision_id, kind, storage_key, filename, size_bytes, uploaded_by) "
                "VALUES ($1, $2, $3, $4, $5, $6, $7)",
                file_id, revision_id, kind, storage_key, filename, size_bytes, uploaded_by,
            )
    return [r["storage_key"] for r in stale]


async def confirm_part_file(file_id) -> asyncpg.Record | None:
    """Mark a file as checked and return it, or None if it's gone. Confirming
    twice changes nothing.

    :raises PartArchivedError: If the part was archived meanwhile.
    :raises RevisionNotDraftError: If the revision stopped being a draft.
    """
    async with _query("confirm_part_file", "Failed to confirm file") as conn:
        async with conn.transaction():
            revision_id = await conn.fetchval("SELECT revision_id FROM part_files WHERE id = $1", file_id)
            locked = revision_id and await _lock_revision(conn, revision_id)
            if not locked:
                return None
            file = await conn.fetchrow("SELECT confirmed_at FROM part_files WHERE id = $1 FOR UPDATE", file_id)
            if file is None:
                return None
            if file["confirmed_at"] is None:
                _require_draft(*locked)
                await conn.execute("UPDATE part_files SET confirmed_at = now() WHERE id = $1", file_id)
            return await conn.fetchrow(_SELECT_FILE + " WHERE f.id = $1", file_id)


async def discard_unconfirmed_file(file_id) -> str | None:
    """Drop the row of an upload that failed its check. Returns its storage key,
    or None if there was no unconfirmed row left to drop."""
    async with _query("discard_unconfirmed_file", "Failed to remove file") as conn:
        return await conn.fetchval(
            "DELETE FROM part_files WHERE id = $1 AND confirmed_at IS NULL RETURNING storage_key", file_id,
        )


async def delete_part_file(file_id) -> str | None:
    """Delete a draft's file and return its storage key, or None if it's gone.

    :raises PartArchivedError: If the part is archived.
    :raises RevisionNotDraftError: If the revision isn't a draft.
    """
    async with _query("delete_part_file", "Failed to delete file") as conn:
        async with conn.transaction():
            revision_id = await conn.fetchval("SELECT revision_id FROM part_files WHERE id = $1", file_id)
            locked = revision_id and await _lock_revision(conn, revision_id)
            if not locked:
                return None
            _require_draft(*locked)
            return await conn.fetchval("DELETE FROM part_files WHERE id = $1 RETURNING storage_key", file_id)


async def _drop_unconfirmed(conn, revision_id) -> list[str]:
    """Drop the unfinished uploads of a revision that is leaving draft, since
    nothing could confirm or delete them afterwards. Returns their storage keys."""
    rows = await conn.fetch(
        "DELETE FROM part_files WHERE revision_id = $1 AND confirmed_at IS NULL RETURNING storage_key", revision_id,
    )
    return [r["storage_key"] for r in rows]


async def release_revision(revision_id, reviewed_by: str):
    """Release a draft: the part's released revision becomes obsolete, and a part
    still in design becomes ready. Returns the part id and the storage keys of
    dropped uploads, for the caller to delete, or None if there is no such
    revision.

    :raises PartArchivedError: If the part is archived.
    :raises RevisionNotDraftError: If the revision isn't a draft.
    :raises RevisionEmptyError: If it has no checked file.
    """
    async with _query("release_revision", "Failed to release revision") as conn:
        async with conn.transaction():
            # FOR UPDATE on the part: two releases of one part take turns.
            locked = await _lock_revision(conn, revision_id, part_lock="UPDATE")
            if locked is None:
                return None
            _require_draft(*locked)
            part_id = locked[0]["id"]
            if not await conn.fetchval(
                "SELECT EXISTS (SELECT 1 FROM part_files WHERE revision_id = $1 AND confirmed_at IS NOT NULL)",
                revision_id,
            ):
                raise RevisionEmptyError
            # Before releasing: the index allows one released revision at a time.
            await conn.execute(
                "UPDATE part_revisions SET status = 'obsolete' WHERE part_id = $1 AND status = 'released'", part_id,
            )
            await conn.execute(
                "UPDATE part_revisions SET status = 'released', reviewed_by = $2, reviewed_at = now() WHERE id = $1",
                revision_id, reviewed_by,
            )
            await conn.execute(
                "UPDATE parts SET stage = CASE WHEN stage = 'design' THEN 'ready' ELSE stage END, "
                "updated_at = now() WHERE id = $1",
                part_id,
            )
            return part_id, await _drop_unconfirmed(conn, revision_id)


async def reject_revision(revision_id, reviewed_by: str, note: str):
    """Send a draft back with a note. Returns the part id and the storage keys
    of dropped uploads, as release_revision does, or None if there is no such
    revision.

    :raises PartArchivedError: If the part is archived.
    :raises RevisionNotDraftError: If the revision isn't a draft.
    """
    async with _query("reject_revision", "Failed to send back revision") as conn:
        async with conn.transaction():
            locked = await _lock_revision(conn, revision_id)
            if locked is None:
                return None
            _require_draft(*locked)
            await conn.execute(
                "UPDATE part_revisions SET status = 'rejected', review_note = $3, "
                "reviewed_by = $2, reviewed_at = now() WHERE id = $1",
                revision_id, reviewed_by, note,
            )
            return locked[0]["id"], await _drop_unconfirmed(conn, revision_id)


__all__ = [
    "DuplicateRevisionLabelError",
    "RevisionNotDraftError",
    "RevisionEmptyError",
    "TooManyFilesError",
    "list_revisions",
    "get_revision",
    "get_part_file",
    "create_revision",
    "add_part_file",
    "confirm_part_file",
    "discard_unconfirmed_file",
    "delete_part_file",
    "release_revision",
    "reject_revision",
]
