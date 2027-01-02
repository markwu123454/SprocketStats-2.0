import logging
import time
from datetime import datetime, timedelta, timezone

from fastapi import APIRouter, Depends, HTTPException, Response
from pydantic import BaseModel, Field

import db
from core import member_codes, qr_events
from core.attendance_rules import credited_seconds_by_member
from core.push_notify import TEAM_TZ
from core.security import require_access, require_active

logger = logging.getLogger(__name__)

router = APIRouter()

require_leaderboards = require_access(permissions="leaderboards.view")


def _week_bounds(now: datetime) -> tuple[datetime, datetime]:
    """Monday to Monday, local midnights in the team's time zone."""
    local = now.astimezone(TEAM_TZ)
    start = (local - timedelta(days=local.weekday())).replace(hour=0, minute=0, second=0, microsecond=0)
    # Wall-clock arithmetic: still midnight when daylight saving changes mid-week.
    return start, start + timedelta(days=7)


@router.get("/meetings")
async def get_meetings(_: dict = Depends(require_active)):
    start, end = _week_bounds(datetime.now(timezone.utc))
    rows = await db.list_meeting_hours(start, end)
    return [
        {
            "id": str(r["id"]),
            "start_time": r["start_time"],
            "end_time": r["end_time"],
            "meeting_purpose": r["meeting_purpose"],
        }
        for r in rows
    ]


@router.get("/leaderboard")
async def get_leaderboard(user: dict = Depends(require_leaderboards)):
    """Credited hours per member: meeting time only, weighted by how each
    session ended and by each meeting's multiplier (see core.attendance_rules).
    Members with sessions but no credited time are listed with zero."""
    entries = await db.list_all_attendance()
    checkins = await db.list_meeting_checkins()
    meetings = await db.list_all_meeting_hours()

    names: dict[str, str] = {}
    # An entry still open (abandoned ones are already filtered out) means the
    # member is checked in right now.
    checked_in: set[str] = set()
    for row in [*entries, *checkins]:
        names[row["user_id"]] = row["display_name"] or row["given_name"] or "Unknown User"
    for row in entries:
        if row["checkout_time"] is None:
            checked_in.add(row["user_id"])

    credited = credited_seconds_by_member(meetings, checkins)
    totals = {uid: credited.get(uid, 0.0) for uid in names}
    ranked = sorted(totals.items(), key=lambda kv: kv[1], reverse=True)
    return [
        {
            "user_id": uid,
            "name": names[uid],
            "total_seconds": seconds,
            "checked_in": uid in checked_in,
            "is_current_user": uid == user["sub"],
        }
        for uid, seconds in ranked
    ]


@router.get("/me")
async def get_my_attendance(user: dict = Depends(require_active)):
    rows = await db.list_attendance_for_user(user["sub"])
    return [
        {"id": r["id"], "checkin_time": r["checkin_time"], "checkout_time": r["checkout_time"]}
        for r in rows
    ]


# Attendance is only ever recorded at a kiosk: a card tap, a code countersigned
# there, or the QR below, which proves the member is standing at one. There is
# deliberately no endpoint for a member to submit their own hours.
#
# Checking *out* is the one exception: it can only end a session a kiosk
# started. Because it doesn't prove when the member left, a session ended this
# way earns only unverified credit (core.attendance_rules.UNVERIFIED_CREDIT).


@router.post("/checkout")
async def checkout(user: dict = Depends(require_active)):
    row = await db.checkout_attendance(user["sub"])
    if row is None:
        raise HTTPException(status_code=409, detail="You're not checked in")
    return {"id": row["id"], "checkin_time": row["checkin_time"], "checkout_time": row["checkout_time"]}


@router.get("/code_key")
async def get_code_key(response: Response, user: dict = Depends(require_active)):
    """The secret this member's devices use to show their rotating code offline.

    Downloaded once while signed in and online; every device of a member gets
    the same secret until ``users.code_version`` is bumped. ``server_time`` lets
    the phone correct its own clock.
    """
    row = await db.get_user(user["sub"])
    if row is None:
        raise HTTPException(status_code=404, detail="Member not found")
    if not row["onboarding_complete"]:
        raise HTTPException(status_code=403, detail="Onboarding incomplete")
    code_number = await db.ensure_code_number(row["id"])
    if code_number is None or code_number > member_codes.MAX_CODE_NUMBER:
        # The code has room for a 4-digit number; only reachable past 9,999 accounts.
        raise HTTPException(status_code=409, detail="This account can't use a member code")
    secret = member_codes.member_secret(row["id"], row["code_version"])
    response.headers["Cache-Control"] = "no-store"
    return {
        "member_id": row["id"],
        "code_number": code_number,
        "version": row["code_version"],
        "secret": member_codes.secret_b64(secret),
        "step_seconds": member_codes.STEP_SECONDS,
        "server_time": time.time(),
    }


class QrCheckinRequest(BaseModel):
    token: str = Field(min_length=1, max_length=128)


@router.post("/qr_checkin")
async def qr_checkin(body: QrCheckinRequest, user: dict = Depends(require_active)):
    """Check the signed-in member in/out by claiming a code shown on a kiosk.

    Possessing a live code proves presence at the kiosk, which is what the
    admin countersign used to establish.
    """
    row = await db.get_user(user["sub"])
    if row is None:
        raise HTTPException(status_code=404, detail="Member not found")
    if not row["onboarding_complete"]:
        raise HTTPException(status_code=403, detail="Onboarding incomplete")

    if not await db.claim_kiosk_qr_code(body.token, user["sub"]):
        raise HTTPException(status_code=410, detail="This code expired or was already used")

    attendance_status = await db.toggle_kiosk_attendance(user["sub"])
    if attendance_status is None:
        raise HTTPException(status_code=404, detail="Member not found")
    kiosk_id = await db.set_kiosk_qr_result(body.token, attendance_status)
    if kiosk_id is not None:
        # Best-effort: publish() swallows its own errors.
        await qr_events.hub.publish(kiosk_id, body.token)
    return {
        "name": row["display_name"] or row["given_name"] or "Unknown User",
        "status": attendance_status,
    }
