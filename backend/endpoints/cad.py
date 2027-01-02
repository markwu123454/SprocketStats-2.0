"""What the CAD add-in talks to: pairing a computer, and sending a part.

The add-in has no session cookie. It starts a pairing, a signed-in member
approves its code in Settings, and it claims a token once. That token is read
by `require_cad_device` and nothing else, so it works on the submission routes
only.

A submission is like an upload in the app (see endpoints.part_files): ask, PUT
the bytes to storage, then complete, which checks every file and only then
makes them the part's drawing.
"""

import hashlib
import ipaddress
import json
import re
import secrets
import unicodedata
import uuid
from datetime import timedelta

from fastapi import APIRouter, Depends, Header, HTTPException, Request, Response, status
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field

import db
from core import account_state, push_notify, storage
from core.permissions import can, get_permissions_for_role
from core.security import require_access, require_active
from . import part_files
from .parts import _MAX_QTY, _clean, check_text, current_season

router = APIRouter()

require_pairing_approver = require_access(permissions="parts.edit")

PAIRING_LIFETIME = timedelta(minutes=10)
# Pairings made within one lifetime, from one address and from everyone.
PAIRINGS_PER_ADDRESS = 10
PAIRINGS_OVERALL = 2000
# The add-in asks every few seconds, and until it does there is nothing to disconnect.
CLAIM_WINDOW = timedelta(minutes=1)
# Wrong, expired or used codes one member may try.
WRONG_CODES = 10
WRONG_CODE_WINDOW = timedelta(minutes=10)
# No 0/O or 1/I/L, which look alike on a screen.
CODE_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ"
CODE_LENGTH = 8
_MAX_DEVICE_NAME = 100
# Far above any real one. Cleaning a name goes through it a character at a time.
_MAX_SENT_NAME = 1000
# Longer than any code or secret given out.
_MAX_CODE = 64
_MAX_SECRET = 128


def _hash(value: str) -> str:
    return hashlib.sha256(value.encode("utf-8", "surrogatepass")).hexdigest()


def new_code() -> str:
    code = "".join(secrets.choice(CODE_ALPHABET) for _ in range(CODE_LENGTH))
    return f"{code[:4]}-{code[4:]}"


def code_hash(code: str) -> str:
    """The stored form of a code, however it was typed."""
    return _hash("".join(code.split()).replace("-", "").upper())


def _error(code: int, detail: str) -> HTTPException:
    return HTTPException(status_code=code, detail=detail)


def _client_address(request: Request) -> str:
    # As the kiosk's limit: Fly's proxy sets the header itself.
    return request.headers.get("fly-client-ip") or (request.client.host if request.client else "unknown")


def _limit_group(address: str) -> str:
    """What one caller's limit is counted under. One home connection has a
    whole IPv6 /64, so that counts as one address."""
    try:
        ip = ipaddress.ip_address(address)
    except ValueError:
        return address
    if ip.version == 4:
        return address
    if ip.ipv4_mapped:
        return str(ip.ipv4_mapped)
    return f"{int(ip) >> 64:x}/64"


# ── Pairing ─────────────────────────────────────────────────────────────────


class PairingCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    device_name: str


class PairingCode(BaseModel):
    model_config = ConfigDict(extra="forbid")

    code: str


class PairingClaim(BaseModel):
    model_config = ConfigDict(extra="forbid")

    secret: str


@router.post("/pairings")
async def create_pairing(body: PairingCreate, request: Request, response: Response):
    """Start pairing a computer. No sign-in: the code does nothing until a
    member approves it."""
    if len(body.device_name) > _MAX_SENT_NAME:
        raise _error(400, "That name is too long")
    check_text("device_name", body.device_name)
    name = "".join(ch for ch in body.device_name if unicodedata.category(ch) not in ("Cc", "Cf", "Zl", "Zp"))
    name = name.strip()[:_MAX_DEVICE_NAME].strip()
    if not name:
        raise _error(400, "The computer needs a name")
    code, secret = new_code(), secrets.token_urlsafe(32)
    try:
        await db.create_cad_pairing(
            code_hash(code), _hash(secret), name, _hash(_limit_group(_client_address(request))),
            PAIRING_LIFETIME, PAIRINGS_PER_ADDRESS, PAIRINGS_OVERALL,
        )
    except db.CadLimitError:
        raise _error(429, "Too many pairing attempts. Wait a few minutes.")
    response.headers["Cache-Control"] = "no-store"
    return {"code": code, "secret": secret, "expires_in": int(PAIRING_LIFETIME.total_seconds())}


