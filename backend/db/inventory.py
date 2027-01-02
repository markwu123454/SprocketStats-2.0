"""Queries for the inventory: what is on the shelf, where, and what has run low.

Expected outcomes are raised as `InventoryError` subclasses (or `db.parts`'
`PartArchivedError`) for the caller to turn into a response; anything else is
logged and becomes a 500, like db.parts.
"""

import logging
from contextlib import asynccontextmanager
from functools import wraps
from typing import Callable

import asyncpg
from fastapi import HTTPException

from .connection import DB_NAME, db_connection
from .parts import PartArchivedError
from .push_outbox import OutboxPush, enqueue_push_conn

logger = logging.getLogger(__name__)

# The unique index behind "one live item per name" (see db.schema).
_NAME_INDEX = "inventory_items_name_key"

MAX_QUANTITY = 100_000
MAX_NAME_LENGTH = 200
HISTORY_LIMIT = 50

# Builds the "running low" push from (item id, name, quantity left).
LowPush = Callable[[str, str, int], OutboxPush]


class InventoryError(Exception):
    """Base for the expected failures below."""


class DuplicateItemError(InventoryError):
    """Another live item already has this name; `item_id` is that item, or
    None if it let go of the name before it could be looked up."""

    def __init__(self, item_id):
        super().__init__(item_id)
        self.item_id = item_id


class ItemArchivedError(InventoryError):
    """The item is archived, so it can't be changed."""

    def __init__(self, item_id):
        super().__init__(item_id)
        self.item_id = item_id


class NotEnoughStockError(InventoryError):
    """Taking this many would go below zero; `left` is what there is."""

    def __init__(self, left: int):
        super().__init__(left)
        self.left = left


class TooMuchStockError(InventoryError):
    """The quantity would pass `MAX_QUANTITY`."""


class PartNotMadeError(InventoryError):
    """Only a part that has been made has spares."""


def is_low(quantity: int, low_at: int | None) -> bool:
    return quantity <= (low_at or 0)


def needs_order(quantity: int, low_at: int | None, ordered_at) -> bool:
    return ordered_at is None and is_low(quantity, low_at)


# A banned member's name and id read as NULL without changing the stored row.
_SELECT_ITEM = """
    SELECT i.id, i.name, i.quantity, i.location, i.low_at, i.link, i.note, i.part_id,
           p.name AS part_name, p.part_number,
           i.ordered_at,
           CASE WHEN o.banned_at IS NULL THEN i.ordered_by END AS ordered_by,
           CASE WHEN o.banned_at IS NULL THEN o.display_name END AS ordered_by_name,
           CASE WHEN c.banned_at IS NULL THEN i.created_by END AS created_by,
           CASE WHEN c.banned_at IS NULL THEN c.display_name END AS created_by_name,
           i.archived_at, i.created_at, i.updated_at
    FROM inventory_items i
    LEFT JOIN parts p ON p.id = i.part_id
    LEFT JOIN users o ON o.id = i.ordered_by
    LEFT JOIN users c ON c.id = i.created_by
"""

# Columns update_item() may touch. Quantity and the order mark have their own
# functions, which is why they aren't here.
_UPDATABLE_COLUMNS = {"name", "location", "low_at", "link", "note"}

# What a change of quantity needs to know, read under the row lock.
_LOCKED_COLUMNS = "id, name, quantity, low_at, part_id, ordered_at, archived_at"


@asynccontextmanager
async def _query(name: str, failure: str):
    """A connection whose unexpected errors are logged and surfaced as a 500."""
    async with db_connection(DB_NAME) as conn:
        try:
            yield conn
        except (InventoryError, PartArchivedError):
            raise
        except Exception as e:
            logger.error("%s failed: %s", name, e)
            raise HTTPException(status_code=500, detail=failure)


async def _twin(conn, name: str):
    return await conn.fetchval(
        "SELECT id FROM inventory_items WHERE lower(name) = lower($1) AND archived_at IS NULL", name,
    )


@asynccontextmanager
async def _unique_name(conn, name: str | None):
    """Report a violation of the name index as the item that already has it."""
    try:
        yield
    except asyncpg.UniqueViolationError as e:
        if e.constraint_name != _NAME_INDEX:
            raise
        raise DuplicateItemError(await _twin(conn, name)) from e


def _again_if_name_freed(write):
    """Write once more when the item that had the name has since let go of it."""
    @wraps(write)
    async def wrapper(*args):
        try:
            return await write(*args)
        except DuplicateItemError as e:
            if e.item_id is not None:
                raise
            return await write(*args)
    return wrapper


