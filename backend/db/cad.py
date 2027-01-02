"""Queries for the CAD add-in: pairing a computer, its token, and what it sends.

Only hashes of codes, secrets and tokens arrive here. Approving, claiming and
revoking are each one guarded UPDATE, so a race has one winner.

Same error pattern as db.parts. A submission locks its own row, then the part,
then the files.
"""

from .part_files import TooManyFilesError, _drawing_notice, _lock_part
from .parts import PartArchivedError, PartError, _hand_over, _query, _visible


class CadLimitError(PartError):
    """Too many pairings, or too many wrong codes."""


class SubmissionConflictError(PartError):
    """The submission id is already used for something else."""


class UploadMissingError(PartError):
    """A file the submission expects is no longer on record."""


# ── Pairing ─────────────────────────────────────────────────────────────────


async def create_cad_pairing(code_hash: str, poll_hash: str, device_name: str, address_hash: str,
                             lifetime, per_address: int, overall: int) -> None:
    """Start a pairing, dropping expired ones first. What is left is what was
    made within one lifetime, which is what the limits count.

    :raises CadLimitError: If this address, or everyone together, made too many.
    """
    async with _query("create_cad_pairing", "Failed to start pairing") as conn:
        async with conn.transaction():
            # Or requests arriving together would each count the others as absent.
            await conn.execute("SELECT pg_advisory_xact_lock(hashtext('cad_pairings'))")
            await conn.execute("DELETE FROM cad_pairings WHERE expires_at <= now()")
            counts = await conn.fetchrow(
                "SELECT count(*) AS overall, count(*) FILTER (WHERE address_hash = $1) AS here FROM cad_pairings",
                address_hash,
            )
            if counts["here"] >= per_address or counts["overall"] >= overall:
                raise CadLimitError
            await conn.execute(
                "INSERT INTO cad_pairings (user_code_hash, poll_hash, device_name, address_hash, expires_at) "
                "VALUES ($1, $2, $3, $4, now() + $5)",
                code_hash, poll_hash, device_name, address_hash, lifetime,
            )


async def check_cad_code(code_hash: str, user_id: str, approve: bool, limit: int, window,
                         claim_window) -> tuple[str, str | None]:
    """Look a code up for a signed-in user, and with `approve` approve it for
    them, which leaves `claim_window` to claim it. Returns ("ok", device name),
    or ("unknown" | "expired" | "used", None), each of which counts against the
    user.

    :raises CadLimitError: If they have had `limit` of those within `window`.
    """
    async with _query("check_cad_code", "Failed to check the code") as conn:
        async with conn.transaction():
            await conn.execute("SELECT pg_advisory_xact_lock(hashtext('cad_code:' || $1))", user_id)
            await conn.execute("DELETE FROM cad_code_attempts WHERE created_at <= now() - $1::interval", window)
            if await conn.fetchval("SELECT count(*) FROM cad_code_attempts WHERE user_id = $1", user_id) >= limit:
                raise CadLimitError
            if approve:
                name = await conn.fetchval(
                    "UPDATE cad_pairings SET approved_by = $2, approved_at = now(), "
                    "expires_at = LEAST(expires_at, now() + $3::interval) "
                    "WHERE user_code_hash = $1 AND approved_at IS NULL AND expires_at > now() "
                    "RETURNING device_name",
                    code_hash, user_id, claim_window,
                )
                if name is not None:
                    return "ok", name
            row = await conn.fetchrow(
                "SELECT device_name, approved_by, approved_at, expires_at <= now() AS expired "
                "FROM cad_pairings WHERE user_code_hash = $1",
                code_hash,
            )
            if row is not None and not approve and not row["expired"] and row["approved_at"] is None:
                return "ok", row["device_name"]
            # Asked again because the first answer was lost.
            if row is not None and approve and not row["expired"] and row["approved_by"] == user_id:
                return "ok", row["device_name"]
            await conn.execute("INSERT INTO cad_code_attempts (user_id) VALUES ($1)", user_id)
            if row is None:
                return "unknown", None
            return ("used" if row["approved_at"] is not None else "expired"), None