_CODE_ERRORS = {
    "unknown": (404, "That code didn't work. It may have expired. Start again in SolidWorks."),
    "expired": (410, "That code has expired. Start again in SolidWorks."),
    "used": (409, "That code has already been used."),
}


async def _check_code(body: PairingCode, user: dict, approve: bool) -> dict:
    if len(body.code) > _MAX_CODE:
        raise _error(*_CODE_ERRORS["unknown"])
    try:
        state, name = await db.check_cad_code(
            code_hash(body.code), user["sub"], approve, WRONG_CODES, WRONG_CODE_WINDOW, CLAIM_WINDOW,
        )
    except db.CadLimitError:
        raise _error(429, "Too many tries. Wait a few minutes.")
    if state != "ok":
        raise _error(*_CODE_ERRORS[state])
    return {"device_name": name}


@router.post("/pairings/lookup")
async def look_up_pairing(body: PairingCode, user: dict = Depends(require_pairing_approver)):
    """Which computer a code is for, to show before approving it."""
    return await _check_code(body, user, approve=False)


@router.post("/pairings/approve")
async def approve_pairing(body: PairingCode, user: dict = Depends(require_pairing_approver)):
    """Let the computer behind a code act as the caller."""
    return await _check_code(body, user, approve=True)


@router.post("/pairings/claim")
async def claim_pairing(body: PairingClaim, response: Response):
    """The add-in polls this with its secret until a member has approved, then
    gets its token, once."""
    token = secrets.token_urlsafe(32)
    state, device_id = "unknown", None
    if len(body.secret) <= _MAX_SECRET:
        state, device_id = await db.claim_cad_pairing(_hash(body.secret), _hash(token))
    response.headers["Cache-Control"] = "no-store"
    if state == "pending":
        return JSONResponse({"status": "pending"}, status_code=202, headers={"Cache-Control": "no-store"})
    if state != "ok":
        raise _error(*{
            "unknown": (404, "This pairing has expired. Start again."),
            "expired": (410, "This pairing has expired. Start again."),
            "used": (409, "This pairing has already been used."),
        }[state])
    return {"status": "connected", "device_id": device_id, "token": token}


# ── The member's computers ──────────────────────────────────────────────────


@router.get("/devices")
async def list_devices(user: dict = Depends(require_active)):
    """The caller's own connected computers."""
    return [
        {
            "id": str(r["id"]),
            "name": r["name"],
            "created_at": r["created_at"].isoformat(),
            "last_used_at": r["last_used_at"].isoformat() if r["last_used_at"] else None,
        }
        for r in await db.list_cad_devices(user["sub"])
    ]


@router.delete("/devices/{device_id}", status_code=status.HTTP_204_NO_CONTENT)
async def revoke_device(device_id: uuid.UUID, user: dict = Depends(require_active)):
    """Disconnect one of the caller's own computers. Its token stops working."""
    if not await db.revoke_cad_device(device_id, user["sub"]):
        raise _error(404, "Computer not found")
    return Response(status_code=status.HTTP_204_NO_CONTENT)


# ── Submissions ─────────────────────────────────────────────────────────────


async def require_cad_device(authorization: str | None = Header(default=None)) -> dict:
    """The paired computer making the request, and its owner. Checked on every
    call: not disconnected, and the owner active with `parts.edit` today."""
    scheme, _, token = (authorization or "").partition(" ")
    device = await db.get_cad_device(_hash(token.strip())) if scheme.lower() == "bearer" and token.strip() else None
    if device is None:
        raise _error(401, "This computer isn't connected. Pair it again.")
    await account_state.assert_active(device["user_id"])
    account = await account_state.current(device["user_id"])
    if not can(get_permissions_for_role(account["role"]), "parts.edit"):
        raise _error(403, "Your role can't send parts")
    await db.touch_cad_device(device["id"])
    return {"id": device["id"], "user_id": device["user_id"]}


class SubmissionFile(BaseModel):
    model_config = ConfigDict(extra="forbid")

    filename: str
    size_bytes: int


class Submission(BaseModel):
    model_config = ConfigDict(extra="forbid")

    submission_id: uuid.UUID
    part_number: str
    name: str
    material: str | None = None
    process: str | None = None
    qty_needed: int = Field(1, ge=1, le=_MAX_QTY)
    fingerprint: str
    files: list[SubmissionFile] = Field(min_length=1, max_length=3)


