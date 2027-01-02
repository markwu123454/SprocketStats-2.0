"""Problems on a part, the pushes the shop gets, and the dates it works to.

Runs on the store of test_part_people, whose writes are db's own SQL.
"""

import asyncio
from datetime import date

import pytest

import db
from core import push_notify
from db import push_outbox, schema
from test_part_people import (  # noqa: F401 (app and store are fixtures)
    BOSS, ME, OTHER, _progress, _say, app, store,
)
from test_parts_endpoints import ALUMNI, CAD, LEAD, PROGRAMMER, SHOP, VISITOR, _as


def _report(app, user, part, body="The bore is 1mm over"):
    return _as(app, user).post(f"/parts/{part}/notes", json={"body": body, "problem": True})


def _resolve(app, user, part, note, resolved=True):
    return _as(app, user).post(f"/parts/{part}/notes/{note}/resolve", json={"resolved": resolved})


def _problems(app, part):
    return _as(app, CAD).get(f"/parts/{part}").json()["problem_count"]


# ── Problems ────────────────────────────────────────────────────────────

def test_a_problem_is_a_note_with_a_flag_and_blocks_nothing(app, store):
    part = store.made_by(maker=ME, designer_id=OTHER, stage="making")
    note = _report(app, SHOP, part).json()
    assert (note["is_problem"], note["resolved_at"], note["resolved_by_name"]) == (True, None, None)
    assert _problems(app, part) == 1 and store.parts[part]["stage"] == "making"
    assert _progress(app, SHOP, part, expected_stage="making", stage="made").status_code == 200
    assert _say(app, SHOP, part).json()["is_problem"] is False
    assert _problems(app, part) == 1


def test_fixing_and_reopening_may_be_repeated(app, store):
    part = store.add_part(stage="making")
    note = _report(app, SHOP, part).json()["id"]
    store.pushes.clear()
    fixed = _resolve(app, CAD, part, note).json()
    assert fixed["resolved_at"] and fixed["resolved_by_name"] == store.users[OTHER]["display_name"]
    assert _problems(app, part) == 0 and len(store.pushes) == 1
    again = _resolve(app, LEAD, part, note).json()
    assert again["resolved_by_name"] == fixed["resolved_by_name"] and len(store.pushes) == 1
    opened = _resolve(app, CAD, part, note, False).json()
    assert (opened["resolved_at"], opened["resolved_by_name"]) == (None, None)
    assert _problems(app, part) == 1 and len(store.pushes) == 1


@pytest.mark.parametrize("user, code", [
    (SHOP, 200), (CAD, 200), (PROGRAMMER, 200), (LEAD, 200), (ALUMNI, 403), (VISITOR, 403),
])
def test_who_may_report_and_mark_fixed(app, store, user, code):
    part = store.add_part()
    note = store.add_note(part, ME, is_problem=True)
    assert _report(app, user, part).status_code == code
    assert _resolve(app, user, part, note).status_code == code


def test_only_this_parts_problems_can_be_resolved(app, store):
    part, other = store.add_part(), store.add_part(name="Other")
    question = store.add_note(part, ME)
    elsewhere = store.add_note(other, ME, is_problem=True)
    for note in (question, elsewhere):
        assert _resolve(app, SHOP, part, note).status_code == 404
    store.parts[other]["archived_at"] = date(2027, 1, 1)
    assert _resolve(app, SHOP, other, elsewhere).status_code == 409


def test_a_banned_authors_problem_does_not_count_and_a_banned_fixer_is_not_named(app, store):
    part = store.add_part()
    store.add_note(part, ME, is_problem=True)
    fixed = store.add_note(part, OTHER, is_problem=True)
    assert _resolve(app, SHOP, part, fixed).json()["resolved_by_name"]
    store.ban(ME)
    assert _problems(app, part) == 0
    [note] = _as(app, LEAD).get(f"/parts/{part}/notes").json()
    assert note["resolved_at"] and note["resolved_by_name"] is None


# ── Who is told ─────────────────────────────────────────────────────────