async def claim_cad_pairing(poll_hash: str, token_hash: str) -> tuple[str, str | None]:
    """Turn an approved pairing into a device holding `token_hash`, once.
    Returns ("ok", device id), or ("pending" | "unknown" | "expired" | "used", None)."""
    async with _query("claim_cad_pairing", "Failed to finish pairing") as conn:
        async with conn.transaction():
            row = await conn.fetchrow(
                "UPDATE cad_pairings SET claimed_at = now() WHERE poll_hash = $1 AND approved_at IS NOT NULL "
                "AND claimed_at IS NULL AND expires_at > now() RETURNING approved_by, device_name",
                poll_hash,
            )
            if row is not None:
                device_id = await conn.fetchval(
                    "INSERT INTO cad_devices (user_id, name, token_hash) VALUES ($1, $2, $3) RETURNING id",
                    row["approved_by"], row["device_name"], token_hash,
                )
                return "ok", str(device_id)
            row = await conn.fetchrow(
                "SELECT claimed_at, expires_at <= now() AS expired FROM cad_pairings WHERE poll_hash = $1",
                poll_hash,
            )
            if row is None:
                return "unknown", None
            if row["claimed_at"] is not None:
                return "used", None
            return ("expired" if row["expired"] else "pending"), None


# ── Devices ─────────────────────────────────────────────────────────────────


async def get_cad_device(token_hash: str):
    """The unrevoked device holding this token, or None."""
    async with _query("get_cad_device", "Failed to check the device") as conn:
        return await conn.fetchrow(
            "SELECT id, user_id FROM cad_devices WHERE token_hash = $1 AND revoked_at IS NULL", token_hash,
        )


async def touch_cad_device(device_id) -> None:
    """Note that a device was used, writing at most once a minute."""
    async with _query("touch_cad_device", "Failed to check the device") as conn:
        await conn.execute(
            "UPDATE cad_devices SET last_used_at = now() WHERE id = $1 "
            "AND (last_used_at IS NULL OR last_used_at < now() - interval '1 minute')",
            device_id,
        )


async def list_cad_devices(user_id: str) -> list:
    async with _query("list_cad_devices", "Failed to fetch computers") as conn:
        return await conn.fetch(
            "SELECT id, name, created_at, last_used_at FROM cad_devices "
            "WHERE user_id = $1 AND revoked_at IS NULL ORDER BY created_at DESC, id",
            user_id,
        )


async def revoke_cad_device(device_id, user_id: str) -> bool:
    """Disconnect one of the user's own devices; False if there was none to."""
    async with _query("revoke_cad_device", "Failed to disconnect") as conn:
        return await conn.fetchval(
            "UPDATE cad_devices SET revoked_at = now() WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL "
            "RETURNING id",
            device_id, user_id,
        ) is not None


# ── Submissions ─────────────────────────────────────────────────────────────


_SELECT_SUBMISSION = """
    SELECT s.id, s.device_id, d.user_id, s.payload_hash, s.part_id, s.created_part, s.details, s.files,
           s.result, p.name AS part_name, p.part_number, p.archived_at AS part_archived_at
    FROM cad_submissions s
    JOIN cad_devices d ON d.id = s.device_id
    JOIN parts p ON p.id = s.part_id
    WHERE s.id = $1
"""


async def get_cad_submission(submission_id):
    async with _query("get_cad_submission", "Failed to fetch the submission") as conn:
        return await conn.fetchrow(_SELECT_SUBMISSION, submission_id)


async def _add_rows(conn, part_id, files: list[dict], user_id: str) -> None:
    for f in files:
        await conn.execute(
            "INSERT INTO part_files (id, part_id, kind, storage_key, filename, size_bytes, uploaded_by) "
            "VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (id) DO NOTHING",
            f["file_id"], part_id, f["kind"], f"parts/{part_id}/{f['file_id']}", f["filename"],
            f["size_bytes"], user_id,
        )


async def _match_or_create(conn, season: int, fields: dict, user_id: str):
    """The live part with this number this season, creating one if there is
    none, and whether it was created. The part is locked either way."""
    # Twice at most in practice: the part found can be archived before it is locked.
    for _ in range(3):
        # Waits for another submission creating the same number, then does nothing.
        part_id = await conn.fetchval(
            """
            INSERT INTO parts (part_number, name, season, material, process, qty_needed, source, created_by,
                               designer_id)
            VALUES ($1, $2, $3, $4, $5, $6, 'solidworks', $7, $7)
            ON CONFLICT (season, lower(part_number)) WHERE part_number IS NOT NULL AND archived_at IS NULL
            DO NOTHING RETURNING id
            """,
            fields["part_number"], fields["name"], season, fields["material"], fields["process"],
            fields["qty_needed"], user_id,
        )
        if part_id is not None:
            return await _lock_part(conn, part_id), True
        part_id = await conn.fetchval(
            "SELECT id FROM parts WHERE season = $1 AND lower(part_number) = lower($2) AND archived_at IS NULL",
            season, fields["part_number"],
        )
        part = part_id and await _lock_part(conn, part_id)
        if part is not None and part["archived_at"] is None:
            return part, False
    raise PartArchivedError


