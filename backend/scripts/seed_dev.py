"""Fill the dev database with made-up team data for trying the app out.

Run from the repository root:

    uv run --project backend --env-file backend/.env python backend/scripts/seed_dev.py
    uv run --project backend --env-file backend/.env python backend/scripts/seed_dev.py --remove

What it adds, all around fake members whose ids start with ``seed-`` (emails at
example.com, so they can never sign in with Google; use the dev sign-in):

* about 40 members: a captain, mentors, a lead and members per subteam (Manufacturing has 15), alumni
  and visitors, including two pending approval, two banned, one who hasn't
  finished onboarding, two with kiosk access, and a few tags
* six weeks of past meetings plus two upcoming weeks, with check-ins (so the
  attendance leaderboard has numbers) and some absences
* about 40 tasks in every status, with contributors and notes
* two dozen parts in every stage and process (two archived), several linked to
  those tasks, each with a designer, some with a maker, helpers, a handoff
  history and questions with their answers
* fifteen inventory items: some running low, one on order, one out, one holding a part's spares
* three in-app notifications with responses, and two push messages with
  delivery logs
* check-ins on the rosters of two events

The banned members are deliberately on tasks, rosters, notifications and the
attendance records, so banning and unbanning can be seen working everywhere.

Re-running replaces everything it added before (same data each time: the random
generator is seeded). ``--remove`` only deletes it. Real accounts are never
touched. Refuses to run unless ``ENV=development``.
"""

import argparse
import asyncio
import os
import random
import sys
from datetime import date, datetime, time, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from db.connection import DB_NAME, close_pool, db_connection, ensure_dev_database  # noqa: E402

PREFIX = "seed-"
TZ = ZoneInfo("America/Los_Angeles")
rng = random.Random(3473)

SUBTEAMS = ["cad", "manufacturing", "programming", "scouting", "publicity", "operations", "outreach"]
GRADES = ["freshman", "sophomore", "junior", "senior"]

FIRST = ["Aarav", "Maya", "Ethan", "Sofia", "Lucas", "Chloe", "Noah", "Ava", "Leo", "Isla", "Kai", "Zoe",
         "Mateo", "Emma", "Ryan", "Nora", "Arjun", "Lily", "Owen", "Mia", "Daniel", "Hana", "Jonah", "Elena",
         "Felix", "Grace", "Omar", "Ruby", "Theo", "Ana", "Sam", "Iris"]
LAST = ["Patel", "Nguyen", "Garcia", "Kim", "Chen", "Rivera", "Okafor", "Singh", "Lopez", "Tanaka", "Haddad",
        "Kowalski", "Fischer", "Moreno", "Sato", "Ibrahim", "Brooks", "Park", "Silva", "Novak"]

AREAS = {
    "cad": ["Drivetrain", "Intake", "Elevator", "Bumpers"],
    "manufacturing": ["CNC", "Lathe", "Assembly", "Shop"],
    "programming": ["Autonomous", "Vision", "Swerve", "Dashboard"],
    "scouting": ["App", "Strategy", "Pit scouting"],
    "publicity": ["Social media", "Video", "Website"],
    "operations": ["Travel", "Budget", "Inventory"],
    "outreach": ["FLL", "Demos", "Sponsors"],
    "general": ["General", "Competition prep"],
}
TASK_TITLES = {
    "cad": ["Model the intake rollers", "Revise elevator carriage", "Add bumper mounts to the frame",
            "Export drawings for the gearbox plates", "Check clearances on the arm pivot"],
    "manufacturing": ["Cut the drivetrain side plates", "Turn new axle spacers", "Restock rivets and bolts",
                      "Tap the elevator tube ends", "Clean and oil the CNC"],
    "programming": ["Tune swerve module PID", "Write a two-piece auto", "Fix the vision pipeline latency",
                    "Add a driver dashboard for shooter speed", "Log battery voltage per match"],
    "scouting": ["Update the scouting form for this season", "Train new scouts", "Build the pick list sheet",
                 "Test offline sync in the app"],
    "publicity": ["Post build-week recap", "Edit the robot reveal video", "Update the sponsor page",
                  "Photograph the new robot"],
    "operations": ["Book hotel rooms for regionals", "Collect travel forms", "Order spare batteries",
                   "Reconcile the parts budget"],
    "outreach": ["Plan the FLL mentoring night", "Schedule the library demo", "Write sponsor thank-you notes",
                 "Prepare the STEM fair booth"],
    "general": ["Clean the shop before the open house", "Pack the pit cart", "Label every toolbox",
                "Make a safety glasses checklist"],
}
NOTES = ["Started on this, should be done by Friday.", "Blocked on parts, waiting for the order.",
         "Can someone check my numbers?", "Looks good, just fix the tolerance on the second plate.",
         "Pushed a first version.", "I can help with this after school tomorrow.",
         "Needs a review before we cut anything.", "Done, moving it to review."]
