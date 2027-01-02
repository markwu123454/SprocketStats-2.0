# Parts: implementation roadmap for agents

Code only. Bucket creation, secrets, installing the add-in and team rollout are not covered.

**Goal:** track robot parts, created by hand or sent from SolidWorks, and link any number of them to tasks.

| Phase | Result | Depends on |
| --- | --- | --- |
| 1A | Parts and task links: backend | none |
| 1B | Parts page, task UI, navigation | 1A |
| 2A | Drawings and revisions: backend | 1A |
| 2B | Drawings and revisions: frontend | 1B, 2A |
| 3 | Shop workflow | 2B |
| 4 | Add-in API and device pairing | 2A |
| 5 | SolidWorks add-in (separate repo) | 4, and its own print test |

One PR per row. Work in order; 4 may run alongside 2B or 3, but see "Shared files".

## Decisions that are settled

1. A part is the main record. Drawings belong to a part's revisions. A part needs no drawing.
2. Parts can be created by hand, from the Parts page or from inside a task.
3. Tasks and parts are many-to-many, through `task_parts`. There is no `tasks.part_id`.
4. Finishing parts never changes a task's status. Unfinished parts warn before a task goes to review, but never block it.
5. Deleting a task, or unlinking a part, never deletes the part. Parts are archived, not deleted.
6. Parts is its own tab, after Tasks.
7. On phones only, Parts replaces Leaderboards in the bottom bar for the `cad` and `manufacturing` subteams, leads included. Everyone else's bar is unchanged. The desktop sidebar shows both to everyone allowed.
8. Stock inventory (bolts, bearings, motors) is out of scope.

## Rules for every agent

- Branch from an up-to-date `main`. Don't touch unrelated working-tree changes.
- Read first: `backend/db/tasks.py`, `backend/endpoints/tasks.py`, `frontend/DESIGN_SYSTEM.md`, and the `frontend/design-system/` page for whatever you build.
- **Starting the backend runs migrations on `DATABASE_URL`.** Never start it with a new migration unless that database is a disposable development one.
- Migrations are append-only. Use the next free number; 21 is expected for Phase 1A, but check `_MIGRATIONS` first.
- New tables follow `_PUSH_OUTBOX_DDL`: one idempotent DDL constant, run by both `init_db` and the migration.
- The server enforces every permission. Frontend checks only hide controls.
- SQL goes in `backend/db/`, rules in `backend/endpoints/`. Mask banned people's names as `_SELECT_TASK` does.
- Use typed `uuid.UUID` parameters for part, revision and file ids, so a malformed id is a 422.
- Write files as UTF-8 and keep each file's existing line endings. Don't use PowerShell to write them.
- No per-card "nothing here" lines. Use `EmptyState` only when a whole list is empty.

**Gates for every PR**

| Where | Command |
| --- | --- |
| `backend/` | `pytest` |
| `frontend/` | `npx tsc -b`, `npm run lint`, `npm test`, `npm run build` |

UI work also needs a browser check at 340px and desktop width: no sideways scrolling, clipped labels or duplicate controls. If the dev server uses real data, only read.

**Shared files.** Only one agent at a time may edit: `backend/db/schema.py`, `backend/core/permissions.py`, `backend/endpoints/__init__.py`, `backend/endpoints/tasks.py`, `frontend/src/App.tsx`, `frontend/src/lib/navTabs.ts`.

---

## Phase 1A: Parts and task links, backend

### Schema

**`parts`**