def test_a_problem_goes_to_the_people_of_a_question_instead_of_it(app, store):
    part = store.made_by(maker=ME, designer_id=OTHER, name="Plate")
    _report(app, SHOP, part, "Too thick")
    assert store.pushes == [(
        [OTHER], "part_update", "Problem with Plate", "Too thick",
        f"/parts?part={part}&questions=1", f"part-notes-{part}",
    )]


def test_fixed_goes_to_whoever_reported_it(app, store):
    part = store.made_by(maker=ME, designer_id=OTHER, name="Plate")
    note = _report(app, SHOP, part).json()["id"]
    store.pushes.clear()
    _resolve(app, CAD, part, note)
    [(who, category, title, *_)] = store.pushes
    assert (who, category, title) == ([ME], "part_update", "Fixed: Plate")


@pytest.mark.parametrize("ban", [False, True])
def test_nobody_is_told_of_their_own_fix_or_while_banned(app, store, ban):
    part = store.add_part()
    note = store.add_note(part, ME, is_problem=True)
    if ban:
        store.users[ME]["approved_by"], store.users[ME]["role"] = None, "cad_lead"
    _resolve(app, SHOP if not ban else CAD, part, note)
    assert store.pushes == []


def test_marking_ready_tells_the_maker(app, store):
    part = store.made_by(maker=ME, stage="design", name="Plate")
    assert _progress(app, CAD, part, expected_stage="design", stage="ready").status_code == 200
    [(who, category, title, body, url, _)] = store.pushes
    assert (who, category, body, url) == ([ME], "part_update", "Plate is ready to make", f"/parts?part={part}")


@pytest.mark.parametrize("maker, actor", [(ME, SHOP), (None, CAD)])
def test_marking_ready_tells_nobody_without_another_maker(app, store, maker, actor):
    part = store.made_by(maker=maker, stage="design")
    assert _progress(app, actor, part, expected_stage="design", stage="ready").status_code == 200
    assert store.pushes == []


@pytest.mark.parametrize("change", [
    {"role": "visitor"}, {"role": "alumni"}, {"role": "cad_lead", "approved_by": None},
])
def test_a_maker_who_is_no_longer_on_the_team_is_not_told_it_is_ready(app, store, change):
    part = store.made_by(maker=ME, stage="design")
    store.users[ME].update(change)
    assert _progress(app, CAD, part, expected_stage="design", stage="ready").status_code == 200
    assert store.pushes == []


def test_alumni_get_no_part_pushes_they_could_not_switch_off(app, store):
    part = store.made_by(maker=ME, designer_id=OTHER)
    note = _report(app, SHOP, part).json()["id"]
    store.users[ME]["role"] = store.users[OTHER]["role"] = "alumni"
    store.pushes.clear()
    _say(app, LEAD, part)
    _report(app, LEAD, part)
    _resolve(app, LEAD, part, note)
    told = {user for who, *_ in store.pushes for user in who}
    assert not told & {ME, OTHER}


def test_going_back_to_ready_is_no_news(app, store):
    part = store.made_by(maker=ME, stage="making")
    assert _progress(app, LEAD, part, expected_stage="making", stage="ready").status_code == 200
    assert store.pushes == []


@pytest.mark.parametrize("stage, kind, told", [
    ("ready", "pdf", True), ("making", "dxf", True), ("making", "step", False),
    ("design", "pdf", False), ("made", "pdf", False),
])
async def test_which_new_drawings_stop_the_shop(store, stage, kind, told):
    part = store.made_by(maker=ME, helpers=[BOSS], stage=stage, name="Plate")
    _, notice = await db.confirm_part_file(store.add_upload(part, OTHER, kind=kind), OTHER)
    assert (notice and notice[1]) == (sorted([ME, BOSS]) if told else None)


async def test_the_uploader_and_the_banned_are_not_told(store):
    part = store.made_by(maker=ME, helpers=[BOSS, OTHER], stage="making")
    store.ban(OTHER)
    _, notice = await db.confirm_part_file(store.add_upload(part, ME), ME)
    assert notice[1] == [BOSS]
    alone = store.made_by(maker=ME, stage="making")
    assert (await db.confirm_part_file(store.add_upload(alone, ME), ME))[1] is None