ABSENCE_REASONS = ["Doctor's appointment", "Family event", "Exam the next day", "Sick", "Club conflict",
                   "Out of town", ""]


# (number, name, subsystem, material, process, qty_needed, qty_made, stage, creator).
# The number is the last block of "3473-<season>-<number>"; None has no number.
PARTS = [
    (101, "Drivetrain side plate", "Drivetrain", "6061 aluminum", "cnc_router", 4, 4, "installed", "cad-lead"),
    (102, "Drivetrain cross tube", "Drivetrain", "6061 tube", "manual", 3, 3, "made", "cad-1"),
    (103, "Wheel axle", "Drivetrain", "7075 aluminum", "lathe", 6, 2, "making", "manufacturing-lead"),
    (104, "Axle spacer", "Drivetrain", "Delrin", "lathe", 12, 12, "made", "manufacturing-1"),
    (105, "Bearing block", "Drivetrain", "6061 aluminum", "mill", 8, 0, "ready", "cad-1"),
    (None, "Battery strap", "Drivetrain", "Nylon webbing", "other", 1, 0, "ready", "captain"),
    (201, "Intake roller", "Intake", "Polycarbonate tube", "manual", 2, 1, "making", "cad-1"),
    (202, "Intake side plate", "Intake", "1/4in polycarbonate", "cnc_router", 2, 0, "ready", "cad-lead"),
    (203, "Roller pulley", "Intake", "PETG", "print_3d", 4, 4, "installed", "cad-2"),
    (204, "Intake pivot shaft", "Intake", "Hex shaft", "lathe", 2, 0, "design", "cad-2"),
    (None, "Intake hardstop", "Intake", "TPU", "print_3d", 2, 0, "design", "scouting-lead"),
    (301, "Elevator carriage plate", "Elevator", "6061 aluminum", "mill", 2, 0, "design", "cad-lead"),
    (302, "Elevator upright", "Elevator", "2x1 tube", "manual", 2, 2, "installed", "manufacturing-1"),
    (303, "Elevator gusset", "Elevator", "5052 sheet", "laser", 8, 5, "making", "manufacturing-2"),
    (304, "Carriage bearing spacer", "Elevator", "PETG", "print_3d", 8, 0, "ready", "cad-1"),
    (305, "Chain tensioner", "Elevator", "6061 aluminum", "mill", 2, 2, "made", "mentor-1"),
    (401, "Bumper bracket", "Bumpers", "6061 aluminum", "cnc_router", 8, 0, "ready", "cad-2"),
    (402, "Bumper backing board", "Bumpers", "Plywood", "cnc_router", 4, 4, "made", "manufacturing-3"),
    (None, "Bumper number plate", "Bumpers", None, None, 4, 0, "design", "captain"),
    (501, "Gearbox plate", "Gearbox", "6061 aluminum", "cnc_router", 2, 0, "design", "scouting-lead"),
    (502, "Gearbox standoff", "Gearbox", "7075 aluminum", "lathe", 4, 6, "made", "manufacturing-lead"),
    (503, "Encoder mount", "Gearbox", "PETG", "print_3d", 2, 2, "installed", "cad-1"),
    (601, "Electronics belly pan", "General", "1/8in polycarbonate", "laser", 1, 0, "making", "cad-lead"),
    (602, "Old climber hook", "Climber", "6061 aluminum", "mill", 2, 0, "design", "cad-lead"),
    (None, "Prototype flywheel guard", "Shooter", "1/8in polycarbonate", "cnc_router", 1, 1, "made", "mentor-1"),
]
ARCHIVED_PARTS = {"Old climber hook", "Prototype flywheel guard"}
# Task title -> the parts on it. Some tasks have several, and one part is on two.
TASK_PARTS = {
    "Cut the drivetrain side plates": ["Drivetrain side plate", "Drivetrain cross tube", "Bearing block"],
    "Turn new axle spacers": ["Axle spacer", "Wheel axle"],
    "Model the intake rollers": ["Intake roller", "Intake side plate", "Roller pulley", "Intake hardstop"],
    "Revise elevator carriage": ["Elevator carriage plate", "Carriage bearing spacer", "Elevator gusset"],
    "Tap the elevator tube ends": ["Elevator upright", "Elevator gusset"],
    "Add bumper mounts to the frame": ["Bumper bracket"],
    "Export drawings for the gearbox plates": ["Gearbox plate", "Gearbox standoff", "Encoder mount"],
}
# Part name -> who is making it, then the helpers. Nobody is making the rest.
# The banned scouting lead counts as nobody wherever they appear.
PART_MAKERS = {
    "Drivetrain side plate": ["manufacturing-6"],
    "Drivetrain cross tube": ["cad-1"],
    "Wheel axle": ["manufacturing-1", "manufacturing-2", "manufacturing-3"],
    "Axle spacer": ["manufacturing-1"],
    "Intake roller": ["cad-1", "cad-2"],
    "Intake side plate": ["cad-lead", "manufacturing-4", "scouting-lead"],
    "Elevator gusset": ["manufacturing-2", "cad-1"],
    "Bumper backing board": ["manufacturing-3"],
    "Gearbox plate": ["scouting-lead"],
    "Gearbox standoff": ["manufacturing-lead", "mentor-1"],
    "Electronics belly pan": ["captain", "manufacturing-5"],
}
# A part's designer is whoever added it, unless PART_HANDOFFS gave it on.
# Part name -> (role, who had it before, note) for the parts that changed hands.
# The maker or designer after the change is the one above.
PART_HANDOFFS = {
    "Wheel axle": [("maker", "cad-1", "Stock is cut, two left to turn.")],
    "Gearbox standoff": [("maker", "manufacturing-4", None)],
    "Elevator gusset": [("designer", "manufacturing-2", "CAD has the newest drawing now.")],
}
# Who designs it now, where that isn't who added it.
PART_DESIGNERS = {"Elevator gusset": "cad-2"}
# Part name -> (author, what they wrote), oldest first.
PART_NOTES = {
    "Wheel axle": [
        ("manufacturing-1", "Is the snap ring groove 0.9 mm or 1 mm wide?"),
        ("manufacturing-lead", "1 mm. The drawing is right, the sketch on the whiteboard isn't."),
    ],
    "Elevator gusset": [
        ("manufacturing-2", "Can the two small holes be 4 mm so we use the same bit for all of them?"),
        ("cad-2", "Yes, go ahead. I'll update the drawing tonight."),
        ("manufacturing-2", "Thanks, cutting the rest now."),
    ],
    "Intake side plate": [
        ("manufacturing-4", "Which face goes toward the rollers?"),
    ],
    "Bearing block": [
        ("manufacturing-7", "Do these need a chamfer on the bore?"),
        ("cad-1", "A small one, just enough to start the bearing by hand."),
    ],
}