async def _holds_already(conn, part_id, fingerprint: str, kinds: set[str]) -> bool:
    """Whether the part's last upload from the add-in had this fingerprint and
    the part still has a file of each of these kinds from it."""
    last = await conn.fetchrow(
        "SELECT fingerprint, files FROM cad_submissions WHERE part_id = $1 AND result->>'status' = 'completed' "
        "ORDER BY completed_at DESC LIMIT 1",
        part_id,
    )
    if last is None or last["fingerprint"] != fingerprint:
        return False
    kept = await conn.fetch(
        "SELECT kind FROM part_files WHERE id = ANY($1::uuid[]) AND confirmed_at IS NOT NULL",
        [f["file_id"] for f in last["files"]],
    )
    return kinds <= {r["kind"] for r in kept}


async def create_cad_submission(submission_id, device_id, user_id: str, payload_hash: str, season: int,
                                fields: dict, fingerprint: str, files: list[dict], max_files: int):
    """Record a submission, its part and the files it is about to upload, or find
    the one already recorded under this id. Returns the submission and the
    storage keys of abandoned uploads for the caller to delete.

    :raises SubmissionConflictError: If the id belongs to another member or body.
    :raises PartArchivedError: If the part it is waiting to finish is archived.
    :raises TooManyFilesError: If the part is full.
    """
    stale = []
    async with _query("create_cad_submission", "Failed to record the submission") as conn:
        async with conn.transaction():
            await conn.execute("SELECT pg_advisory_xact_lock(hashtext('cad_submission:' || $1))", str(submission_id))
            # Locked first, or a completion failing right now would have its
            # dropped files put back below.
            await _lock_submission(conn, submission_id)
            row = await conn.fetchrow(_SELECT_SUBMISSION, submission_id)
            if row is not None:
                if row["user_id"] != user_id or row["payload_hash"] != payload_hash:
                    raise SubmissionConflictError
                if row["result"] is None:
                    part = await _lock_part(conn, row["part_id"])
                    if part["archived_at"] is not None:
                        raise PartArchivedError
                    # Rows dropped as abandoned come back under the same ids.
                    await _add_rows(conn, row["part_id"], row["files"], user_id)
                return row, stale

            part, created = await _match_or_create(conn, season, fields, user_id)
            kinds = {f["kind"] for f in files}
            unchanged = not created and await _holds_already(conn, part["id"], fingerprint, kinds)
            if unchanged:
                files = []
            else:
                stale = await conn.fetch(
                    "DELETE FROM part_files WHERE part_id = $1 AND confirmed_at IS NULL "
                    "AND created_at < now() - interval '24 hours' RETURNING storage_key",
                    part["id"],
                )
                held = await conn.fetchval("SELECT count(*) FROM part_files WHERE part_id = $1", part["id"])
                if held + len(files) > max_files:
                    raise TooManyFilesError
                await _add_rows(conn, part["id"], files, user_id)
            result = {"status": "unchanged"} if unchanged else None
            await conn.execute(
                "INSERT INTO cad_submissions (id, device_id, payload_hash, part_id, created_part, fingerprint, "
                "details, files, result, completed_at) "
                "VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, CASE WHEN $10 THEN now() END)",
                submission_id, device_id, payload_hash, part["id"], created, fingerprint,
                {"material": fields["material"], "process": fields["process"]}, files, result, unchanged,
            )
            row = await conn.fetchrow(_SELECT_SUBMISSION, submission_id)
    return row, [r["storage_key"] for r in stale]


async def _lock_submission(conn, submission_id):
    return await conn.fetchrow(
        "SELECT part_id, details, files, fingerprint, created_at, result FROM cad_submissions "
        "WHERE id = $1 FOR UPDATE",
        submission_id,
    )


async def _superseded(conn, sub, kinds: set[str]) -> bool:
    """Whether something sent later already settled one of these kinds. One that
    changed nothing says the drawing went back to what the part has."""
    return await conn.fetchval(
        """
        SELECT EXISTS (
            SELECT 1 FROM cad_submissions s
            WHERE s.part_id = $1 AND s.created_at > $2 AND (
                s.result->>'status' = 'unchanged'
                OR (s.result->>'status' = 'completed'
                    AND EXISTS (SELECT 1 FROM jsonb_array_elements(s.files) f WHERE f->>'kind' = ANY($3::text[])))
            )
        )
        """,
        sub["part_id"], sub["created_at"], list(kinds),
    )


