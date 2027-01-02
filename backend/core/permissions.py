"""Role → policy definitions and lookup helpers.

This module is the single source of truth for what each role *is* and *can do*.
Every role maps to a nested "policy object" that bundles two kinds of thing:

  * access permissions — e.g. ``control_panel.view`` (can this role open the
    Control Panel), and
  * role attributes / metadata — e.g. ``label`` (display name) and
    ``school_info.required`` (does onboarding ask this role for grade/team year).

Keeping both in one object means a role has exactly one definition instead of
flags scattered across the frontend and backend. The structure is intentionally
a nested dict so values can be booleans, numbers, strings, or further nesting
without changing the shape of callers.

This module is deliberately pure: it has no FastAPI / request dependencies so it
stays trivially testable. The request-time enforcement dependency
(``require_access``) lives in ``core.security`` where ``get_current_user``
is available, to avoid a circular import.
"""

from collections.abc import Mapping
from datetime import datetime, timezone
from typing import Any

# Moderation-authority specs, shared by role definitions below. `can_moderate`
# governs who may approve/unapprove, ban/unban, and (for Leads) edit the profile
# of whom — one scope for all of them. `all` = any target; `subteam` = targets whose level is in
# `target_levels` and whose subteam matches the actor's, plus any role listed in
# `extra_roles` (subteam-agnostic, e.g. alumni). See `can_role_moderate`.
_MODERATE_ALL: dict[str, Any] = {"scope": "all"}
_MODERATE_SUBTEAM: dict[str, Any] = {"scope": "subteam", "target_levels": ["member"], "extra_roles": ["alumni"]}

# Email domain every student role's account must use (enforced at onboarding).
STUDENT_EMAIL_DOMAIN = "stu.wvusd.org"