# Part name -> (who reported it, what's wrong, who marked it fixed or None).
PART_PROBLEMS = {
    "Wheel axle": ("manufacturing-2", "The drawing gives two different lengths for the shoulder.", None),
    "Bearing block": ("manufacturing-7", "The bore comes out 0.2 mm tight on the mill.", None),
    "Gearbox plate": ("manufacturing-1", "Two holes overlap the pocket.", "cad-lead"),
}
# Task title -> days from today it is due, so the parts on it have a date to work to.
PART_TASK_DUE = {
    "Cut the drivetrain side plates": -3,
    "Turn new axle spacers": 2,
    "Model the intake rollers": 11,
    "Revise elevator carriage": 5,
    "Tap the elevator tube ends": 8,
    "Export drawings for the gearbox plates": 18,
}

# (name, quantity, location, low_at, link, note, spare_of, on_order, added_by). The
# quantity is what is there now; a few get some history below.
INVENTORY = [
    ("608 bearing", 14, "Bin A1", 8, "https://example.com/608-bearing", None, None, False, "manufacturing-lead"),
    ("Flanged hex bearing, 1/2in", 3, "Bin A2", 10, "https://example.com/hex-bearing", None, None, False, "cad-lead"),
    ("1/4-20 x 3/4in button head screws", 120, "Bolt wall, row 2", 50, None, None, None, False, "manufacturing-1"),
    ("10-32 nylock nuts", 18, "Bolt wall, row 3", 40, None, None, None, False, "manufacturing-1"),
    ("M3 x 10 screws", 64, "Bolt wall, row 5", 20, None, "For the encoders and small boards", None, False, "cad-1"),
    ("3/16in rivets", 35, "Bolt wall, row 6", 100, "https://example.com/rivets", None, None, True, "captain"),
    ("Brushless motor", 0, "Electronics cabinet", 1, "https://example.com/motor", None, None, False, "captain"),
    ("Motor controller", 4, "Electronics cabinet", 2, None, "Check the firmware before installing", None, False, "mentor-1"),
    ("12V battery", 6, "Charging cart", 4, None, None, None, False, "mentor-1"),
    ("1/2in hex shaft, 3 ft", 5, "Stock rack", 2, "https://example.com/hex-shaft", None, None, False, "manufacturing-lead"),
    ("2x1 aluminum tube, 6 ft", 2, "Stock rack", 3, None, "0.0625 wall", None, False, "manufacturing-lead"),
    ("1/4in polycarbonate, 2x4 ft", 3, "Stock rack", 1, None, None, None, False, "manufacturing-2"),
    ("PETG filament, 1 kg", 2, "Printer shelf", 1, None, None, None, False, "cad-2"),
    ("Zip ties, 8in", 200, "Pit cart", None, None, None, None, False, "manufacturing-3"),
    ("Axle spacer", 5, "Spares tote", None, None, None, "Axle spacer", False, "manufacturing-1"),
]
# Name -> the changes that led to its quantity, oldest first.
INVENTORY_HISTORY = {
    "608 bearing": [20, -4, -2],
    "10-32 nylock nuts": [60, -30, -12],
    "Brushless motor": [2, -1, -1],
}