| Column | Definition |
| --- | --- |
| `id` | UUID primary key, `gen_random_uuid()` |
| `part_number` | TEXT, nullable. Trimmed; blank is stored as NULL |
| `name` | TEXT NOT NULL |
| `season` | INTEGER NOT NULL |
| `subsystem` | TEXT NOT NULL DEFAULT `'General'` |
| `material`, `process`, `notes` | TEXT, nullable |
| `qty_needed` | INTEGER NOT NULL DEFAULT 1, CHECK >= 1 |
| `qty_made` | INTEGER NOT NULL DEFAULT 0, CHECK >= 0 |
| `stage` | TEXT NOT NULL DEFAULT `'design'`, CHECK in `design`, `ready`, `making`, `made`, `installed` |
| `source` | TEXT NOT NULL DEFAULT `'manual'`, CHECK in `manual`, `solidworks` |
| `created_by` | TEXT, FK `users(id)` ON DELETE SET NULL |
| `archived_at` | TIMESTAMPTZ, nullable |
| `created_at`, `updated_at` | TIMESTAMPTZ NOT NULL DEFAULT now() |

Unique index on `(season, lower(part_number))` where `part_number IS NOT NULL AND archived_at IS NULL`.

**`task_parts`**: `task_id` and `part_id` (both FK, ON DELETE CASCADE), `added_by` (FK users, ON DELETE SET NULL), `added_at`. Primary key `(task_id, part_id)`, plus an index on `part_id`.

### Permissions

Add a `parts` object to each role in `ROLE_DEFINITIONS`:

| Roles | view | edit | make | release |
| --- | --- | --- | --- | --- |
| CAD member | yes | yes | no | no |
| Manufacturing member | yes | yes | yes | no |
| Other members, alumni | yes | no | no | no |
| Every lead, captain, mentor | yes | yes | yes | yes |
| Visitor | no | no | no | no |

### API

Create `backend/db/parts.py` and `backend/endpoints/parts.py`. Export the first from `db/__init__.py` and mount the second at `/parts`.

| Route | Needs | Behavior |
| --- | --- | --- |
| `GET /parts` | `parts.view` | Non-archived parts, newest first. `?archived=true` lists archived ones |
| `GET /parts/{id}` | `parts.view` | `Part` plus `tasks: [{id, title, status}]` |
| `POST /parts` | `parts.edit` | Create a manual part |
| `PATCH /parts/{id}` | `parts.edit` | Partial edit using `exclude_unset`. Rejects `stage`, `qty_made` and `source` |
| `POST /parts/{id}/progress` | see below | `{expected_stage, stage?, qty_made?}` |
| `POST /parts/{id}/archive`, `/restore` | `parts.release` | Archive or restore |
| `GET /tasks/{id}/parts` | `tasks.view` and `parts.view` | The task's non-archived parts |
| `POST /tasks/{id}/parts` | see below | `{part_ids: [...]}`, 1 to 50. Repeats are harmless |
| `DELETE /tasks/{id}/parts/{part_id}` | see below | Unlink only; 204 |

The `/tasks/...` routes go in `endpoints/tasks.py`, where the authorization helpers are.

**`Part` response:** every column above, with ISO timestamps, plus `created_by_name` and `task_count`.

**Rules**
- `season` defaults to the current year in `TEAM_TIMEZONE`, or next year from September on.
- `subsystem` adopts existing spelling regardless of case, as `_normalize_area` does.
- `process` is one of `cnc_router`, `mill`, `lathe`, `laser`, `print_3d`, `manual`, `other`, or null. Validate in Python, with no DB CHECK.
- A duplicate part number returns 409 on create, edit and restore. Catch the unique violation; don't rely on checking first.
- Moving into or out of `design` needs `parts.edit`: anyone who edits parts marks them ready. Reaching or leaving any stage past `ready`, and `qty_made`, need `parts.make`.
- The progress update includes `WHERE stage = expected_stage`. No match on an existing part returns 409.
- Moving to `made` raises `qty_made` to at least `qty_needed`. Changing `qty_made` never changes the stage.
- Archived parts can't be edited, progressed or newly linked (409).
- Text limits (400 past them): `name` 200, `part_number`, `subsystem` and `material` 100, `notes` 5000. `part_number` is indexed, and Postgres refuses very long index entries.
- An unknown part id in a request body is a 400, in the path a 404. An archived one in a body is a 409.
- Linking and unlinking need only `tasks.participate` and `parts.view`, on any task in any status. Creating a part still needs `parts.edit`.