async def list_inventory_items(archived: bool = False) -> list[asyncpg.Record]:
    """Return the live items, or only the archived ones, by name."""
    condition = "i.archived_at IS NOT NULL" if archived else "i.archived_at IS NULL"
    async with _query("list_inventory_items", "Failed to fetch inventory") as conn:
        return await conn.fetch(f"{_SELECT_ITEM} WHERE {condition} ORDER BY lower(i.name), i.id")


async def get_inventory_item(item_id) -> asyncpg.Record | None:
    """Return one item by id, archived or not, or None."""
    async with _query("get_inventory_item", "Failed to fetch item") as conn:
        return await conn.fetchrow(_SELECT_ITEM + " WHERE i.id = $1", item_id)


_SELECT_CHANGES = """
    SELECT h.id, h.delta, h.quantity_after,
           CASE WHEN u.banned_at IS NULL THEN h.by_user END AS by_user,
           CASE WHEN u.banned_at IS NULL THEN u.display_name END AS by_name,
           h.created_at
    FROM inventory_changes h
    LEFT JOIN users u ON u.id = h.by_user
    WHERE h.item_id = $1
    ORDER BY h.id DESC
    LIMIT $2
"""


async def list_inventory_changes(item_id) -> list[asyncpg.Record]:
    """Return the item's latest changes of quantity, newest first."""
    async with _query("list_inventory_changes", "Failed to fetch history") as conn:
        return await conn.fetch(_SELECT_CHANGES, item_id, HISTORY_LIMIT)


async def _record_change(conn, item_id, delta: int, quantity_after: int, by_user: str) -> None:
    await conn.execute(
        "INSERT INTO inventory_changes (item_id, delta, quantity_after, by_user) VALUES ($1, $2, $3, $4)",
        item_id, delta, quantity_after, by_user,
    )


async def _queue_low(conn, item_id, name: str, quantity: int, low_push: LowPush | None) -> bool:
    """Queue the "running low" push, if there is anyone to tell."""
    if low_push is None:
        return False
    return bool(await enqueue_push_conn(conn, low_push(str(item_id), name, quantity)))


async def _set_quantity(
    conn, item, quantity: int, by_user: str, arrived: bool, low_push: LowPush | None = None,
) -> bool:
    """Write a locked item's new quantity and its history row, inside the
    caller's transaction. Returns whether a "running low" push was queued."""
    delta = quantity - item["quantity"]
    if delta == 0:
        return False
    # `arrived` is stock being added, which means the order came. A recount that
    # finds more is not a delivery.
    await conn.execute(
        """
        UPDATE inventory_items
        SET quantity = $2, updated_at = now(),
            ordered_at = CASE WHEN $3 THEN NULL ELSE ordered_at END,
            ordered_by = CASE WHEN $3 THEN NULL ELSE ordered_by END
        WHERE id = $1
        """,
        item["id"], quantity, arrived,
    )
    await _record_change(conn, item["id"], delta, quantity, by_user)
    # Only the change that takes it from fine to low tells anyone.
    went_low = not is_low(item["quantity"], item["low_at"]) and needs_order(
        quantity, item["low_at"], item["ordered_at"]
    )
    return went_low and await _queue_low(conn, item["id"], item["name"], quantity, low_push)


@_again_if_name_freed
async def create_inventory_item(fields: dict, quantity: int, created_by: str) -> asyncpg.Record:
    """Insert an item, with a history row if it starts with any, and return it.

    :param fields: Column -> value, restricted to `_UPDATABLE_COLUMNS`.
    :raises DuplicateItemError: If a live item has the name.
    """
    unknown = set(fields) - _UPDATABLE_COLUMNS
    if unknown:
        raise ValueError(f"create_inventory_item got unknown column(s): {sorted(unknown)}")
    columns = [*fields, "quantity", "created_by"]
    placeholders = ", ".join(f"${i}" for i in range(1, len(columns) + 1))
    async with _query("create_inventory_item", "Failed to add item") as conn:
        async with _unique_name(conn, fields["name"]):
            async with conn.transaction():
                item_id = await conn.fetchval(
                    f"INSERT INTO inventory_items ({', '.join(columns)}) VALUES ({placeholders}) RETURNING id",
                    *fields.values(), quantity, created_by,
                )
                if quantity:
                    await _record_change(conn, item_id, quantity, quantity, created_by)
    return await get_inventory_item(item_id)