# Each role → its full policy object. `control_panel.view` is an access
# permission; `school_info.required` and `label` are role attributes. `level` /
# `subteam` place the role in the org (subteam is None for team-wide roles);
# `requires_approval` marks a role that can't be used until an approver signs off
# (enforced at /auth/me); `student` marks a student role, whose account email
# must be on the school domain (see `STUDENT_EMAIL_DOMAIN`); `can_moderate` is
# this role's moderation authority.
#
# What a role may see, each enforced on the server (the menus only mirror it):
#   * `meetings.details` -- agendas and absence reports. Without it a role gets
#     meeting times and purposes only.
#   * `events.details` -- event hubs (itinerary, packing list, roster with
#     phone numbers, live match data) and event check-in. Without it a role
#     gets the schedule's names, dates and types only.
#   * `leaderboards.view` -- the attendance and task leaderboards.
#   * `scouting.view` -- the Scouting page and its labeling data.
#   * `tasks.view` -- read the task board; `tasks.participate` -- create,
#     claim, join, move, review and comment on tasks; `tasks.assign` -- the
#     authority set (see `has_task_authority`).
#   * `parts.view` -- read parts; `parts.edit` -- create and edit them;
#     and mark them ready to make; `parts.make` -- record shop progress;
#     `parts.release` -- archive and restore. Linking parts to a task also
#     follows the task's own rules. Any member who takes part in tasks may be a
#     part's designer, maker or helper, hand either role on and write on the part
#     (see `may_be_on_part`); `parts.release` also adds or removes other helpers,
#     deletes other people's notes and hands on an installed part.
# Visitors need no approval, so anyone with a Google account can be one: their
# policy grants none of the above.
ROLE_DEFINITIONS: dict[str, dict[str, Any]] = {
    "cad_member":           {"label": "CAD Member",           "level": "member", "subteam": "cad",           "requires_approval": False, "student": True, "school_info": {"required": True},  "attendance": {"view": True},  "control_panel": {"view": False}, "tasks": {"view": True, "assign": False, "participate": True}, "meetings": {"details": True}, "events": {"details": True}, "leaderboards": {"view": True}, "scouting": {"view": True}, "parts": {"view": True, "edit": True, "make": False, "release": False}},
    "cad_lead":             {"label": "CAD Lead",             "level": "lead",   "subteam": "cad",           "requires_approval": True, "student": True,  "can_moderate": _MODERATE_SUBTEAM, "school_info": {"required": True},  "attendance": {"view": True},  "control_panel": {"view": True, "meeting_agenda": True, "notifications": True}, "tasks": {"view": True, "assign": True, "participate": True}, "meetings": {"details": True}, "events": {"details": True, "edit": True}, "leaderboards": {"view": True}, "scouting": {"view": True}, "parts": {"view": True, "edit": True, "make": True, "release": True}},
    "manufacturing_member": {"label": "Manufacturing Member", "level": "member", "subteam": "manufacturing", "requires_approval": False, "student": True, "school_info": {"required": True},  "attendance": {"view": True},  "control_panel": {"view": False}, "tasks": {"view": True, "assign": False, "participate": True}, "meetings": {"details": True}, "events": {"details": True}, "leaderboards": {"view": True}, "scouting": {"view": True}, "parts": {"view": True, "edit": True, "make": True, "release": False}},
    "manufacturing_lead":   {"label": "Manufacturing Lead",   "level": "lead",   "subteam": "manufacturing", "requires_approval": True, "student": True,  "can_moderate": _MODERATE_SUBTEAM, "school_info": {"required": True},  "attendance": {"view": True},  "control_panel": {"view": True, "meeting_agenda": True, "notifications": True}, "tasks": {"view": True, "assign": True, "participate": True}, "meetings": {"details": True}, "events": {"details": True, "edit": True}, "leaderboards": {"view": True}, "scouting": {"view": True}, "parts": {"view": True, "edit": True, "make": True, "release": True}},
    "programming_member":   {"label": "Programming Member",   "level": "member", "subteam": "programming",   "requires_approval": False, "student": True, "school_info": {"required": True},  "attendance": {"view": True},  "control_panel": {"view": False}, "tasks": {"view": True, "assign": False, "participate": True}, "meetings": {"details": True}, "events": {"details": True}, "leaderboards": {"view": True}, "scouting": {"view": True}, "parts": {"view": True, "edit": False, "make": False, "release": False}},
    "programming_lead":     {"label": "Programming Lead",     "level": "lead",   "subteam": "programming",   "requires_approval": True, "student": True,  "can_moderate": _MODERATE_SUBTEAM, "school_info": {"required": True},  "attendance": {"view": True},  "control_panel": {"view": True, "meeting_agenda": True, "notifications": True}, "tasks": {"view": True, "assign": True, "participate": True}, "meetings": {"details": True}, "events": {"details": True, "edit": True}, "leaderboards": {"view": True}, "scouting": {"view": True}, "parts": {"view": True, "edit": True, "make": True, "release": True}},
    "scouting_member":      {"label": "Scouting Member",      "level": "member", "subteam": "scouting",      "requires_approval": False, "student": True, "school_info": {"required": True},  "attendance": {"view": True},  "control_panel": {"view": False}, "tasks": {"view": True, "assign": False, "participate": True}, "kiosk": {"authorize": True}, "meetings": {"details": True}, "events": {"details": True}, "leaderboards": {"view": True}, "scouting": {"view": True}, "parts": {"view": True, "edit": False, "make": False, "release": False}},
    "scouting_lead":        {"label": "Scouting Lead",        "level": "lead",   "subteam": "scouting",      "requires_approval": True, "student": True,  "can_moderate": _MODERATE_ALL, "school_info": {"required": True},  "attendance": {"view": True},  "control_panel": {"view": True, "meeting_time": True, "meeting_agenda": True, "upcoming_event": True, "members": True, "notifications": True}, "tasks": {"view": True, "assign": True, "participate": True}, "meetings": {"details": True}, "events": {"details": True, "edit": True}, "kiosk": {"authorize": True}, "leaderboards": {"view": True}, "scouting": {"view": True}, "parts": {"view": True, "edit": True, "make": True, "release": True}},
    "publicity_member":     {"label": "Publicity Member",     "level": "member", "subteam": "publicity",     "requires_approval": False, "student": True, "school_info": {"required": True},  "attendance": {"view": True},  "control_panel": {"view": False}, "tasks": {"view": True, "assign": False, "participate": True}, "meetings": {"details": True}, "events": {"details": True}, "leaderboards": {"view": True}, "scouting": {"view": True}, "parts": {"view": True, "edit": False, "make": False, "release": False}},
    "publicity_lead":       {"label": "Publicity Lead",       "level": "lead",   "subteam": "publicity",     "requires_approval": True, "student": True,  "can_moderate": _MODERATE_SUBTEAM, "school_info": {"required": True},  "attendance": {"view": True},  "control_panel": {"view": True, "meeting_agenda": True, "notifications": True}, "tasks": {"view": True, "assign": True, "participate": True}, "meetings": {"details": True}, "events": {"details": True, "edit": True}, "leaderboards": {"view": True}, "scouting": {"view": True}, "parts": {"view": True, "edit": True, "make": True, "release": True}},
    "operations_member":    {"label": "Operations Member",    "level": "member", "subteam": "operations",    "requires_approval": False, "student": True, "school_info": {"required": True},  "attendance": {"view": True},  "control_panel": {"view": False}, "tasks": {"view": True, "assign": False, "participate": True}, "meetings": {"details": True}, "events": {"details": True}, "leaderboards": {"view": True}, "scouting": {"view": True}, "parts": {"view": True, "edit": False, "make": False, "release": False}},
    "operations_lead":      {"label": "Operations Lead",      "level": "lead",   "subteam": "operations",    "requires_approval": True, "student": True,  "can_moderate": _MODERATE_SUBTEAM, "school_info": {"required": True},  "attendance": {"view": True},  "control_panel": {"view": True, "meeting_agenda": True, "notifications": True}, "tasks": {"view": True, "assign": True, "participate": True}, "meetings": {"details": True}, "events": {"details": True, "edit": True}, "leaderboards": {"view": True}, "scouting": {"view": True}, "parts": {"view": True, "edit": True, "make": True, "release": True}},
    "outreach_member":      {"label": "Outreach Member",      "level": "member", "subteam": "outreach",      "requires_approval": False, "student": True, "school_info": {"required": True},  "attendance": {"view": True},  "control_panel": {"view": False}, "tasks": {"view": True, "assign": False, "participate": True}, "meetings": {"details": True}, "events": {"details": True}, "leaderboards": {"view": True}, "scouting": {"view": True}, "parts": {"view": True, "edit": False, "make": False, "release": False}},
    "outreach_lead":        {"label": "Outreach Lead",        "level": "lead",   "subteam": "outreach",      "requires_approval": True, "student": True,  "can_moderate": _MODERATE_SUBTEAM, "school_info": {"required": True},  "attendance": {"view": True},  "control_panel": {"view": True, "meeting_agenda": True, "notifications": True}, "tasks": {"view": True, "assign": True, "participate": True}, "meetings": {"details": True}, "events": {"details": True, "edit": True}, "leaderboards": {"view": True}, "scouting": {"view": True}, "parts": {"view": True, "edit": True, "make": True, "release": True}},
    "captain":              {"label": "Captain",              "level": "captain", "subteam": None,           "requires_approval": True, "student": True,  "can_moderate": _MODERATE_ALL,     "school_info": {"required": True},  "attendance": {"view": True},  "control_panel": {"view": True, "meeting_time": True, "meeting_agenda": True, "upcoming_event": True, "members": True, "notifications": True}, "tasks": {"view": True, "assign": True, "participate": True}, "meetings": {"details": True}, "events": {"details": True, "edit": True}, "kiosk": {"authorize": True}, "leaderboards": {"view": True}, "scouting": {"view": True}, "parts": {"view": True, "edit": True, "make": True, "release": True}},
    "mentor":               {"label": "Mentor",               "level": "mentor",  "subteam": None,           "requires_approval": True, "student": False,  "can_moderate": _MODERATE_ALL,     "school_info": {"required": False}, "attendance": {"view": False}, "control_panel": {"view": True, "meeting_time": True, "meeting_agenda": True, "upcoming_event": True, "members": True, "notifications": True}, "tasks": {"view": True, "assign": True, "participate": True}, "meetings": {"details": True}, "events": {"details": True, "edit": True}, "leaderboards": {"view": True}, "scouting": {"view": True}, "parts": {"view": True, "edit": True, "make": True, "release": True}},
    "alumni":               {"label": "Alumni",               "level": "alumni",  "subteam": None,           "requires_approval": False, "student": False, "school_info": {"required": False}, "attendance": {"view": False}, "control_panel": {"view": False}, "tasks": {"view": True, "assign": False, "participate": False}, "meetings": {"details": True}, "events": {"details": True}, "leaderboards": {"view": True}, "parts": {"view": True, "edit": False, "make": False, "release": False}},
    "visitor":              {"label": "Visitor",              "level": "visitor", "subteam": None,           "requires_approval": False, "student": False, "school_info": {"required": False}, "attendance": {"view": False}, "control_panel": {"view": False}, "tasks": {"view": False, "assign": False, "participate": False}, "parts": {"view": False, "edit": False, "make": False, "release": False}},
}


