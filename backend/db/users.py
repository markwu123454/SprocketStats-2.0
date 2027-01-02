import asyncpg
import logging
from fastapi import HTTPException
from .connection import DB_NAME, db_connection

logger = logging.getLogger(__name__)


async def upsert_user(user_info: dict) -> asyncpg.Record:
    async with db_connection(DB_NAME) as conn:
        try:
            return await conn.fetchrow(
                """
                INSERT INTO users (id, email, name, given_name, picture, last_login)
                VALUES ($1, $2, $3, $4, $5, now())
                ON CONFLICT (id) DO UPDATE
                    SET email      = EXCLUDED.email,
                        -- The name of someone who finished sign-up is the roster's
                        -- to correct. Never NULL over a stored one: they require it.
                        name       = CASE WHEN users.onboarding_complete
                                          THEN COALESCE(users.name, EXCLUDED.name)
                                          ELSE COALESCE(EXCLUDED.name, users.name) END,
                        given_name = COALESCE(EXCLUDED.given_name, users.given_name),
                        picture    = EXCLUDED.picture,
                        last_login = now()
                RETURNING *
                """,
                user_info["sub"],
                user_info["email"],
                user_info.get("name"),
                user_info.get("given_name"),
                user_info.get("picture"),
            )
        except Exception as e:
            logger.error("upsert_user failed: %s", e)
            raise HTTPException(status_code=500, detail="Failed to save user")


async def get_user(user_id: str) -> asyncpg.Record | None:
    async with db_connection(DB_NAME) as conn:
        try:
            return await conn.fetchrow("SELECT * FROM users WHERE id = $1", user_id)
        except Exception as e:
            logger.error("get_user failed: %s", e)
            raise HTTPException(status_code=500, detail="Failed to fetch user")


async def get_user_by_code_number(code_number: int) -> asyncpg.Record | None:
    async with db_connection(DB_NAME) as conn:
        try:
            return await conn.fetchrow("SELECT * FROM users WHERE code_number = $1", code_number)
        except Exception as e:
            logger.error("get_user_by_code_number failed: %s", e)
            raise HTTPException(status_code=500, detail="Failed to fetch user")


async def get_user_by_email(email: str) -> asyncpg.Record | None:
    """The user whose Google email matches ``email``, ignoring case."""
    async with db_connection(DB_NAME) as conn:
        try:
            return await conn.fetchrow(
                "SELECT * FROM users WHERE lower(email) = lower($1) ORDER BY last_login DESC NULLS LAST LIMIT 1",
                email,
            )
        except Exception as e:
            logger.error("get_user_by_email failed: %s", e)
            raise HTTPException(status_code=500, detail="Failed to fetch user")


async def ensure_code_number(user_id: str) -> int | None:
    """The member's code number, assigning the next one on first use.

    Concurrent first calls are safe: the loser's UPDATE re-checks the row after
    the winner commits, matches nothing, and falls through to the SELECT.
    """
    async with db_connection(DB_NAME) as conn:
        try:
            assigned = await conn.fetchval(
                """
                UPDATE users SET code_number = nextval('users_code_number_seq')
                WHERE id = $1 AND code_number IS NULL
                RETURNING code_number
                """,
                user_id,
            )
            if assigned is not None:
                return assigned
            return await conn.fetchval("SELECT code_number FROM users WHERE id = $1", user_id)
        except Exception as e:
            logger.error("ensure_code_number failed: %s", e)
            raise HTTPException(status_code=500, detail="Failed to assign code number")


async def update_user_onboarding(
    user_id: str, display_name: str, role: str, grade: str | None, team_year: str | None,
    first_program: str | None = None, first_team_number: int | None = None,
) -> asyncpg.Record | None:
    """Save a new user's onboarding answers, once.

    Only a user who hasn't onboarded yet is updated: the role is self-selected
    here, so letting it run again would let any member pick a new one. An
    approval given before they chose a role doesn't carry over to it either.

    :returns: The updated row, or None when they have already onboarded (or
        there is no such user).
    """
    async with db_connection(DB_NAME) as conn:
        try:
            return await conn.fetchrow(
                """
                UPDATE users
                SET display_name      = $2,
                    role              = $3,
                    grade             = $4,
                    team_year         = $5,
                    first_program     = $6,
                    first_team_number = $7,
                    -- Backfill name/given_name from the onboarding display name when
                    -- Google didn't supply them, so an onboarded user always has both.
                    -- COALESCE keeps any real Google value and never clobbers it.
                    name         = COALESCE(name, $2),
                    given_name   = COALESCE(given_name, $2),
                    approved_by  = CASE WHEN role IS DISTINCT FROM $3 THEN NULL ELSE approved_by END,
                    onboarding_complete = true
                WHERE id = $1 AND NOT onboarding_complete
                RETURNING *
                """,
                user_id,
                display_name,
                role,
                grade,
                team_year,
                first_program,
                first_team_number,
            )
        except Exception as e:
            logger.error("update_user_onboarding failed: %s", e)
            raise HTTPException(status_code=500, detail="Failed to update user onboarding")