async def _lock_item(conn, item_id):
    """The live item, locked until the transaction ends, or None."""
    item = await conn.fetchrow(
        f"SELECT {_LOCKED_COLUMNS} FROM inventory_items WHERE id = $1 FOR UPDATE", item_id,
    )
    if item is not None and item["archived_at"] is not None:
        raise ItemArchivedError(item["id"])
    return item


async def count_inventory_item(
    item_id, delta: int | None, quantity: int | None, by_user: str, low_push: LowPush | None = None,
) -> tuple[asyncpg.Record | None, bool]:
    """Change the quantity by `delta`, or set it to `quantity` (a recount).

    The row is locked first, so two relative changes both count. Returns the
    item (None if there is no such item) and whether a push was queued.

    :raises ItemArchivedError: If the item is archived.
    :raises NotEnoughStockError: If it would go below zero.
    :raises TooMuchStockError: If it would pass `MAX_QUANTITY`.
    """
    async with _query("count_inventory_item", "Failed to update the count") as conn:
        async with conn.transaction():
            item = await _lock_item(conn, item_id)
            if item is None:
                return None, False
            new = quantity if delta is None else item["quantity"] + delta
            if new < 0:
                raise NotEnoughStockError(item["quantity"])
            if new > MAX_QUANTITY:
                raise TooMuchStockError
            arrived = delta is not None and delta > 0
            queued = await _set_quantity(conn, item, new, by_user, arrived, low_push)
    return await get_inventory_item(item_id), queued


@_again_if_name_freed
async def update_inventory_item(
    item_id, fields: dict, low_push: LowPush | None = None,
) -> tuple[asyncpg.Record | None, bool]:
    """Apply a partial edit. Returns the item (None if missing) and whether a
    higher `low_at` made it low and queued a push.

    :param fields: Column -> new value, restricted to `_UPDATABLE_COLUMNS`.
    :raises ItemArchivedError: If the item is archived.
    :raises DuplicateItemError: If another live item has the new name.
    """
    if not fields:
        raise ValueError("update_inventory_item requires at least one field to set")
    unknown = set(fields) - _UPDATABLE_COLUMNS
    if unknown:
        raise ValueError(f"update_inventory_item got unknown column(s): {sorted(unknown)}")
    assignments = [f"{col} = ${i}" for i, col in enumerate(fields, start=2)]
    differs = " OR ".join(f"{col} IS DISTINCT FROM ${i}" for i, col in enumerate(fields, start=2))
    query = (
        f"UPDATE inventory_items SET {', '.join(assignments)}, "
        f"updated_at = CASE WHEN {differs} THEN now() ELSE updated_at END WHERE id = $1"
    )
    async with _query("update_inventory_item", "Failed to update item") as conn:
        async with _unique_name(conn, fields.get("name")):
            async with conn.transaction():
                item = await _lock_item(conn, item_id)
                if item is None:
                    return None, False
                await conn.execute(query, item_id, *fields.values())
                quantity, ordered_at = item["quantity"], item["ordered_at"]
                low_at = fields.get("low_at", item["low_at"])
                queued = False
                if (not needs_order(quantity, item["low_at"], ordered_at)
                        and needs_order(quantity, low_at, ordered_at)):
                    queued = await _queue_low(
                        conn, item["id"], fields.get("name", item["name"]), quantity, low_push,
                    )
    return await get_inventory_item(item_id), queued


async def set_inventory_ordered(
    item_id, ordered: bool, by_user: str, low_push: LowPush | None = None,
) -> tuple[asyncpg.Record | None, bool]:
    """Mark an item ordered, or not. Marking it again keeps who did and when.
    Returns the item (None if missing) and whether taking the mark off a low
    item queued a push.

    :raises ItemArchivedError: If the item is archived.
    """
    async with _query("set_inventory_ordered", "Failed to update item") as conn:
        async with conn.transaction():
            item = await _lock_item(conn, item_id)
            if item is None:
                return None, False
            queued = False
            if ordered != (item["ordered_at"] is not None):
                await conn.execute(
                    """
                    UPDATE inventory_items
                    SET ordered_at = CASE WHEN $2 THEN now() END,
                        ordered_by = CASE WHEN $2 THEN $3 END,
                        updated_at = now()
                    WHERE id = $1
                    """,
                    item_id, ordered, by_user,
                )
                if not ordered and is_low(item["quantity"], item["low_at"]):
                    queued = await _queue_low(conn, item["id"], item["name"], item["quantity"], low_push)
    return await get_inventory_item(item_id), queued