def member(uid, first, last, role, *, grade=None, year=None, approved=True, banned=False,
           onboarded=True, kiosk=None, first_team=None):
    return {
        "id": PREFIX + uid, "first": first, "last": last, "role": role, "grade": grade, "year": year,
        "approved": approved, "banned": banned, "onboarded": onboarded, "kiosk": kiosk, "first_team": first_team,
    }


def build_members() -> list[dict]:
    names = iter(rng.sample([(f, l) for f in FIRST for l in LAST], 60))
    people = [
        member("captain", "Priya", "Raman", "captain", grade="senior", year="year_4"),
        member("mentor-1", "David", "Okonkwo", "mentor"),
        member("mentor-2", "Laura", "Bennett", "mentor"),
    ]
    for team in SUBTEAMS:
        f, l = next(names)
        # Two leads are still waiting for approval.
        people.append(member(f"{team}-lead", f, l, f"{team}_lead", grade=rng.choice(GRADES[2:]),
                             year=rng.choice(["year_2", "year_3"]), approved=team not in ("publicity", "outreach")))
        # Manufacturing is the big one (a lead and 14 members) so the pages get tried with a full group.
        count = rng.choice([2, 3])
        if team == "manufacturing":
            count = 14
        for i in range(count):
            f, l = next(names)
            people.append(member(f"{team}-{i + 1}", f, l, f"{team}_member", grade=rng.choice(GRADES),
                                 year=rng.choice(["year_1", "year_1", "year_2", "year_3"])))
    for i in range(2):
        f, l = next(names)
        people.append(member(f"alum-{i + 1}", f, l, "alumni"))
    f, l = next(names)
    people.append(member("visitor-1", f, l, "visitor", first_team=("FTC", 16072)))
    f, l = next(names)
    people.append(member("visitor-2", f, l, "visitor"))
    f, l = next(names)
    people.append(member("new-signup", f, l, None, onboarded=False, approved=False))

    by_id = {p["id"]: p for p in people}
    # Banned: a programming member and the scouting lead, both busy elsewhere in the data.
    by_id[PREFIX + "programming-1"]["banned"] = True
    by_id[PREFIX + "scouting-lead"]["banned"] = True
    # Kiosk access granted from the Members page: one open-ended, one for the afternoon.
    by_id[PREFIX + "operations-1"]["kiosk"] = "no_end"
    by_id[PREFIX + "manufacturing-1"]["kiosk"] = "2h"
    return people


def is_student(p) -> bool:
    return p["role"] is not None and p["role"] not in ("mentor", "alumni", "visitor")


def subteam(p) -> str | None:
    role = p["role"] or ""
    return role.rsplit("_", 1)[0] if role.endswith(("_lead", "_member")) else None


async def remove(conn) -> None:
    """Delete every row the seed added (in foreign-key order), leaving real accounts alone."""
    seed = PREFIX + "%"
    await conn.execute("DELETE FROM notification_responses WHERE user_id LIKE $1", seed)
    await conn.execute("DELETE FROM notifications WHERE created_by LIKE $1", seed)
    await conn.execute("DELETE FROM push_messages WHERE created_by LIKE $1", seed)
    await conn.execute("DELETE FROM push_delivery_logs WHERE user_id LIKE $1", seed)
    await conn.execute("DELETE FROM tasks WHERE created_by LIKE $1", seed)
    await conn.execute("DELETE FROM inventory_items WHERE created_by LIKE $1", seed)
    await conn.execute("DELETE FROM parts WHERE created_by LIKE $1", seed)
    await conn.execute("DELETE FROM attendance WHERE user_id LIKE $1", seed)
    await conn.execute("DELETE FROM meeting_hours WHERE created_by LIKE $1", seed)
    await conn.execute("DELETE FROM event_roster WHERE user_id LIKE $1", seed)
    await conn.execute("DELETE FROM users WHERE id LIKE $1", seed)


