"""Shaping the people shown on tasks and parts."""

import json


def decode_contributors(value) -> list[dict]:
    """Normalize a joined `contributors` column into a list of dicts.

    asyncpg hands the `json_agg(...)` column back as a string; FakeStore (and
    any row already shaped in Python) hands back a list directly -- accept
    either so callers don't need to care which store produced the row.
    """
    if isinstance(value, str):
        value = json.loads(value)
    return value or []


def picture_for(viewer: dict, person_id: str | None, picture: str | None) -> str | None:
    """A person's photo as `viewer` should see it.

    The task and part queries already blank the photo of anyone who hid it from
    others (`users.hide_picture`); the viewer still sees their own, from their
    claims.
    """
    if person_id is not None and person_id == viewer.get("sub"):
        return viewer.get("picture")
    return picture