**Changes to tasks**
- `TaskCreate` accepts `part_ids: list[UUID] = []`. Create the task and its links in one transaction; an unknown or archived part means nothing is created.
- `_SELECT_TASK` and `_row_to_task` add `part_count` and `parts_made_count`. Ignore archived parts. Made means `made` or `installed`.
- Link and unlink bump the task's `updated_at`.

**Bootstrap:** add `parts` to `ENDPOINTS` with the `parts.view` guard, returning exactly what `GET /parts` returns.

### Tests

Use the `FakeStore` style of `test_tasks_endpoints.py`.
- Every permission in the table, and read-only alumni
- Create with and without a part number; duplicates differing only in case; the same number in two seasons
- Every stage permission, stale `expected_stage`, and the quantity rules
- One part on two tasks, several parts on one task, repeated links, unlinking
- Creating a task with a bad `part_id` leaves no task
- Existing task tests still pass with the new fields

The suite has no Postgres. Run the migration twice on a disposable database, or state in the PR that it wasn't run.

---

## Phase 1B: Parts page, task UI and navigation

### New files

| File | Purpose |
| --- | --- |
| `src/lib/partsApi.ts` | Types, labels and requests, in the style of `tasksApi.ts` |
| `src/lib/usePartBoard.ts` | Loading, permissions and mutations, in the style of `useTaskBoard.ts` |
| `src/pages/PartsPage.tsx` | List, search, filters and details |
| `src/components/parts/PartCard.tsx` | One row or card |
| `src/components/parts/PartDetail.tsx` | Facts, progress controls and linked tasks |
| `src/components/parts/PartFormSheet.tsx` | Create and edit |
| `src/components/parts/PartSearch.tsx` | Type to link a part, or make one, without leaving the field |
| `src/components/parts/StepButton.tsx` | A row's one next step, then Undo |
| `src/components/parts/TaskParts.tsx` | The Parts section of a task |

### Parts page
- Seed from `useBootstrapped("parts", null)`, then refresh, as the task board does.
- Search name and part number. Filter by stage, process and subsystem.
- The season never appears on screen. The server fills it in.
- `/parts?part=<id>` opens that part, so tasks and notifications can link to it.
- Offline shows saved parts with every write control hidden.
- The quick create form needs only a name. Number, material, process and the rest are optional.

### Tasks
- `TaskDetail.tsx`: a Parts section between contributors and notes. Tapping a part opens its details without leaving the task.
- `TaskFormSheet.tsx`, create mode: under the Parts switch, the same field as a task's details, sent as `part_ids`. Include it in the dirty check. New names are only made when the task is saved, so discarding leaves no parts; after a partial failure the ones made stay chosen.
- `PartSearch`: "Link part" opens one field in place. Choosing a match links it at once; with `parts.edit` the last choice is `Create "<text>"`, which makes and links. Enter takes an exact name first, otherwise Create, otherwise the top match. It stays open for the next one; Esc or Done closes it.
- A new part takes the task's area as its subsystem, unless the area is General.
- Each part row, here and on the Parts page, has its one next step as a button for people who may take it, then Undo for 6 seconds. The row stays where it is until Undo goes.
- "Mark all ready" shows with two or more parts in design and `parts.edit`.
- When all of a to do or in progress task's parts are made, someone who may change its status is offered "Send to review". Never automatic.
- The made count moves the stage: the first one on a ready part starts making, reaching the needed number marks it made, and dropping below it goes back to making. Never to or from design or installed.
- `TaskCard.tsx`: show "3 of 5 parts" when `part_count > 0`, otherwise nothing.
- Moving a task to review with unfinished parts asks for confirmation through `confirmDialog`. Cover `TaskDetail` and any other control that sends `status: "review"`, except the shop board.
- A part's details can add it to tasks (one tap each) and remove it, finished tasks included.
- After a part is linked, unlinked or progressed, refresh the affected task counts.