async def insert_members(conn, people) -> None:
    captain = PREFIX + "captain"
    now = datetime.now(TZ)
    for p in people:
        name = f'{p["first"]} {p["last"]}'
        kiosk_until = now + timedelta(hours=2) if p["kiosk"] == "2h" else None
        program, number = p["first_team"] or (None, None)
        await conn.execute(
            """
            INSERT INTO users (id, email, name, given_name, display_name, role, onboarding_complete,
                               grade, team_year, banned_at, kiosk_access_until, kiosk_access_no_end,
                               first_program, first_team_number, created_at)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
            """,
            p["id"], f'{p["id"]}@example.com', name if p["onboarded"] else None,
            p["first"] if p["onboarded"] else None, p["first"] if p["onboarded"] else None,
            p["role"], p["onboarded"], p["grade"], p["year"],
            now - timedelta(days=rng.randint(1, 9)) if p["banned"] else None,
            kiosk_until, p["kiosk"] == "no_end", program, number,
            now - timedelta(days=rng.randint(30, 200)),
        )
    # Approvals point at the captain, so they go in once every row exists.
    for p in people:
        if p["approved"] and p["onboarded"]:
            await conn.execute("UPDATE users SET approved_by = $2 WHERE id = $1",
                               p["id"], p["id"] if p["id"] == captain else captain)
    tags = {"captain": ["drive_team"], "programming-lead": ["drive_team"], "cad-1": ["drive_team"],
            "operations-lead": ["safety_captain"], "mentor-1": ["first_aid"], "programming-1": ["drive_team"]}
    for uid, ts in tags.items():
        for tag in ts:
            await conn.execute("INSERT INTO user_tags (user_id, tag, assigned_by) VALUES ($1, $2, $3)",
                               PREFIX + uid, tag, captain)


def meeting_slots(today: date):
    """Mon/Wed/Fri afternoons and Saturday mornings, six weeks back and two forward."""
    start = today - timedelta(weeks=6)
    for offset in range((today + timedelta(weeks=2) - start).days):
        day = start + timedelta(days=offset)
        if day.weekday() in (0, 2, 4):
            yield day, time(15, 30), time(18, 0), "Build", 1.0
        elif day.weekday() == 5:
            yield day, time(9, 0), time(13, 0), "Saturday build", 1.5


async def insert_meetings(conn, people) -> None:
    captain = PREFIX + "captain"
    now = datetime.now(TZ)
    attendees = [p for p in people if p["onboarded"] and (is_student(p) or p["role"] == "mentor")]
    # How reliably each person shows up.
    reliability = {p["id"]: rng.uniform(0.45, 0.95) for p in attendees}
    agendas = ["Finish the intake prototype\nDrive practice at 5", "Safety talk\nSubteam work time",
               "Design review for the elevator", "Scouting training in room 204", ""]
    for day, t0, t1, purpose, mult in meeting_slots(now.date()):
        start, end = datetime.combine(day, t0, TZ), datetime.combine(day, t1, TZ)
        meeting_id = await conn.fetchval(
            """
            INSERT INTO meeting_hours (created_by, start_time, end_time, meeting_purpose, hours_multiplier, agenda)
            VALUES ($1, $2, $3, $4, $5, $6) RETURNING id
            """,
            captain, start, end, purpose, mult, rng.choice(agendas),
        )
        if end < now:
            for p in attendees:
                if rng.random() > reliability[p["id"]]:
                    if rng.random() < 0.3:
                        await conn.execute(
                            "INSERT INTO meeting_absences (meeting_id, user_id, reason) VALUES ($1, $2, $3)",
                            meeting_id, p["id"], rng.choice(ABSENCE_REASONS))
                    continue
                checkin = start + timedelta(minutes=rng.randint(-10, 30))
                checkout = end + timedelta(minutes=rng.randint(-40, 20))
                await conn.execute(
                    """
                    INSERT INTO attendance (user_id, checkin_time, checkout_time, source, checkout_method)
                    VALUES ($1, $2, $3, 'kiosk', $4)
                    """,
                    p["id"], checkin, checkout, "self" if rng.random() < 0.2 else "kiosk",
                )
        elif start > now and rng.random() < 0.5:
            for p in rng.sample(attendees, rng.randint(1, 4)):
                await conn.execute(
                    "INSERT INTO meeting_absences (meeting_id, user_id, reason) VALUES ($1, $2, $3)",
                    meeting_id, p["id"], rng.choice(ABSENCE_REASONS))