def get_permissions_for_role(role: str | None) -> dict[str, Any]:
    """Return the full policy object for a role.

    Users hold a single role (see ``users.role``), so this is a direct lookup
    with no merging. Returns an empty dict for an unknown or missing role, which
    makes every downstream ``can(...)`` check evaluate to ``False`` — i.e. an
    unrecognised role is treated as having no permissions.

    :param role: The role slug (e.g. ``"scouting_lead"``) or ``None``.
    :returns: The role's policy object, or ``{}`` if the role is unknown/``None``.
    """
    if not role:
        return {}
    return ROLE_DEFINITIONS.get(role, {})


def get_perm(perms: dict[str, Any] | None, path: str) -> Any:
    """Safely read a value from a policy object by dotted path.

    Walks a ``"a.b.c"`` path through the nested policy dict, returning ``None``
    the moment any segment is missing rather than raising ``KeyError`` /
    ``TypeError``. This is the only supported way to read nested policy values —
    callers must never index the dict directly, so a missing branch can never
    crash a request.

    :param perms: A policy object (e.g. from :func:`get_permissions_for_role`).
    :param path: Dotted key path, e.g. ``"control_panel.view"``.
    :returns: The value at ``path``, or ``None`` if any segment is absent.
    """
    node: Any = perms
    for key in path.split("."):
        if not isinstance(node, dict) or key not in node:
            return None
        node = node[key]
    return node


