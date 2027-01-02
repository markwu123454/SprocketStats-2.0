"""Inventory: do we have it, where is it, and what needs ordering.

Putting a made part's spares in it is `POST /parts/{id}/spares`, on
`spares_router`.
"""

import uuid
from urllib.parse import urlsplit

from fastapi import APIRouter, Depends, HTTPException, status
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field

import db
from core import push_notify
from core.security import require_access
from db.inventory import MAX_NAME_LENGTH, MAX_QUANTITY

from .parts import check_text

router = APIRouter()
spares_router = APIRouter()

require_inventory_view = require_access(permissions="parts.view")
# Adding, editing, counting and ordering: every member, not only part editors.
require_inventory_stock = require_access(permissions=["tasks.participate", "parts.view"])
require_inventory_archive = require_access(permissions="parts.edit")

_MAX_LENGTHS = {"name": MAX_NAME_LENGTH, "location": 100, "link": 2000, "note": 5000}


class ItemCreate(BaseModel):
    """Body for `POST /inventory`. Only `name` is required."""

    model_config = ConfigDict(extra="forbid")

    name: str
    quantity: int = Field(0, ge=0, le=MAX_QUANTITY)
    location: str | None = None
    low_at: int | None = Field(None, ge=0, le=MAX_QUANTITY)
    link: str | None = None
    note: str | None = None


class ItemUpdate(BaseModel):
    """Body for `PATCH /inventory/{id}`. Only the fields sent are applied."""

    model_config = ConfigDict(extra="forbid")

    name: str | None = None
    location: str | None = None
    low_at: int | None = Field(None, ge=0, le=MAX_QUANTITY)
    link: str | None = None
    note: str | None = None


class ItemCount(BaseModel):
    """Body for `POST /inventory/{id}/count`: `delta` for taking or adding,
    or `quantity` for a recount."""

    model_config = ConfigDict(extra="forbid")

    delta: int | None = Field(None, ge=-MAX_QUANTITY, le=MAX_QUANTITY)
    quantity: int | None = Field(None, ge=0, le=MAX_QUANTITY)


class ItemOrder(BaseModel):
    model_config = ConfigDict(extra="forbid")

    ordered: bool


class PartSpares(BaseModel):
    model_config = ConfigDict(extra="forbid")

    quantity: int = Field(ge=1, le=MAX_QUANTITY)


def _bad(detail: str) -> HTTPException:
    return HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=detail)


def _clean(values: dict) -> dict:
    """Normalize and validate the text fields of a create or edit body."""
    for key, value in values.items():
        if not isinstance(value, str):
            continue
        check_text(key, value)
        values[key] = value.strip() or None
        if len(values[key] or "") > _MAX_LENGTHS[key]:
            raise _bad(f"{key} is too long")
    if "name" in values and not values["name"]:
        raise _bad("Name is required")
    link = values.get("link")
    if link:
        try:
            url = urlsplit(link)
        except ValueError:
            url = None
        if url is None or url.scheme not in ("http", "https") or not url.netloc:
            raise _bad("The link must start with http:// or https://")
    return values


def row_to_item(r) -> dict:
    """Shape a joined `inventory_items` row (see `db.inventory._SELECT_ITEM`)."""
    return {
        "id": str(r["id"]),
        "name": r["name"],
        "quantity": r["quantity"],
        "location": r["location"],
        "low_at": r["low_at"],
        "link": r["link"],
        "note": r["note"],
        "part_id": str(r["part_id"]) if r["part_id"] else None,
        "part_name": r["part_name"],
        "part_number": r["part_number"],
        "ordered_at": r["ordered_at"].isoformat() if r["ordered_at"] else None,
        "ordered_by": r["ordered_by"],
        "ordered_by_name": r["ordered_by_name"],
        "created_by": r["created_by"],
        "created_by_name": r["created_by_name"],
        "archived_at": r["archived_at"].isoformat() if r["archived_at"] else None,
        "created_at": r["created_at"].isoformat(),
        "updated_at": r["updated_at"].isoformat(),
    }


def _change_to_json(c) -> dict:
    return {
        "id": c["id"],
        "delta": c["delta"],
        "quantity_after": c["quantity_after"],
        "by_user": c["by_user"],
        "by_name": c["by_name"],
        "created_at": c["created_at"].isoformat(),
    }


def _not_found() -> HTTPException:
    return HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Item not found")