async def insert_tasks(conn, people) -> int:
    active = [p for p in people if p["onboarded"] and is_student(p)]
    leads = {subteam(p): p for p in people if (p["role"] or "").endswith("_lead")}
    captain = PREFIX + "captain"
    banned = [p["id"] for p in people if p["banned"]]
    today = date.today()
    count = 0
    statuses = ["todo"] * 3 + ["doing"] * 3 + ["review"] * 2 + ["done"] * 3
    for bucket, titles in TASK_TITLES.items():
        for title in titles:
            team = [p for p in active if subteam(p) == bucket] or active
            status = rng.choice(statuses)
            creator = (leads.get(bucket) or {"id": captain})["id"]
            assignee = None if status == "todo" and rng.random() < 0.6 else rng.choice(team)["id"]
            finished = assignee if status in ("review", "done") else None
            reviewer = rng.choice([creator, captain]) if status == "done" else None
            if reviewer == finished:
                reviewer = captain if finished != captain else PREFIX + "mentor-1"
            task_id = await conn.fetchval(
                """
                INSERT INTO tasks (title, area, bucket, priority, status, assignee_id, due_date, created_by,
                                   finished_by, reviewed_by, created_at)
                VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING id
                """,
                title, rng.choice(AREAS[bucket]), bucket,
                rng.choices(["low", "med", "high", "critical"], [3, 5, 3, 1])[0], status, assignee,
                today + timedelta(days=rng.randint(-10, 21)) if rng.random() < 0.7 else None, creator,
                finished, reviewer, datetime.now(TZ) - timedelta(days=rng.randint(1, 40)),
            )
            count += 1
            people_on_it = {assignee} if assignee else set()
            if assignee:
                for helper in rng.sample(team, min(len(team), rng.randint(0, 2))):
                    if helper["id"] != assignee:
                        await conn.execute("INSERT INTO task_contributors (task_id, user_id) VALUES ($1, $2)",
                                           task_id, helper["id"])
                        people_on_it.add(helper["id"])
            authors = list(people_on_it | {creator})
            for _ in range(rng.randint(0, 3)):
                await conn.execute(
                    "INSERT INTO task_notes (task_id, author_id, body, created_at) VALUES ($1, $2, $3, $4)",
                    task_id, rng.choice(authors), rng.choice(NOTES),
                    datetime.now(TZ) - timedelta(hours=rng.randint(1, 300)))
    # Make sure the banned members are on the board: one claimed task each, a
    # finished one, a contribution and a note, so hiding them is visible.
    b1, b2 = banned
    rows = await conn.fetch("SELECT id FROM tasks WHERE created_by LIKE $1 ORDER BY title", PREFIX + "%")
    claimed, finished, helped = rows[0]["id"], rows[1]["id"], rows[2]["id"]
    await conn.execute("UPDATE tasks SET assignee_id = $2, status = 'doing', finished_by = NULL, reviewed_by = NULL "
                       "WHERE id = $1", claimed, b1)
    await conn.execute("UPDATE tasks SET assignee_id = $2, status = 'done', finished_by = $2, reviewed_by = $3 "
                       "WHERE id = $1", finished, b2, captain)
    await conn.execute("UPDATE tasks SET assignee_id = COALESCE(assignee_id, $2) WHERE id = $1", helped, captain)
    await conn.execute(
        "INSERT INTO task_contributors (task_id, user_id) SELECT $1, $2 FROM tasks "
        "WHERE id = $1 AND assignee_id IS DISTINCT FROM $2 ON CONFLICT DO NOTHING", helped, b1)
    await conn.execute("INSERT INTO task_notes (task_id, author_id, body) VALUES ($1, $2, $3)",
                       helped, b1, "I'll take the wiring part of this.")
    return count