async def _end_without_files(conn, submission_id, files: list[dict], result: dict) -> list[str]:
    """Record a result that adds nothing to the part, dropping the rows of its
    uploads. Returns their storage keys."""
    await conn.execute(
        "UPDATE cad_submissions SET result = $2, completed_at = now() WHERE id = $1", submission_id, result,
    )
    keys = await conn.fetch(
        "DELETE FROM part_files WHERE id = ANY($1::uuid[]) AND confirmed_at IS NULL RETURNING storage_key",
        [f["file_id"] for f in files],
    )
    return [r["storage_key"] for r in keys]


async def finish_cad_submission(submission_id, user_id: str):
    """Make every file of a checked submission the main one of its kind, all at
    once, and fill the part's blank fields. Returns the submission's result, the
    `_drawing_notice` to send (or None) and the storage keys to delete.
    Finishing twice changes nothing.

    A submission the part already holds ends as unchanged, and one overtaken by a
    later send as failed; neither touches the part.

    :raises PartArchivedError: If the part was archived meanwhile.
    :raises UploadMissingError: If a file's record is gone.
    """
    async with _query("finish_cad_submission", "Failed to finish the submission") as conn:
        async with conn.transaction():
            sub = await _lock_submission(conn, submission_id)
            if sub["result"] is not None:
                return sub["result"], None, []
            part_id = sub["part_id"]
            part = await _lock_part(conn, part_id)
            if part["archived_at"] is not None:
                raise PartArchivedError
            ids = [f["file_id"] for f in sub["files"]]
            kinds = {f["kind"] for f in sub["files"]}
            unusable = None
            if await _holds_already(conn, part_id, sub["fingerprint"], kinds):
                unusable = {"status": "unchanged"}
            elif await _superseded(conn, sub, kinds):
                unusable = {"status": "failed", "reason": "A newer version of this part was already sent."}
            if unusable:
                return unusable, None, await _end_without_files(conn, submission_id, sub["files"], unusable)
            # A file confirmed on its own meanwhile still becomes main with the rest.
            # Not now(), for the reason given in confirm_part_file.
            done = await conn.fetch(
                "UPDATE part_files SET confirmed_at = COALESCE(confirmed_at, clock_timestamp()), "
                "main_at = clock_timestamp() WHERE id = ANY($1::uuid[]) RETURNING id",
                ids,
            )
            if len(done) != len(ids):
                raise UploadMissingError
            if "pdf" in kinds and await _visible(conn, part["designer_id"]) is None:
                await _hand_over(conn, part_id, part, "designer", user_id, user_id)
            await conn.execute(
                "UPDATE parts SET material = COALESCE(material, $2), process = COALESCE(process, $3), "
                "updated_at = clock_timestamp() WHERE id = $1",
                part_id, sub["details"]["material"], sub["details"]["process"],
            )
            result = {"status": "completed"}
            await conn.execute(
                "UPDATE cad_submissions SET result = $2, completed_at = clock_timestamp() WHERE id = $1",
                submission_id, result,
            )
            # One warning however many files there are.
            drawing = next((kind for kind in ("pdf", "dxf") if kind in kinds), None)
            notice = drawing and await _drawing_notice(conn, part, drawing, user_id)
            return result, notice, []


async def fail_cad_submission(submission_id, reason: str) -> tuple[dict, list[str]]:
    """Give up on a submission whose file failed its check, leaving the part's
    old files as they were. Returns its result and the storage keys to delete."""
    async with _query("fail_cad_submission", "Failed to record the failure") as conn:
        async with conn.transaction():
            sub = await _lock_submission(conn, submission_id)
            if sub["result"] is not None:
                return sub["result"], []
            result = {"status": "failed", "reason": reason}
            return result, await _end_without_files(conn, submission_id, sub["files"], result)


__all__ = [
    "CadLimitError",
    "SubmissionConflictError",
    "UploadMissingError",
    "create_cad_pairing",
    "check_cad_code",
    "claim_cad_pairing",
    "get_cad_device",
    "touch_cad_device",
    "list_cad_devices",
    "revoke_cad_device",
    "get_cad_submission",
    "create_cad_submission",
    "finish_cad_submission",
    "fail_cad_submission",
]