def can(perms: dict[str, Any] | None, path: str) -> bool:
    """Return whether a policy grants a boolean capability at ``path``.

    Thin truthiness wrapper over :func:`get_perm` for the common yes/no case,
    e.g. ``can(perms, "control_panel.view")``. A missing path is ``False``.

    :param perms: A policy object.
    :param path: Dotted capability path, e.g. ``"control_panel.view"``.
    :returns: ``True`` if the value at ``path`` is truthy, else ``False``.
    """
    return bool(get_perm(perms, path))


def role_requires_approval(role: str | None) -> bool:
    """Return whether ``role`` may not be used until an approver signs off.

    Reads the ``requires_approval`` attribute from :data:`ROLE_DEFINITIONS`. This
    is the single gate that ``/auth/me`` consults to block an onboarded-but-not-yet
    -approved user. An unknown/``None`` role is treated as not requiring approval
    (it has no powers to protect anyway).

    :param role: The role slug, or ``None``.
    :returns: ``True`` if the role is locked behind approval, else ``False``.
    """
    return bool(get_perm(get_permissions_for_role(role), "requires_approval"))


def can_see_parts(person) -> bool:
    """Whether a `users` row is an approved, onboarded, unbanned account that can
    see parts."""
    return (
        bool(person["onboarding_complete"])
        and person["banned_at"] is None
        and not (role_requires_approval(person["role"]) and person["approved_by"] is None)
        and can(get_permissions_for_role(person["role"]), "parts.view")
    )


# Holding all of these lets someone be on a part. It gives no say over the
# part's stage or count, so it isn't limited to the people who design or make.
PART_WORK = ("tasks.participate", "parts.view")


def may_be_on_part(person) -> bool:
    """Whether a `users` row is a member who can see parts."""
    perms = get_permissions_for_role(person["role"])
    return can_see_parts(person) and all(can(perms, path) for path in PART_WORK)