async def insert_parts(conn) -> int:
    now = datetime.now(TZ)
    # A season is named for the year it competes in and starts in September.
    season = now.year + (now.month >= 9)
    ids = {}
    for age, (number, name, subsystem, material, process, needed, made, stage, creator) in enumerate(PARTS):
        created = now - timedelta(days=len(PARTS) - age)
        ids[name] = await conn.fetchval(
            """
            INSERT INTO parts (part_number, name, season, subsystem, material, process, qty_needed, qty_made,
                               stage, created_by, designer_id, archived_at, created_at, updated_at)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $13) RETURNING id
            """,
            None if number is None else f"3473-{season % 100:02d}-{number}", name, season, subsystem,
            material, process, needed, made, stage, PREFIX + creator,
            PREFIX + PART_DESIGNERS.get(name, creator),
            now if name in ARCHIVED_PARTS else None, created,
        )
    await conn.execute(
        "UPDATE tasks SET uses_parts = true WHERE title = ANY($1::text[]) AND created_by LIKE $2",
        list(TASK_PARTS), PREFIX + "%")
    for title, names in TASK_PARTS.items():
        for name in names:
            await conn.execute(
                "INSERT INTO task_parts (task_id, part_id, added_by) "
                "SELECT id, $2, $3 FROM tasks WHERE title = $1 AND created_by LIKE $4",
                title, ids[name], PREFIX + "captain", PREFIX + "%")
    for name, (maker, *helpers) in PART_MAKERS.items():
        await conn.execute("UPDATE parts SET maker_id = $2 WHERE id = $1", ids[name], PREFIX + maker)
        # One transaction has one now(), so the position keeps the listed order.
        for position, helper in enumerate(helpers):
            await conn.execute(
                "INSERT INTO part_contributors (part_id, user_id, added_at) VALUES ($1, $2, $3)",
                ids[name], PREFIX + helper, now + timedelta(microseconds=position))
    creators = {part[1]: part[-1] for part in PARTS}
    current = {"maker": {name: people[0] for name, people in PART_MAKERS.items()},
               "designer": {**creators, **PART_DESIGNERS}}
    for name in ids:
        changes = PART_HANDOFFS.get(name, [])
        history = []
        for role, before, note in changes:
            # The maker before had claimed it; the first designer is no handoff.
            if role == "maker":
                history.append((role, None, before, before, None, now - timedelta(days=3)))
            history.append((role, before, current[role][name], before, note, now - timedelta(days=1)))
        if name in PART_MAKERS and "maker" not in {role for role, _, _ in changes}:
            maker = current["maker"][name]
            history.append(("maker", None, maker, maker, None, now - timedelta(days=3)))
        for role, before, after, by, why, at in history:
            await conn.execute(
                "INSERT INTO part_handoffs (part_id, role, from_user, to_user, by_user, note, created_at) "
                "VALUES ($1, $2, $3, $4, $5, $6, $7)",
                ids[name], role, before and PREFIX + before, PREFIX + after, PREFIX + by, why, at)
    for name, notes in PART_NOTES.items():
        for position, (author, body) in enumerate(notes):
            await conn.execute(
                "INSERT INTO part_notes (part_id, author_id, body, created_at) VALUES ($1, $2, $3, $4)",
                ids[name], PREFIX + author, body, now - timedelta(hours=2 * (len(notes) - position)))
    for name, (author, body, fixer) in PART_PROBLEMS.items():
        await conn.execute(
            "INSERT INTO part_notes (part_id, author_id, body, is_problem, resolved_at, resolved_by, created_at) "
            "VALUES ($1, $2, $3, true, $4, $5, $6)",
            ids[name], PREFIX + author, body, now - timedelta(minutes=10) if fixer else None,
            fixer and PREFIX + fixer, now - timedelta(minutes=30))
    for title, days in PART_TASK_DUE.items():
        await conn.execute(
            "UPDATE tasks SET due_date = $2 WHERE title = $1 AND created_by LIKE $3",
            title, now.date() + timedelta(days=days), PREFIX + "%")
    return len(ids)


async def insert_inventory(conn) -> int:
    now = datetime.now(TZ)
    for name, quantity, location, low_at, link, note, spare_of, on_order, adder in INVENTORY:
        history = INVENTORY_HISTORY.get(name, [quantity] if quantity else [])
        assert sum(history) == quantity, name
        item_id = await conn.fetchval(
            """
            INSERT INTO inventory_items (name, quantity, location, low_at, link, note, part_id,
                                         ordered_at, ordered_by, created_by, created_at, updated_at)
            VALUES ($1, $2, $3, $4, $5, $6,
                    (SELECT id FROM parts WHERE name = $7 AND created_by LIKE $8 AND archived_at IS NULL),
                    $9, $10, $11, $12, $12) RETURNING id
            """,
            name, quantity, location, low_at, link, note, spare_of, PREFIX + "%",
            now - timedelta(days=2) if on_order else None, PREFIX + "manufacturing-lead" if on_order else None,
            PREFIX + adder, now - timedelta(days=len(history) + 3),
        )
        left = 0
        for age, delta in enumerate(history):
            left += delta
            await conn.execute(
                "INSERT INTO inventory_changes (item_id, delta, quantity_after, by_user, created_at) "
                "VALUES ($1, $2, $3, $4, $5)",
                item_id, delta, left, PREFIX + adder, now - timedelta(days=len(history) - age))
    return len(INVENTORY)