@_again_if_name_freed
async def set_inventory_archived(item_id, archived: bool) -> asyncpg.Record | None:
    """Archive or restore an item; repeating either changes nothing.

    :raises DuplicateItemError: If restoring would make a twin.
    """
    if archived:
        query = (
            "UPDATE inventory_items SET archived_at = now(), updated_at = now() "
            "WHERE id = $1 AND archived_at IS NULL"
        )
    else:
        query = (
            "UPDATE inventory_items SET archived_at = NULL, updated_at = now() "
            "WHERE id = $1 AND archived_at IS NOT NULL"
        )
    async with _query("set_inventory_archived", "Failed to update item") as conn:
        name = await conn.fetchval("SELECT name FROM inventory_items WHERE id = $1", item_id)
        async with _unique_name(conn, name):
            await conn.execute(query, item_id)
    return await get_inventory_item(item_id)


async def _new_spares_item(conn, part_id, part, by_user: str):
    """The item for a part that has none yet, locked. An unlinked item with the
    part's name is taken to be the same thing; one belonging to another part
    (last season's, say) leaves this one to be told apart."""
    name = part["name"]
    same = await conn.fetchrow(
        f"SELECT {_LOCKED_COLUMNS} FROM inventory_items "
        "WHERE lower(name) = lower($1) AND archived_at IS NULL FOR UPDATE",
        name,
    )
    if same is not None:
        if same["part_id"] is None:
            await conn.execute("UPDATE inventory_items SET part_id = $2 WHERE id = $1", same["id"], part_id)
            return same
        label = part["part_number"] or part["season"]

        def told_apart(suffix: str) -> str:
            # The part's name gives way, so the whole still saves in an edit.
            return part["name"][:MAX_NAME_LENGTH - len(suffix)].rstrip() + suffix

        name, n = told_apart(f" ({label})"), 1
        while await _twin(conn, name) is not None:
            n += 1
            name = told_apart(f" ({label}, {n})")
    return await conn.fetchrow(
        f"INSERT INTO inventory_items (name, part_id, created_by) VALUES ($1, $2, $3) RETURNING {_LOCKED_COLUMNS}",
        name, part_id, by_user,
    )


async def add_part_spares(part_id, quantity: int, by_user: str) -> asyncpg.Record | None:
    """Add spare copies of a made part to its item, making the item the first
    time. Returns the item, or None if there is no such part.

    :raises PartArchivedError: If the part is archived.
    :raises PartNotMadeError: If the part isn't made or installed.
    :raises ItemArchivedError: If the part's item is archived.
    :raises TooMuchStockError: If it would pass `MAX_QUANTITY`.
    """
    async with _query("add_part_spares", "Failed to add spares") as conn:
        # Again only if someone added the same name between the look and the insert.
        for attempts_left in (2, 1, 0):
            try:
                async with conn.transaction():
                    # Locking the part makes two first-time requests take turns.
                    part = await conn.fetchrow(
                        "SELECT name, part_number, season, stage, archived_at FROM parts "
                        "WHERE id = $1 FOR NO KEY UPDATE",
                        part_id,
                    )
                    if part is None:
                        return None
                    if part["archived_at"] is not None:
                        raise PartArchivedError
                    if part["stage"] not in ("made", "installed"):
                        raise PartNotMadeError
                    item = await conn.fetchrow(
                        f"SELECT {_LOCKED_COLUMNS} FROM inventory_items WHERE part_id = $1 FOR UPDATE",
                        part_id,
                    )
                    if item is None:
                        item = await _new_spares_item(conn, part_id, part, by_user)
                    elif item["archived_at"] is not None:
                        raise ItemArchivedError(item["id"])
                    if item["quantity"] + quantity > MAX_QUANTITY:
                        raise TooMuchStockError
                    await _set_quantity(conn, item, item["quantity"] + quantity, by_user, arrived=True)
                break
            except asyncpg.UniqueViolationError as e:
                if e.constraint_name != _NAME_INDEX or not attempts_left:
                    raise
    return await get_inventory_item(item["id"])


__all__ = [
    "InventoryError",
    "DuplicateItemError",
    "ItemArchivedError",
    "NotEnoughStockError",
    "TooMuchStockError",
    "PartNotMadeError",
    "is_low",
    "needs_order",
    "list_inventory_items",
    "get_inventory_item",
    "list_inventory_changes",
    "create_inventory_item",
    "count_inventory_item",
    "update_inventory_item",
    "set_inventory_ordered",
    "set_inventory_archived",
    "add_part_spares",
]