### Navigation

In `navTabs.ts`:
- Add `{ to: "/parts", label: "Parts" }` after Tasks, visible with `parts.view`. Use a lucide icon not already used for a tab.
- Add `mobileBarTabs(perms)` as the only source of the bottom bar. It returns the visible `mobile` tabs, except that when `getPerm(perms, "subteam")` is `cad` or `manufacturing`, Leaderboards is removed and Parts takes the fifth place.
- Change `isOffBarPage(pathname)` to `isOffBarPage(pathname, perms)`, based on `mobileBarTabs(perms)`. Otherwise the wrong tab is highlighted on `/leaderboards` and `/parts`.

In `AppShell.tsx`, use `mobileBarTabs(user.permissions)` for `barTabs` and pass permissions to `isOffBarPage`. The sidebar keeps using `coreTabs`. `dashboardListTabs` needs no change: it lists both pages for everyone allowed.

Add the `/parts` route in `App.tsx` under `PermGuard perm="parts.view"`. Update the tab list in `design-system/navigation.md`.

| Role | Phone bar | Current tab on `/leaderboards` | Current tab on `/parts` |
| --- | --- | --- | --- |
| CAD or manufacturing, member or lead | Dashboard, Meetings, Events, Tasks, **Parts** | Dashboard | Parts |
| Other members and leads, captain, mentor, alumni | Dashboard, Meetings, Events, Tasks, Leaderboards | Leaderboards | Dashboard |
| Visitor | Dashboard, Meetings, Events | no access | no access |

### Tests
- `navTabs.test.ts`: every row above, never more than five bar tabs, and both tabs in the sidebar and Dashboard list for CAD
- Linking: Enter order, create and link, a failure halfway, no Create without `parts.edit`
- Row steps: permissions, double taps, Undo, offline
- Task create sends `part_ids`; the review warning can be cancelled or confirmed
- Read-only and offline states hide writes

---

## Phase 2A: Drawings and revisions, backend

### Schema

**`part_revisions`**: `id`, `part_id` (FK, cascade), `label`, `status` (`draft`, `released`, `rejected`, `obsolete`), `fingerprint` (nullable), `review_note`, `created_by`, `reviewed_by`, `created_at`, `reviewed_at`.
- Unique `(part_id, lower(label))`
- Partial unique index on `part_id` where `status = 'released'`

**`part_files`**: `id`, `revision_id` (FK, cascade), `kind` (`pdf`, `dxf`, `step`), `storage_key` (unique), `filename`, `size_bytes`, `uploaded_by`, `created_at`, `confirmed_at` (NULL until checked).

### Storage

`backend/core/storage.py` wraps an S3-compatible client. Add `boto3` to `pyproject.toml`.
- Settings: `STORAGE_ENDPOINT_URL`, `STORAGE_BUCKET`, `STORAGE_ACCESS_KEY_ID`, `STORAGE_SECRET_ACCESS_KEY`. Read them lazily, and document them in `SELF_HOSTING.md`.
- Without them, `storage.enabled()` is false, file routes return 503, and all of Phase 1 still works.
- Run network calls through `asyncio.to_thread`, so they don't block the server.
- Keys are generated: `parts/{part_id}/{revision_id}/{file_id}`. Never put the user's filename in a key.
- File bytes never pass through FastAPI, apart from the small header check below.

### API