async def update_display_name(user_id: str, display_name: str) -> asyncpg.Record | None:
    async with db_connection(DB_NAME) as conn:
        try:
            return await conn.fetchrow(
                "UPDATE users SET display_name = $2 WHERE id = $1 RETURNING *",
                user_id,
                display_name,
            )
        except Exception as e:
            logger.error("update_display_name failed: %s", e)
            raise HTTPException(status_code=500, detail="Failed to update display name")


async def set_hide_picture(user_id: str, hide: bool) -> bool | None:
    """Set whether this member's photo is hidden from other members.

    :returns: The stored value, or None when there is no such user.
    """
    async with db_connection(DB_NAME) as conn:
        try:
            return await conn.fetchval(
                "UPDATE users SET hide_picture = $2 WHERE id = $1 RETURNING hide_picture",
                user_id,
                hide,
            )
        except Exception as e:
            logger.error("set_hide_picture failed: %s", e)
            raise HTTPException(status_code=500, detail="Failed to update profile picture setting")


async def load_all_account_state() -> list[asyncpg.Record]:
    """Return the ban/approval state of every user, for the in-memory cache.

    Selects only the columns ``account_state`` needs to decide whether a session
    is active (banned or pending approval) -- deliberately not the full profile,
    since this is reloaded on a timer for every user (see ``account_state``).
    """
    async with db_connection(DB_NAME) as conn:
        try:
            return await conn.fetch(
                "SELECT id, banned_at, role, approved_by, onboarding_complete FROM users"
            )
        except Exception as e:
            logger.error("load_all_account_state failed: %s", e)
            raise HTTPException(status_code=500, detail="Failed to load account state")


async def get_users_by_fields(
    email: list[str] | None = None,
    display_name: list[str] | None = None,
    role: list[str] | None = None,
    team_year: list[str] | None = None,
) -> list[asyncpg.Record]:
    field_map = {
        "email": email,
        "display_name": display_name,
        "role": role,
        "team_year": team_year,
    }
    filters, params = [], []
    for field, values in field_map.items():
        if values:
            params.append(values)
            filters.append(f"{field} = ANY(${len(params)})")

    if not filters:
        return []

    query = f"SELECT * FROM users WHERE {' AND '.join(filters)}"
    async with db_connection(DB_NAME) as conn:
        try:
            return await conn.fetch(query, *params)
        except Exception as e:
            logger.error("get_users_by_fields failed: %s", e)
            raise HTTPException(status_code=500, detail="Failed to fetch users")


async def list_all_users() -> list[asyncpg.Record]:
    """Return every user with the profile fields the Members roster shows.

    Selects only the columns the roster needs (no timestamps) and
    orders by display name so the grid loads in a stable, human-friendly order
    with un-onboarded users (null ``display_name``) sorted last. This exposes
    email for every user, so the endpoint that calls it must stay permission
    gated (see ``endpoints.members``). ``picture`` is NULL for members who hid
    their photo from others.
    """
    async with db_connection(DB_NAME) as conn:
        try:
            return await conn.fetch(
                """
                SELECT id, email, name, display_name,
                       CASE WHEN hide_picture THEN NULL ELSE picture END AS picture,
                       role, grade, team_year, first_program, first_team_number, approved_by, banned_at,
                       kiosk_access_until, kiosk_access_no_end
                FROM users
                ORDER BY display_name ASC NULLS LAST, email ASC
                """
            )
        except Exception as e:
            logger.error("list_all_users failed: %s", e)
            raise HTTPException(status_code=500, detail="Failed to fetch users")


_EDITABLE_PROFILE_COLUMNS = ("name", "display_name", "role", "grade", "team_year")