def _require_storage() -> None:
    if not storage.enabled():
        raise part_files._unavailable()


def payload_hash(body: Submission) -> str:
    """What makes two bodies the same submission. The files' order doesn't."""
    data = body.model_dump(mode="json", exclude={"submission_id"})
    data["files"].sort(key=lambda f: (f["filename"], f["size_bytes"]))
    return _hash(json.dumps(data, sort_keys=True))


async def _answer(row) -> dict:
    """A submission as the add-in sees it, with a fresh URL for each file while
    it is still waiting for them."""
    result = row["result"] or {"status": "uploading"}
    uploads = []
    if row["result"] is None:
        for f in row["files"]:
            url, headers = await part_files.upload_url(
                f"parts/{row['part_id']}/{f['file_id']}", f["kind"], f["size_bytes"],
            )
            uploads.append({"file_id": f["file_id"], "filename": f["filename"], "upload_url": url, "headers": headers})
    return {
        "submission_id": str(row["id"]),
        "status": result["status"],
        "reason": result.get("reason"),
        "part_id": str(row["part_id"]),
        "part_number": row["part_number"],
        "name": row["part_name"],
        "created": row["created_part"],
        "uploads": uploads,
        "expires_in": storage.UPLOAD_EXPIRES,
    }


@router.post("/submissions")
async def create_submission(body: Submission, device: dict = Depends(require_cad_device)):
    """Send a part. It attaches to this season's part with the same number, made
    by hand or not, or makes one; nothing shows on it until it is completed."""
    _require_storage()
    check_text("part_number", body.part_number)
    if not body.part_number.strip():
        raise _error(400, "part_number is required")
    if not re.fullmatch(r"[0-9a-fA-F]{64}", body.fingerprint):
        raise _error(400, "fingerprint must be 64 hex characters")
    fields = await _clean(body.model_dump(include={"part_number", "name", "material", "process", "qty_needed"}))

    files, kinds = [], set()
    for f in body.files:
        filename = part_files._clean_filename(f.filename)
        kind = part_files.kind_of(filename)
        part_files.check_size(f.size_bytes)
        if kind in kinds:
            raise _error(400, "Send one file of each kind")
        kinds.add(kind)
        files.append({"file_id": str(uuid.uuid4()), "kind": kind, "filename": filename, "size_bytes": f.size_bytes})

    try:
        row, stale = await db.create_cad_submission(
            body.submission_id, device["id"], device["user_id"], payload_hash(body), current_season(),
            fields, body.fingerprint.lower(), files, part_files.MAX_FILES_PER_PART,
        )
    except db.SubmissionConflictError:
        raise _error(409, "That submission id was already used for something else")
    except (db.PartArchivedError, db.TooManyFilesError) as e:
        raise part_files._conflict(e)
    await part_files._discard(stale)
    return await _answer(row)


@router.post("/submissions/{submission_id}/complete")
async def complete_submission(submission_id: uuid.UUID, device: dict = Depends(require_cad_device)):
    """Check every uploaded file, then make them the part's main ones together.
    Safe to repeat. One bad file fails the submission and changes no drawing,
    and so does a newer version having been completed meanwhile."""
    row = await db.get_cad_submission(submission_id)
    if row is None or row["user_id"] != device["user_id"]:
        raise _error(404, "Submission not found")
    if row["result"] is None:
        _require_storage()
        if row["part_archived_at"] is not None:
            raise part_files._conflict(db.PartArchivedError())
        problem = None
        for f in row["files"]:
            problem = await part_files.upload_problem(
                f"parts/{row['part_id']}/{f['file_id']}", f["kind"], f["size_bytes"],
            )
            if problem:
                problem = f"{f['filename']}: {problem}"
                break
        if problem:
            result, keys = await db.fail_cad_submission(submission_id, problem)
            await part_files._discard(keys)
        else:
            try:
                result, notice, keys = await db.finish_cad_submission(submission_id, device["user_id"])
            except db.PartArchivedError as e:
                raise part_files._conflict(e)
            except db.UploadMissingError:
                raise _error(409, "An upload was lost. Send the submission again.")
            await part_files._discard(keys)
            if notice:
                push_notify.notify_part_drawing(*notice)
        row = await db.get_cad_submission(submission_id)
    if row["result"]["status"] == "failed":
        raise _error(400, row["result"]["reason"])
    return await _answer(row)