| Route | Needs | Behavior |
| --- | --- | --- |
| `GET /parts/config` | `parts.view` | `{uploads_enabled, max_file_bytes}`. Declare it before `/{id}` |
| `POST /parts/{id}/revisions` | `parts.edit` | `{label}`; creates a draft |
| `POST /parts/revisions/{id}/files` | `parts.edit` | `{filename, size_bytes}`; returns the file id, upload URL and required headers |
| `POST /parts/files/{id}/confirm` | `parts.edit` | Checks the stored file, then sets `confirmed_at` |
| `GET /parts/files/{id}/download` | `parts.view` | Redirects to a short-lived URL |
| `DELETE /parts/files/{id}` | `parts.edit` | Draft revisions only |
| `POST /parts/revisions/{id}/release` | `parts.release` | See below |
| `POST /parts/revisions/{id}/reject` | `parts.release` | Needs a note |

`GET /parts/{id}` adds `revisions`, each with its confirmed `files`. `Part` adds `released_revision` and `pending_revision_count`.

**Rules**
- Accept `.pdf`, `.dxf`, `.step` and `.stp`, up to 50 MB. Upload URLs last 10 minutes and downloads 5.
- Confirm checks the real size, and that the header matches the kind. On failure, delete the object and the row. Don't assume the upload URL enforces size.
- Release needs at least one confirmed file. In one transaction: the old released revision becomes `obsolete`, this one becomes `released`, and a part in `design` moves to `ready`.
- Released, rejected and obsolete revisions can't change. A correction is a new revision.
- PDFs open inline; DXF and STEP download. Clean filenames before using them in a header.
- When creating an upload, also clear that revision's unconfirmed files older than 24 hours.

**Tests:** fake the storage module. Cover disabled storage, wrong type, wrong size, unconfirmed files staying hidden, each permission, one released revision at a time, and release moving the stage.

---

## Phase 2B: Drawings and revisions, frontend

- `PartRevisions.tsx` in `PartDetail`: the released revision first, then drafts, then older ones collapsed.
- `PartUpload.tsx`: choose or drop several files, with progress and retry for each.
- Batch drop on the Parts page. Read `<part number>_<revision>.<ext>`, splitting on the **last** underscore. Show a review table before creating anything, and let people fix or skip unmatched rows.
- Downloads are plain links to the download route, so phone popup blocking isn't a problem.
- Release and Send back for `parts.release`. Sending back needs a note.
- Hide all upload UI when `uploads_enabled` is false. Don't cache drawings in the service worker.

**Tests:** filename parsing, a partly failed batch, retry, permission-gated controls, uploads disabled.

---

## Phase 3: Shop workflow

**Schema**
- `parts.maker_id`: FK users, ON DELETE SET NULL. Set when a part moves to `making`.
- `part_problems`: `id`, `part_id`, `reported_by`, `body`, `created_at`, `resolved_by`, `resolved_at`.

**Backend**
- `POST /parts/{id}/problems` needs `parts.make`. `POST /parts/problems/{id}/resolve` needs `parts.edit`.
- Add `part_update` to `PUSH_CATEGORIES`, and mirror it in `lib/push.ts` and the Settings list.
- Use `queue_push_later`, link to `/parts?part=<id>`, and never notify the person who acted:

| Event | Who is told |
| --- | --- |
| Draft ready for review | CAD leads |
| Released | Manufacturing members and leads |
| Sent back | The revision's creator |
| Released while the part is `making` | Its maker, worded as "stop and check" |
| Problem reported | The latest revision's creator, or the part's creator |

- A draft is ready for review once it has a confirmed file. Notify once per revision, not once per file.

**Frontend**
- A Queue view inside Parts at `/parts?view=queue`: `ready` and `making`, grouped by process. It is not a new tab.
- Manufacturing members and leads open on the queue; everyone else opens on the full list. An explicit `view` in the URL wins.
- One main action per card: Start or Made. Problem goes in the details.
- Show unresolved problems on the card.
- The shop board shows each task's part count, read-only.

**Tests:** recipients for each event, no self-notification, one notice for a multi-file revision, default view per subteam, queue grouping.

---

## Phase 4: Add-in API