async def update_users(updates: list[dict]) -> None:
    """Bulk-update the editable profile fields for multiple users.

    Each ``{"id", ...}`` entry writes only the ``name``, ``display_name``,
    ``role``, ``grade`` and ``team_year`` keys it has, so a save can't undo what
    someone else changed in the meantime. All rows are updated in a single
    transaction, so a failure on any row (e.g. a DB constraint) rolls back the
    whole batch and nothing is partially saved. Email is intentionally not
    updatable here -- it's the OAuth identity and the roster edit surface must
    not change it.

    Changing ``role`` clears any existing ``approved_by``: an approval vouches for
    a specific self-selected role, so a role change invalidates it and it must be
    re-approved.

    :param updates: One dict per user, each with an ``id`` plus the fields to set.
    """
    if not updates:
        return
    async with db_connection(DB_NAME) as conn:
        try:
            async with conn.transaction():
                for u in updates:
                    columns = [c for c in _EDITABLE_PROFILE_COLUMNS if c in u]
                    if not columns:
                        continue
                    sets = [f"{c} = ${i}" for i, c in enumerate(columns, 2)]
                    if "role" in columns:
                        n = columns.index("role") + 2
                        sets.append(f"approved_by = CASE WHEN role IS DISTINCT FROM ${n} THEN NULL ELSE approved_by END")
                    await conn.execute(
                        f"UPDATE users SET {', '.join(sets)} WHERE id = $1",
                        u["id"], *(u[c] for c in columns),
                    )
        except Exception as e:
            logger.error("update_users failed: %s", e)
            raise HTTPException(status_code=500, detail="Failed to update users")


async def approve_user(user_id: str, approver_id: str) -> asyncpg.Record | None:
    """Record that ``approver_id`` vouches for ``user_id``'s identity and role."""
    async with db_connection(DB_NAME) as conn:
        try:
            return await conn.fetchrow(
                "UPDATE users SET approved_by = $2 WHERE id = $1 RETURNING *",
                user_id,
                approver_id,
            )
        except Exception as e:
            logger.error("approve_user failed: %s", e)
            raise HTTPException(status_code=500, detail="Failed to approve member")


async def unapprove_user(user_id: str) -> asyncpg.Record | None:
    """Clear a member's approval."""
    async with db_connection(DB_NAME) as conn:
        try:
            return await conn.fetchrow(
                "UPDATE users SET approved_by = NULL WHERE id = $1 RETURNING *",
                user_id,
            )
        except Exception as e:
            logger.error("unapprove_user failed: %s", e)
            raise HTTPException(status_code=500, detail="Failed to unapprove member")


async def ban_user(user_id: str) -> asyncpg.Record | None:
    """Soft-ban a member. Their row and role are untouched; only ``banned_at`` is set."""
    async with db_connection(DB_NAME) as conn:
        try:
            return await conn.fetchrow(
                "UPDATE users SET banned_at = now() WHERE id = $1 RETURNING *",
                user_id,
            )
        except Exception as e:
            logger.error("ban_user failed: %s", e)
            raise HTTPException(status_code=500, detail="Failed to ban member")


async def unban_user(user_id: str) -> asyncpg.Record | None:
    """Lift a member's ban."""
    async with db_connection(DB_NAME) as conn:
        try:
            return await conn.fetchrow(
                "UPDATE users SET banned_at = NULL WHERE id = $1 RETURNING *",
                user_id,
            )
        except Exception as e:
            logger.error("unban_user failed: %s", e)
            raise HTTPException(status_code=500, detail="Failed to unban member")


async def set_kiosk_access(user_id: str, until, no_end: bool) -> asyncpg.Record | None:
    """Grant kiosk access until ``until`` (a tz-aware datetime), or with no end.
    Passing ``until=None, no_end=False`` revokes it."""
    async with db_connection(DB_NAME) as conn:
        try:
            return await conn.fetchrow(
                "UPDATE users SET kiosk_access_until = $2, kiosk_access_no_end = $3 WHERE id = $1 RETURNING *",
                user_id,
                until,
                no_end,
            )
        except Exception as e:
            logger.error("set_kiosk_access failed: %s", e)
            raise HTTPException(status_code=500, detail="Failed to update kiosk access")


__all__ = [
    "upsert_user",
    "get_user",
    "get_user_by_code_number",
    "get_user_by_email",
    "ensure_code_number",
    "update_user_onboarding",
    "update_display_name",
    "set_hide_picture",
    "load_all_account_state",
    "get_users_by_fields",
    "list_all_users",
    "update_users",
    "approve_user",
    "unapprove_user",
    "ban_user",
    "unban_user",
    "set_kiosk_access",
]