def role_is_student(role: str | None) -> bool:
    """Return whether ``role`` is a student role (every role but mentor/alumni/visitor).

    Reads the ``student`` attribute from :data:`ROLE_DEFINITIONS`. Student roles
    may only be chosen by accounts whose email is on :data:`STUDENT_EMAIL_DOMAIN`.
    An unknown/``None`` role is not a student role.

    :param role: The role slug, or ``None``.
    :returns: ``True`` if the role is a student role, else ``False``.
    """
    return bool(get_perm(get_permissions_for_role(role), "student"))


def email_allowed_for_role(email: str | None, role: str | None) -> bool:
    """Return whether an account with ``email`` may take ``role``.

    Student roles require an ``@`` :data:`STUDENT_EMAIL_DOMAIN` address
    (case-insensitive); every other role accepts any email.

    :param email: The account's email address, or ``None``.
    :param role: The role slug, or ``None``.
    :returns: ``True`` if the email satisfies the role's requirement, else ``False``.
    """
    if not role_is_student(role):
        return True
    return (email or "").strip().lower().endswith("@" + STUDENT_EMAIL_DOMAIN)


def has_moderation_authority(role: str | None) -> bool:
    """Return whether ``role`` may moderate (approve/ban) at least someone.

    True when the role carries a ``can_moderate`` spec (Captains, Mentors, and
    Leads). Used to admit Leads to the member roster (where they can moderate and
    edit their own subteam) alongside the roles that hold ``control_panel.members``
    (Captains, Mentors, Scouting Lead), who can edit anyone.

    :param role: The role slug, or ``None``.
    :returns: ``True`` if the role has any moderation authority, else ``False``.
    """
    return get_perm(get_permissions_for_role(role), "can_moderate") is not None


def has_task_authority(role: str | None) -> bool:
    """Return whether ``role`` is in the Task Assignments authority set.

    The authority set (every ``*_lead``, ``captain``, and ``mentor``) may assign
    or reassign a task to anyone, edit/delete any task, and unreview a done task.
    Members are not in it, though they can still view, create, claim, and review
    tasks (``tasks.participate``); alumni may only view them (see ``"tasks"`` on
    each role's policy object). Thin
    truthiness wrapper over ``tasks.assign``, kept as a named helper so callers
    read as intent ("is this an authority-set member?") rather than a raw path.

    :param role: The role slug, or ``None``.
    :returns: ``True`` if the role holds ``tasks.assign``, else ``False``.
    """
    return can(get_permissions_for_role(role), "tasks.assign")


def task_buckets() -> list[str]:
    """Return every valid Task Assignments bucket slug, ``"general"`` last.

    Derived from the distinct ``subteam`` values in :data:`ROLE_DEFINITIONS`
    (in declaration order, de-duplicated) so the valid-bucket set can never drift
    from the roles that actually exist -- adding a subteam later needs no
    separate bucket list to update. ``"captains"`` and ``"general"`` are appended
    as the buckets with no corresponding subteam. This is the authoritative list endpoints
    validate an incoming ``bucket`` against; there is deliberately no DB CHECK
    constraint mirroring it, so it stays a pure-Python edit.

    :returns: E.g. ``["cad", "manufacturing", ..., "outreach", "captains", "general"]``.
    """
    subteams: list[str] = []
    for defn in ROLE_DEFINITIONS.values():
        subteam = get_perm(defn, "subteam")
        if subteam and subteam not in subteams:
            subteams.append(subteam)
    return [*subteams, "captains", "general"]


