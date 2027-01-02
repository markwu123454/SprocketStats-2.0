"""The dashboard's "This week": Monday to Monday in the team's time zone."""

from datetime import datetime, timezone

from core.push_notify import TEAM_TZ
from endpoints.attendance import _week_bounds


def local(*args):
    return datetime(*args, tzinfo=TEAM_TZ)


def test_a_sunday_evening_meeting_is_still_this_week():
    # Sunday Jan 3, 6 PM Pacific is already Monday in UTC.
    start, end = _week_bounds(datetime(2027, 1, 4, 2, tzinfo=timezone.utc))
    assert (start, end) == (local(2026, 12, 28), local(2027, 1, 4))


def test_the_week_ends_at_local_midnight_across_daylight_saving():
    start, end = _week_bounds(local(2027, 3, 10, 12))
    assert (start, end) == (local(2027, 3, 8), local(2027, 3, 15))
    assert end.utcoffset() != start.utcoffset()