### Schema
- **`cad_devices`**: `id`, `user_id` (FK, cascade), `name`, `token_hash` (unique), `created_at`, `last_used_at`, `revoked_at`
- **`cad_pairings`**: `id`, `user_code_hash`, `poll_hash`, `device_name`, `expires_at`, `approved_by`, `approved_at`, `claimed_at`
- **`cad_submissions`**: `id` (UUID chosen by the add-in), `device_id`, `payload_hash`, `revision_id`, `result`, `created_at`, `completed_at`

### Pairing
1. `POST /cad/pairings` returns an 8-character code for the user and a long secret for polling. It lasts 10 minutes.
2. The signed-in user enters the code in Settings: `POST /cad/pairings/approve`, needing `parts.edit`. Show the device name first.
3. `POST /cad/pairings/claim` with the secret returns the device token, once.

Store only hashes of codes, secrets and tokens, and never log them. Rate-limit creating and approving pairings. `GET /cad/devices` and `DELETE /cad/devices/{id}` list and revoke the user's own devices.

`require_cad_device` reads a Bearer token, rejects revoked devices, then checks the owner through `account_state.assert_active` and their **current** role's `parts.edit`. These tokens work only on `/cad` submission routes.

### Submissions

`POST /cad/submissions`:

```json
{
  "submission_id": "uuid",
  "part_number": "3473-27-100",
  "season": 2027,
  "name": "Gearbox plate",
  "material": "6061",
  "process": null,
  "qty_needed": 2,
  "revision": "A",
  "fingerprint": "sha256 hex",
  "files": [{"filename": "3473-27-100_A.pdf", "size_bytes": 120000}]
}
```

- Returns upload URLs. `POST /cad/submissions/{id}/complete` confirms the files.
- Resending the same id and body returns the same result with fresh URLs. The same id with a different body is a 409.
- Match on season and part number, ignoring case. A match **attaches to the existing part**, including one made by hand: fill only its blank fields, and keep its task links, stage and `source`.
- No match creates a part with `source = 'solidworks'`.
- Same label and fingerprint as an existing revision: return `unchanged`, creating nothing.
- Same label, different fingerprint: 409 `revision_conflict`, so the add-in can ask for a new letter.
- On completion, release automatically if the owner has `parts.release`. Otherwise leave a draft for review.

**Tests:** expiry and single use, revoked device, banned or demoted owner, token refused elsewhere, retries, a manual part keeping its edits and links, unchanged and conflicting revisions, lead and member outcomes.

---

## Phase 5: SolidWorks add-in (separate repo)

C#, in two projects:
- **Core**, with no SolidWorks reference: API client, pairing, retry queue, naming, fingerprints. Fully unit-tested.
- **AddIn**: SolidWorks events, exports and windows.

**Step 0, a stop point.** Build an add-in that only detects printing and shows a popup. An agent can't verify this; a person must test it in SolidWorks. It passes if the toolbar, Ctrl+P and a multi-sheet drawing each show exactly one popup, and cancelling shows none. If it fails, use a **Print & Send** button and continue.

1. Pairing. Protect the saved token with Windows DPAPI for the current user.
2. After a print: **Send** or **Just printing**, filled in from custom properties. Ask only for what's missing.
3. Export and send the PDF, then add STEP.
4. Add DXF of a flat face the user picks, for the router and laser. The team has no sheet metal tools, so there are no bends or flat patterns.
5. Keep failed sends on disk and retry with the same `submission_id`. Never block or fail a print.
6. On `revision_conflict`, ask the user to update the revision and reprint.

Fingerprint the saved drawing and the model files it references, not the exported PDF, which can differ on every export. If there are unsaved changes, ask the user to save first.

---

## Done means

- All gates pass, and the PR lists anything not verified.
- The PR includes phone and desktop screenshots for UI changes.
- The reviewer has read the diff against this file, not only the agent's summary.
- Any change to a contract above is updated here in the same PR.