async def insert_notifications(conn, people) -> None:
    captain = PREFIX + "captain"
    onboarded = [p for p in people if p["onboarded"]]
    students = [p for p in onboarded if is_student(p)]
    student_roles = sorted({p["role"] for p in students})
    notices = [
        ("Permission slips for the regional", "Has a parent signed your travel permission slip?",
         student_roles, ["Yes, signed", "Not yet"], "single", students),
        ("Team shirt size", "Pick your shirt size for this season's order.",
         [], ["S", "M", "L", "XL"], "single", onboarded),
        ("Read the updated shop safety rules", "Please read the new safety rules before your next shop day.",
         [], [], "single", onboarded),
    ]
    for title, body, roles, options, mode, audience in notices:
        nid = await conn.fetchval(
            """
            INSERT INTO notifications (title, body, target_roles, response_options, response_mode, created_by, created_at)
            VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id
            """,
            title, body, roles, options, mode, captain, datetime.now(TZ) - timedelta(days=rng.randint(1, 14)))
        responders = [p for p in audience if rng.random() < 0.65 or p["banned"]]
        for p in responders:
            await conn.execute(
                "INSERT INTO notification_responses (notification_id, user_id, response, responded_at) "
                "VALUES ($1, $2, $3, $4)",
                nid, p["id"], [rng.choice(options)] if options else [],
                datetime.now(TZ) - timedelta(hours=rng.randint(1, 200)))

    pushes = [("Meeting moved to the cafeteria", "Today's meeting is in the cafeteria; the shop is being cleaned."),
              ("Robot reveal tonight", "Livestream starts at 7 on the team channel.")]
    for title, body in pushes:
        targets = [p for p in onboarded if rng.random() < 0.8 or p["banned"]]
        pid = await conn.fetchval(
            "INSERT INTO push_messages (title, body, sent_count, created_by, created_at) "
            "VALUES ($1, $2, $3, $4, $5) RETURNING id",
            title, body, len(targets), captain, datetime.now(TZ) - timedelta(days=rng.randint(1, 10)))
        for p in targets:
            await conn.execute(
                "INSERT INTO push_delivery_logs (push_message_id, user_id, endpoint, status) VALUES ($1, $2, $3, $4)",
                pid, p["id"], f"https://push.example.com/{p['id']}",
                rng.choices(["delivered", "failed", "sent"], [8, 1, 1])[0])


async def insert_rosters(conn, people) -> list[str]:
    events = await conn.fetch(
        "SELECT hub_key, start_time, end_time FROM events WHERE end_time IS NOT NULL AND checkin_enabled "
        "ORDER BY start_time LIMIT 2")
    going = [p for p in people if p["onboarded"] and (is_student(p) or p["role"] == "mentor")]
    for ev in events:
        first, last = date.fromisoformat(ev["start_time"][:10]), date.fromisoformat(ev["end_time"][:10])
        days = [(first + timedelta(days=i)).isoformat() for i in range((last - first).days + 1)]
        for p in [p for p in going if rng.random() < 0.6 or p["banned"]]:
            role = "mentor" if p["role"] == "mentor" else rng.choices(["attending", "drive_team", "pit_crew"], [6, 1, 2])[0]
            await conn.execute(
                "INSERT INTO event_roster (event_key, user_id, display_name, role, phone, days) "
                "VALUES ($1, $2, $3, $4, $5, $6)",
                ev["hub_key"], p["id"], f'{p["first"]} {p["last"]}', role,
                f"(626) 555-{rng.randint(1000, 9999)}" if rng.random() < 0.5 else None,
                rng.sample(days, rng.randint(1, len(days))) if len(days) > 1 else days)
    return [ev["hub_key"] for ev in events]


async def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--remove", action="store_true", help="only delete what the seed added")
    args = parser.parse_args()
    if os.environ.get("ENV") != "development":
        sys.exit("Refusing to run: ENV is not 'development'. This script is for the dev database only.")

    try:
        try:
            await ensure_dev_database()
        except RuntimeError as e:
            sys.exit(str(e))
        async with db_connection(DB_NAME) as conn:
            async with conn.transaction():
                await remove(conn)
                if args.remove:
                    print("Removed the seeded data.")
                    return
                people = build_members()
                await insert_members(conn, people)
                await insert_meetings(conn, people)
                tasks = await insert_tasks(conn, people)
                parts = await insert_parts(conn)
                items = await insert_inventory(conn)
                await insert_notifications(conn, people)
                events = await insert_rosters(conn, people)
            summary = await conn.fetchrow(
                """
                SELECT (SELECT count(*) FROM users WHERE id LIKE $1) AS members,
                       (SELECT count(*) FROM meeting_hours WHERE created_by LIKE $1) AS meetings,
                       (SELECT count(*) FROM attendance WHERE user_id LIKE $1) AS checkins,
                       (SELECT count(*) FROM meeting_absences WHERE user_id LIKE $1) AS absences
                """, PREFIX + "%")
        print(f"Seeded {summary['members']} members, {summary['meetings']} meetings, {summary['checkins']} check-ins, "
              f"{summary['absences']} absences, {tasks} tasks, {parts} parts, {items} inventory items, 3 notifications, 2 pushes, rosters on {', '.join(events)}.")
        print("Banned: seed-programming-1, seed-scouting-lead. Remove it all with --remove.")
    finally:
        await close_pool()


if __name__ == "__main__":
    asyncio.run(main())