def can_role_moderate(actor_role: str | None, target_role: str | None) -> bool:
    """Return whether ``actor_role`` may moderate a user holding ``target_role``.

    Moderation covers approve/unapprove, ban/unban, and (for Leads) editing a
    member's profile (not their role) — all share this one scope. Evaluates the actor's ``can_moderate`` spec against the target's role:

      * no spec → ``False`` (members/alumni can't moderate);
      * ``scope == "all"`` → ``True`` (Captains/Mentors moderate anyone);
      * ``scope == "subteam"`` → ``True`` if the target role is in ``extra_roles``
        (e.g. alumni), or the target's ``level`` is in ``target_levels`` *and* its
        ``subteam`` equals the actor's (Leads moderate their own subteam's members).

    This is authority only; it deliberately does not check whether the actor is
    themselves approved (enforcement is at ``/auth/me`` for now).

    :param actor_role: The role performing the action.
    :param target_role: The role of the user being acted on.
    :returns: ``True`` if the action is within the actor's scope, else ``False``.
    """
    spec = get_perm(get_permissions_for_role(actor_role), "can_moderate")
    if not isinstance(spec, dict):
        return False
    if spec.get("scope") == "all":
        return True
    if spec.get("scope") == "subteam":
        if target_role in spec.get("extra_roles", []):
            return True
        target = get_permissions_for_role(target_role)
        actor = get_permissions_for_role(actor_role)
        return (
            get_perm(target, "level") in spec.get("target_levels", [])
            and get_perm(target, "subteam") is not None
            and get_perm(target, "subteam") == get_perm(actor, "subteam")
        )
    return False


# Coarse seniority ranking, keyed by a role's ``level``, for deciding who may
# edit whose *authored content* (e.g. dashboard notices). This is distinct from
# ``can_moderate`` (which is about moderating *people*, subteam-scoped): here we
# only compare authority to edit a resource. Members/alumni have no authoring
# authority (0); leads are peers (1); captains and mentors sit above them (2).
_LEVEL_RANKS: dict[str, int] = {"member": 0, "alumni": 0, "visitor": 0, "lead": 1, "captain": 2, "mentor": 2}


def role_rank(role: str | None) -> int:
    """Return the content-authority rank of ``role`` (higher = more senior).

    Derived from the role's ``level`` in :data:`ROLE_DEFINITIONS`: members/alumni
    ``0``, leads ``1``, captains/mentors ``2``. An unknown/``None`` role — or one
    whose level isn't ranked — is ``0`` (no authority).

    :param role: The role slug, or ``None``.
    :returns: The role's authority rank.
    """
    level = get_perm(get_permissions_for_role(role), "level")
    return _LEVEL_RANKS.get(level, 0)


def can_edit_authored(actor_role: str | None, author_role: str | None) -> bool:
    """Return whether ``actor_role`` may edit content authored by ``author_role``.

    True when the actor's authority rank is at least the author's, so peers of
    equal seniority can edit each other's work (a lead may edit another lead's
    notice) and seniors can edit juniors' — but a junior cannot edit a senior's
    (a lead may not edit a captain's/mentor's notice). Editing one's own content
    always holds (equal rank). An unknown author ranks ``0``, so anyone with the
    authoring capability can edit orphaned content.

    :param actor_role: The role attempting the edit.
    :param author_role: The role that authored the content.
    :returns: ``True`` if the edit is within the actor's authority, else ``False``.
    """
    return role_rank(actor_role) >= role_rank(author_role)


def has_absence_view(role: str | None) -> bool:
    """Return whether ``role`` may see other members' meeting absences at all
    (leads, captains, mentors)."""
    return get_perm(get_permissions_for_role(role), "level") in ("lead", "captain", "mentor")


def tracks_attendance(role: str | None) -> bool:
    """Return whether members holding ``role`` are expected at meetings and so
    appear on the Control Panel attendance page (the ``attendance.view`` roles:
    students, leads and captains -- not mentors, alumni or visitors)."""
    return bool(get_perm(get_permissions_for_role(role), "attendance.view"))


def sees_whole_team(role: str | None) -> bool:
    """Return whether ``role`` oversees attendance for the whole team rather
    than one subteam: captains, mentors, and any lead whose moderation scope is
    ``all`` (the Scouting Lead)."""
    perms = get_permissions_for_role(role)
    if get_perm(perms, "level") in ("captain", "mentor"):
        return True
    return get_perm(perms, "level") == "lead" and get_perm(perms, "can_moderate.scope") == "all"


def can_view_absence(viewer_role: str | None, absentee_role: str | None) -> bool:
    """Return whether a viewer may see an absence reported by ``absentee_role``.

    Whole-team roles (see :func:`sees_whole_team`) see everyone's; other leads
    see absentees in their own subteam. A user's own absence is always visible
    to them, but that is the endpoint's concern, not this helper's.
    """
    if sees_whole_team(viewer_role):
        return True
    viewer = get_permissions_for_role(viewer_role)
    level = get_perm(viewer, "level")
    if level == "lead":
        subteam = get_perm(viewer, "subteam")
        return subteam is not None and get_perm(get_permissions_for_role(absentee_role), "subteam") == subteam
    return False