def _conflict(error: Exception) -> JSONResponse:
    """A 409 whose `detail` stays a plain sentence, with the other item's id
    beside it so the screen can open that one."""
    body = {}
    if isinstance(error, db.DuplicateItemError):
        body = {"detail": "That's already in the inventory"}
        if error.item_id is not None:
            body["id"] = str(error.item_id)
    elif isinstance(error, db.ItemArchivedError):
        body = {"detail": "That item is archived", "id": str(error.item_id)}
    elif isinstance(error, db.NotEnoughStockError):
        body = {"detail": f"Only {error.left} left"}
    elif isinstance(error, db.TooMuchStockError):
        body = {"detail": f"The most an item can hold is {MAX_QUANTITY}"}
    elif isinstance(error, db.PartNotMadeError):
        body = {"detail": "Only a made part has spares"}
    elif isinstance(error, db.PartArchivedError):
        body = {"detail": "That part is archived"}
    return JSONResponse(body, status_code=status.HTTP_409_CONFLICT)


def _item_or_404(row) -> dict:
    if row is None:
        raise _not_found()
    return row_to_item(row)


@router.get("")
async def list_inventory(archived: bool = False, user: dict = Depends(require_inventory_view)):
    """Live items by name; `?archived=true` lists the archived ones instead."""
    return [row_to_item(r) for r in await db.list_inventory_items(archived)]


@router.get("/{item_id}")
async def get_item(item_id: uuid.UUID, user: dict = Depends(require_inventory_view)):
    """One item, archived or not, with its latest changes."""
    item = _item_or_404(await db.get_inventory_item(item_id))
    return {**item, "changes": [_change_to_json(c) for c in await db.list_inventory_changes(item_id)]}


@router.post("")
async def create_item(body: ItemCreate, user: dict = Depends(require_inventory_stock)):
    fields = body.model_dump()
    quantity = fields.pop("quantity")
    try:
        row = await db.create_inventory_item(_clean(fields), quantity, user["sub"])
    except db.DuplicateItemError as e:
        return _conflict(e)
    return row_to_item(row)


@router.patch("/{item_id}")
async def update_item(item_id: uuid.UUID, body: ItemUpdate, user: dict = Depends(require_inventory_stock)):
    fields = _clean(body.model_dump(exclude_unset=True))
    if not fields:
        return _item_or_404(await db.get_inventory_item(item_id))
    # Only a threshold can make an edit run something low.
    low_push = await push_notify.low_stock_push(user["sub"]) if fields.get("low_at") is not None else None
    try:
        row, queued = await db.update_inventory_item(item_id, fields, low_push)
    except (db.DuplicateItemError, db.ItemArchivedError) as e:
        return _conflict(e)
    if queued:
        push_notify.kick_outbox()
    return _item_or_404(row)


@router.post("/{item_id}/count")
async def count_item(item_id: uuid.UUID, body: ItemCount, user: dict = Depends(require_inventory_stock)):
    if (body.delta is None) == (body.quantity is None):
        raise _bad("Send either delta or quantity")
    # Looked up before the item is locked, and only if the count can go down.
    takes = body.delta is None or body.delta < 0
    low_push = await push_notify.low_stock_push(user["sub"]) if takes else None
    try:
        row, queued = await db.count_inventory_item(item_id, body.delta, body.quantity, user["sub"], low_push)
    except (db.ItemArchivedError, db.NotEnoughStockError, db.TooMuchStockError) as e:
        return _conflict(e)
    if queued:
        push_notify.kick_outbox()
    return _item_or_404(row)


@router.post("/{item_id}/order")
async def order_item(item_id: uuid.UUID, body: ItemOrder, user: dict = Depends(require_inventory_stock)):
    low_push = None if body.ordered else await push_notify.low_stock_push(user["sub"])
    try:
        row, queued = await db.set_inventory_ordered(item_id, body.ordered, user["sub"], low_push)
    except db.ItemArchivedError as e:
        return _conflict(e)
    if queued:
        push_notify.kick_outbox()
    return _item_or_404(row)


@router.post("/{item_id}/archive")
async def archive_item(item_id: uuid.UUID, user: dict = Depends(require_inventory_archive)):
    """Archive an item. Items are never deleted."""
    return _item_or_404(await db.set_inventory_archived(item_id, True))


@router.post("/{item_id}/restore")
async def restore_item(item_id: uuid.UUID, user: dict = Depends(require_inventory_archive)):
    """Bring an archived item back, unless its name has been reused since."""
    try:
        row = await db.set_inventory_archived(item_id, False)
    except db.DuplicateItemError as e:
        return _conflict(e)
    return _item_or_404(row)


@spares_router.post("/{part_id}/spares")
async def add_spares(part_id: uuid.UUID, body: PartSpares, user: dict = Depends(require_inventory_stock)):
    """Put spare copies of a made part in the inventory."""
    try:
        row = await db.add_part_spares(part_id, body.quantity, user["sub"])
    except (db.PartArchivedError, db.PartNotMadeError, db.ItemArchivedError, db.TooMuchStockError) as e:
        return _conflict(e)
    if row is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Part not found")
    return row_to_item(row)