async def test_removing_the_main_drawing_brings_an_older_one_back_and_says_so(store):
    part = store.made_by(maker=ME, stage="making")
    old, new, model = (store.add_upload(part, OTHER, kind=k) for k in ("pdf", "pdf", "step"))
    for file_id in (old, new, model):
        await db.confirm_part_file(file_id, OTHER)
    # A model, or the only drawing left, brings nothing else back.
    assert (await db.delete_part_file(model, OTHER))[1] is None
    assert (await db.delete_part_file(new, OTHER))[1][1] == [ME]
    assert (await db.delete_part_file(old, OTHER))[1] is None


async def test_removing_an_older_drawing_is_no_news(store):
    part = store.made_by(maker=ME, stage="making")
    old, new = store.add_upload(part, OTHER), store.add_upload(part, OTHER)
    await db.confirm_part_file(old, OTHER)
    await db.confirm_part_file(new, OTHER)
    assert (await db.delete_part_file(old, OTHER))[1] is None


async def test_confirming_again_and_picking_the_main_one_are_no_news(store):
    part = store.made_by(maker=ME, stage="making")
    old, new = store.add_upload(part, OTHER), store.add_upload(part, OTHER)
    await db.confirm_part_file(old, OTHER)
    await db.confirm_part_file(new, OTHER)
    assert (await db.confirm_part_file(new, OTHER))[1] is None
    assert (await db.make_main_part_file(new, OTHER))[1] is None
    assert (await db.make_main_part_file(old, OTHER))[1][1] == [ME]


async def test_a_batch_of_files_is_one_push_each_even_at_once(monkeypatch):
    """The claim is one statement (run against Postgres by hand); this stand-in
    keeps its rule, so every drawing push has to go through it under one tag."""
    claimed, queued, windows, clock = {}, [], [], [0.0]

    async def once(prefix, window, push):
        windows.append(window)
        fresh = [u for u in push.user_ids
                 if (prefix, u) not in claimed or claimed[prefix, u] <= clock[0] - window]
        claimed.update({(prefix, u): clock[0] for u in fresh})
        await asyncio.sleep(0)
        queued.extend((u, push.category, push.title, push.body, push.url, push.tag) for u in fresh)
        return len(fresh)

    async def upload(files):
        for _ in range(files):
            push_notify.notify_part_drawing({"id": "p1", "name": "Plate"}, [ME])
        await asyncio.gather(*push_notify._background_tasks)

    monkeypatch.setattr(db, "enqueue_push_once", once)
    monkeypatch.setattr(push_notify, "VAPID_PRIVATE_KEY", "x")
    monkeypatch.setattr(push_notify, "kick_outbox", lambda: None)
    sent = (ME, "part_update", "Stop and check the drawing", "Plate has a new drawing",
            "/parts?part=p1", "part-drawing-p1")
    await upload(3)
    assert queued == [sent] and set(windows) == {60.0}
    clock[0] = 59.0
    await upload(1)
    assert queued == [sent]
    clock[0] = 120.0
    await upload(1)
    assert queued == [sent, sent]


def test_the_once_only_claim_is_atomic():
    import inspect
    sql = " ".join(inspect.getsource(push_outbox.enqueue_push_once).split())
    assert "ON CONFLICT (key) DO UPDATE" in sql and "async with conn.transaction()" in sql
    assert ("WHERE push_reminders_sent.created_at <= excluded.created_at - make_interval(secs => $3) "
            "RETURNING") in sql


# ── The queries ─────────────────────────────────────────────────────────

def test_the_part_query_counts_open_problems_and_finds_the_soonest_date():
    from db import parts as parts_db
    sql = " ".join(parts_db._SELECT_PART.split())
    assert "n.is_problem AND n.resolved_at IS NULL AND nu.banned_at IS NULL) AS problem_count" in sql
    assert "SELECT min(t.due_date)" in sql and "t.status <> 'done') AS due_date" in sql
    assert (26, schema._migration_0026_part_problems) in schema._MIGRATIONS
    assert "part_update" in db.PUSH_CATEGORIES


def test_a_parts_date_is_sent_as_text(app, store):
    part = store.add_part(due_date=date(2027, 1, 13))
    body = _as(app, CAD).get(f"/parts/{part}").json()
    assert body["due_date"] == "2027-01-13"
    assert _as(app, CAD).get(f"/parts/{store.add_part()}").json()["due_date"] is None