def absence_push_roles(absentee_role: str | None) -> list[str]:
    """Roles that get a push when ``absentee_role`` reports an absence.

    A subteam member notifies their own subteam's lead(s); a lead notifies the
    captain(s); anyone else notifies nobody. Narrower than ``can_view_absence``.
    """
    absentee = get_permissions_for_role(absentee_role)
    level = get_perm(absentee, "level")
    if level == "member" and get_perm(absentee, "subteam") is not None:
        subteam = get_perm(absentee, "subteam")
        return [
            r for r, d in ROLE_DEFINITIONS.items()
            if get_perm(d, "level") == "lead" and get_perm(d, "subteam") == subteam
        ]
    if level == "lead":
        return [r for r, d in ROLE_DEFINITIONS.items() if get_perm(d, "level") == "captain"]
    return []


def role_catalog() -> list[dict[str, Any]]:
    """Return the public list of roles for the onboarding picker and roster UI.

    During onboarding the user is authenticated but has not chosen a role yet,
    so the frontend needs metadata for *every* role up front (which ``/auth/me``
    cannot provide, as it only knows the current user's role). The Members roster
    also uses this to place each row (``level``/``subteam``) when deciding whether
    the current user may moderate it. Derived from :data:`ROLE_DEFINITIONS`,
    preserving its declaration order.

    :returns: A list of ``{"value", "label", "school_info_required", "level",
        "subteam", "requires_approval", "student"}`` dicts.
    """
    return [
        {
            "value": role,
            "label": defn.get("label", role),
            "school_info_required": bool(get_perm(defn, "school_info.required")),
            "level": get_perm(defn, "level"),
            "subteam": get_perm(defn, "subteam"),
            "requires_approval": bool(get_perm(defn, "requires_approval")),
            "student": bool(get_perm(defn, "student")),
        }
        for role, defn in ROLE_DEFINITIONS.items()
    ]


def kiosk_grant_active(user: Mapping[str, Any] | None, now: datetime | None = None) -> bool:
    """Whether a member holds a live per-member kiosk grant (Members page → Kiosk access).

    Separate from the role policy: a grant adds ``kiosk.authorize`` to one
    member until ``kiosk_access_until`` passes, or indefinitely when
    ``kiosk_access_no_end`` is set.
    """
    if not user:
        return False
    if user.get("kiosk_access_no_end"):
        return True
    until = user.get("kiosk_access_until")
    return until is not None and until > (now or datetime.now(timezone.utc))


def can_operate_kiosk(user: Mapping[str, Any] | None) -> bool:
    """``kiosk.authorize`` from the member's role, or from a live per-member grant."""
    if not user:
        return False
    return can(get_permissions_for_role(user.get("role")), "kiosk.authorize") or kiosk_grant_active(user)


def permissions_for_user(user: Mapping[str, Any] | None) -> dict[str, Any]:
    """The role policy with a live kiosk grant folded in as ``kiosk.authorize``."""
    perms = get_permissions_for_role(user.get("role") if user else None)
    if kiosk_grant_active(user) and not can(perms, "kiosk.authorize"):
        perms = {**perms, "kiosk": {**(perms.get("kiosk") or {}), "authorize": True}}
    return perms


__all__ = [
    "STUDENT_EMAIL_DOMAIN",
    "ROLE_DEFINITIONS",
    "get_permissions_for_role",
    "get_perm",
    "kiosk_grant_active",
    "can_operate_kiosk",
    "permissions_for_user",
    "can",
    "role_requires_approval",
    "role_is_student",
    "email_allowed_for_role",
    "has_moderation_authority",
    "has_task_authority",
    "task_buckets",
    "can_role_moderate",
    "role_rank",
    "can_edit_authored",
    "has_absence_view",
    "can_view_absence",
    "sees_whole_team",
    "tracks_attendance",
    "absence_push_roles",
    "role_catalog",
]
