# Parts: implementation roadmap for agents

Code only. Bucket creation, secrets, installing the add-in and team rollout are not covered.

**Goal:** track robot parts, created by hand or sent from SolidWorks, and link any number of them to tasks.

| Phase | Result | Depends on |
| --- | --- | --- |
| 1A | Parts and task links: backend | none |
| 1B | Parts page, task UI, navigation | 1A |
| 2A | Drawings: backend | 1A |
| 2B | Drawings: frontend | 1B, 2A |
| 3 | Shop workflow | 2B |
| 4 | Add-in API and device pairing | 2A |
| 5 | SolidWorks add-in (separate repo) | 4, and its own print test |

One PR per row. Work in order; 4 may run alongside 2B or 3, but see "Shared files".

## Decisions that are settled

1. A part is the main record. A part has one main drawing and needs none. There are no revisions: a new drawing replaces the main one at once, is dated automatically, and older ones stay in a dropdown.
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
- Use typed `uuid.UUID` parameters for part and file ids, so a malformed id is a 422.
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
- `/parts?part=<id>` opens that part, so tasks and notifications can link to it. `&questions=1` scrolls to its questions.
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
- `/tasks?task=<id>` opens that task. Assignment pushes link to it.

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

## Phase 2A: Drawings, backend

### Schema

**`part_files`**: `id`, `part_id` (FK, cascade), `kind` (`pdf`, `dxf`, `step`), `storage_key` (unique), `filename`, `size_bytes`, `uploaded_by`, `created_at`, `confirmed_at` (NULL until checked), `main_at`.

Each kind has one main file: the confirmed one with the newest `main_at`. The main PDF is "the drawing". There is no label, draft, approval or release.

### Storage

`backend/core/storage.py` wraps an S3-compatible client. Add `boto3` to `pyproject.toml`.
- Settings: `STORAGE_ENDPOINT_URL`, `STORAGE_BUCKET`, `STORAGE_ACCESS_KEY_ID`, `STORAGE_SECRET_ACCESS_KEY`. `STORAGE_REGION` is optional (default `auto`). Read them lazily, and document them in `SELF_HOSTING.md`.
- Without them, `storage.enabled()` is false, file routes return 503, and all of Phase 1 still works.
- Run network calls on the module's own thread pool, so they don't block the server. Not `asyncio.to_thread`: its pool also does DNS lookups for new database connections, so a hung bucket could stop the whole app.
- Keys are generated: `parts/{part_id}/{file_id}`. Never put the user's filename in a key.
- File bytes never pass through FastAPI, apart from the small header check below.

### API

| Route | Needs | Behavior |
| --- | --- | --- |
| `GET /parts/config` | `parts.view` | `{uploads_enabled, max_file_bytes}`. Declare it before `/{id}` |
| `POST /parts/{id}/files` | `parts.edit` | `{filename, size_bytes}`; returns the file id, upload URL and required headers |
| `POST /parts/files/{id}/confirm` | `parts.edit` | Checks the stored file, then makes it the main one of its kind |
| `POST /parts/files/{id}/main` | `parts.edit` | Makes an older file the main one |
| `GET /parts/files/{id}/download` | `parts.view` | Redirects to a short-lived URL |
| `DELETE /parts/files/{id}` | `parts.edit` | Deleting the main one makes the next newest main |

Confirm and main return the `GET /parts/{id}` shape, which adds `files` (confirmed only, each with `main`). `Part` adds `drawing`: `{id, filename, created_at}` of the main PDF, or null.

**Rules**
- Accept `.pdf`, `.dxf`, `.step` and `.stp`, up to 50 MB. Upload URLs last 10 minutes and downloads 5.
- Confirm checks the real size, and that the header matches the kind. On failure, delete the object and the row. Don't assume the upload URL enforces size.
- Any write to a file of an archived part is a 409. Files never change a part's stage.
- PDFs open inline; DXF and STEP download. Clean filenames before using them in a header.
- When creating an upload, also clear that part's unconfirmed files older than 24 hours.
- The upload's required headers are `Content-Type` and `If-None-Match: *`. The second means a URL can create a file but never replace one, so the provider must support it. A 412 from storage means the file is already there: go on to confirm.
- At most 100 files per part (409 past that).
- Confirm is safe to repeat. An upload that hasn't arrived is a 409 and keeps its row; storage being unreachable is a 503 and deletes nothing.

**Tests:** fake the storage module. Cover disabled storage, wrong type, wrong size, unconfirmed files staying hidden, each permission, and which file is main after an upload, a switch and a delete.

---

## Phase 2B: Drawings, frontend

- **Open drawing** is its own highlighted button, one tap to the PDF: on every row of the Parts list, on every part inside a task, and at the top of a part's details. A plain link to the download route, so phone popup blocking isn't a problem.
- "Add drawing" opens the file picker directly and uploads at once, with progress and Retry per file. No form and no confirm step. Creating a part can take a drawing too.
- Older drawings sit in a collapsed list by date: open, make main, remove.
- Dropping files on the Parts page uploads every file whose name matches a part number or name at once. Only files that match nothing ask for a part.
- A task's details have "Upload drawings" and take dropped files. Each goes to the part its name says, this task's own first, and that part is linked. A new name makes a part and links it, without asking. Files that differ only in type or revision are one part; a left and a right ("_L", "_R") are two, here and on the Parts page. A name two parts share is refused with the reason.
- Hide all upload UI when `uploads_enabled` is false. Don't cache drawings in the service worker.

**Tests:** name matching, a partly failed batch, retry, replacing and switching the main drawing, permission-gated controls, uploads disabled.

---

## Phase 2C: Designed by and Made by

Every part has two people: its designer and its maker. Either can be nobody, and one person can be both.

### Schema
- `parts.designer_id` and `parts.maker_id`: FK users, ON DELETE SET NULL. Migration 23 makes each part's creator its designer.
- `part_contributors`: helpers with the making. The first one takes over if the maker leaves.
- `part_handoffs`: one row per change of either person: `role`, `from_user`, `to_user`, `by_user`, `note`, `created_at`. `_hand_over` in `db/parts.py` is the only code that changes them.
- `part_notes`: questions and answers, built like `task_notes`.

### Rules
- Nobody is asked who they are. Creating a part makes you its designer. A first drawing does too, if there is none. Starting a part makes you its maker, if there is none.
- Any member (`tasks.participate` and `parts.view`) may claim, take over, hand on, set free or help, whoever has the part. On an installed part this needs `parts.release`.
- Being on a part gives no rights over its stage or count.
- A handoff sends the person it expects to replace, so two people can't both take the same role.
- A note is pushed to the designer, the maker and everyone who wrote on that part before, never to its author.

### API
- `POST /parts/{id}/claim` takes the making.
- `POST /parts/{id}/handoff`: `{role, user_id, expected_user_id, note?}`. A null `user_id` sets the role free.
- `POST /parts/{id}/contributors` and `DELETE /parts/{id}/contributors/{user_id}`; `me` works.
- `GET`, `POST /parts/{id}/notes` and `DELETE /parts/{id}/notes/{note_id}`.
- `GET /parts/people` lists who can be chosen, with each one's subteam.

### Screens
- A part's details: "Designed by" and "Made by", each with Hand off, Take over and Set free. With nobody making it: "I'm making this" and "Assign".
- "Ask <designer>" goes to the questions at the end of the details. A question's push opens there too.
- Undoing "Start making" also takes the maker off again, if starting put them there.
- Rows show the maker's picture. The Parts page has Mine and All.

---

## Inventory

Do we have it, where is it, and what do we need to order: bought things, stock material and spare copies of made parts. No prices, suppliers, reservations or approvals.

### Schema
- `inventory_items`: `name`, `quantity` (never negative), `location`, `low_at`, `link` (http or https), `note`, `part_id` (unique; FK parts, ON DELETE SET NULL), `ordered_at`, `ordered_by`, `created_by`, `created_at`, `updated_at`, `archived_at`. Only a name is required.
- `inventory_changes`: `item_id`, `delta`, `quantity_after`, `by_user`, `created_at`. One row per change of quantity, in the same transaction.
- Migration 25.

### Rules
- Seeing needs `parts.view`. Adding, editing, counting and ordering need `tasks.participate` too. Archiving and restoring need `parts.edit`.
- One live item per name.
- A relative count is applied under the row lock, so two people taking one each both count. A recount sets the number. Adding stock clears the order mark; a recount never does.
- Needs ordering: not ordered, and `quantity <= low_at` (0 when unset). Manufacturing and operations leads are pushed once when an item gets there (`low_stock`), never the person who did it.

### API
- `GET /inventory` (`?archived=true`), `GET /inventory/{id}` with its last 50 changes.
- `POST /inventory`, `PATCH /inventory/{id}`, `POST /inventory/{id}/archive` and `/restore`.
- `POST /inventory/{id}/count`: `{delta}` or `{quantity}`. `POST /inventory/{id}/order`: `{ordered}`.
- `POST /parts/{id}/spares`: `{quantity}`, for a made or installed part. Part JSON carries `inventory: {id, quantity} | null`.

### Screen
- One switch on the Parts page: Mine, All parts, Inventory (`?view=mine`, `?view=inventory`, `?item=<id>`), with a count of what needs ordering.
- Rows have - and +; quick presses send one request. Needs ordering (with Mark ordered) comes first, then On the way (with Arrived, no +), then the rest.
- Rows hold their places while the list is in use, so a press that changes a row's group never slides another under the finger.
- One search over name and location. A name nothing matches can be added at once.
- A made part with more made than needed offers to put the spares in, then shows how many are there.

---

## Phase 3: Shop workflow

### Problems
A problem is a question with a flag, not a second system. Migration 26 adds `is_problem`, `resolved_at` and `resolved_by` to `part_notes`.
- `POST /parts/{id}/notes` takes `problem: true`. `POST /parts/{id}/notes/{note_id}/resolve` `{resolved}` marks it fixed or open again; repeating it changes nothing. Both are for anyone who may write there.
- Notes add `is_problem`, `resolved_at` and `resolved_by_name`. Parts add `problem_count` (open, leaving out banned authors').
- It blocks nothing and changes no stage.
- Screen: "Report a problem" beside Post; "Mark fixed" and "Reopen" on the message; "Problem" on the part's rows while one is open, and the newest open one at the top of its details.

### Pushes
Category `part_update` ("Parts"), on by default, carries every part push. Only members who can see parts get one (alumni have no switch for it), and never the person who acted or anyone banned.

| Event | Who is told |
| --- | --- |
| New main PDF or DXF (upload, an older one made main, or the main one removed) while `ready` or `making` | Maker and helpers: "Stop and check the drawing", once a minute per part and person |
| Problem reported | The people a question would go to, instead of the question's push |
| Problem marked fixed | Whoever reported it |
| Marked ready out of design | The maker, if it has one |

### To make
- The page's switch is Mine, To make, All, Inventory (`?view=mine|make|all|inventory`). On phones only To make and Inventory show a count.
- To make lists `ready` and `making` parts by process ("No process" last), nearest due date first, then oldest. No stage filter or sort there.
- Parts add `due_date`: the earliest due date of their tasks that aren't done. It's also a sort in the other views, which puts made and installed parts last and leaves their date off.
- Manufacturing members and leads open on it when the address names no view; everyone else on All.

### Shop board
Task cards show "2 of 3 parts", read only.

**Tests:** recipients for each push, one push for a multi-file upload, STEP alone silent, masking, default view per subteam, order and grouping, resolve permissions, Undo in To make.

---

## Phase 4: Add-in API

The server side only; no add-in exists yet.

### Schema (migration 27)
- **`cad_devices`**: `id`, `user_id` (FK, cascade), `name`, `token_hash` (unique), `created_at`, `last_used_at`, `revoked_at`
- **`cad_pairings`**: `id`, `user_code_hash`, `poll_hash`, `device_name`, `address_hash`, `created_at`, `expires_at`, `approved_by`, `approved_at`, `claimed_at`
- **`cad_code_attempts`**: `user_id`, `created_at`. One row per wrong code, for the limit.
- **`cad_submissions`**: `id` (UUID chosen by the add-in), `device_id`, `payload_hash`, `part_id`, `created_part`, `fingerprint`, `details`, `files`, `result`, `created_at`, `completed_at`

Codes, secrets, tokens and addresses are stored as SHA-256 hashes only, and never logged.

### Pairing
1. `POST /cad/pairings` `{device_name}` returns `{code, secret, expires_in}`. The code is 8 characters without 0/O/1/I/L, shown `XXXX-XXXX` and read with or without the dash, in any case. It lasts 10 minutes and works once. Once approved, the add-in has one minute to claim.
2. The add-in opens `/settings?cad=<code>`. `POST /cad/pairings/lookup` `{code}` gives the computer's name and `POST /cad/pairings/approve` `{code}` approves it. Both need a session with `parts.edit`.
3. `POST /cad/pairings/claim` `{secret}` answers 202 `{status: "pending"}` until approved, then returns the token once.

Limits, counted in the database: 10 pairings per address (an IPv6 /64 counts as one) and 2,000 overall per 10 minutes; 10 wrong, expired or used codes per member per 10 minutes. Approving, claiming and revoking are each one guarded `UPDATE`.

`GET /cad/devices` and `DELETE /cad/devices/{id}` list and revoke the member's own computers, whatever their role is now.

`require_cad_device` reads a Bearer token, rejects revoked devices, then checks the owner through `account_state` and their **current** role's `parts.edit`. These tokens work only on `/cad/submissions` routes, and a session cookie doesn't work there.

### Submissions

`POST /cad/submissions`:

```json
{
  "submission_id": "uuid",
  "part_number": "3473-27-100",
  "name": "Gearbox plate",
  "material": "6061",
  "process": null,
  "qty_needed": 2,
  "fingerprint": "sha256 hex",
  "files": [{"filename": "3473-27-100.pdf", "size_bytes": 120000}]
}
```

- `part_number`, `name`, `fingerprint` and 1 to 3 files (one of each kind) are required. Without storage it is a 503.
- Answers `{submission_id, status, reason, part_id, part_number, name, created, uploads: [{file_id, filename, upload_url, headers}], expires_in}`. `status` is `uploading`, `completed`, `unchanged` or `failed`.
- The add-in PUTs each file with its headers (a 412 means it is already there), then `POST /cad/submissions/{id}/complete`.
- Resending the same id and body returns the same answer with fresh URLs. The same id with a different body, or from another member, is a 409. The same member's newly paired computer may finish an old one.
- Match on part number among live parts of the current season, ignoring case. A match **attaches to the existing part**, including one made by hand: only a blank `material` or `process` is filled (on completion), and its name, quantity, task links, stage and `source` stay.
- No match creates a part with `source = 'solidworks'`, designed by the device's owner. Two at once make one part.
- `unchanged`: the fingerprint is that of the part's last completed submission, and the part still has a file of every kind sent from it. Nothing is created.
- Completing checks every file as an app upload is checked, then makes them all main at once, with one "Stop and check the drawing" push. A bad file fails the whole submission (400 with the reason) and the old files stay main. A file not yet there is a 409. It never changes a stage. A completion overtaken by a later send of the same kind of file fails and changes nothing, and one the part already holds answers `unchanged`.

### Screen
- `/settings?cad=<code>` asks "Connect SolidWorks on <name>?" with Connect and Not now. There is no field to type a code into.
- A "SolidWorks" section lists the member's computers with Disconnect, which asks first. It is absent for anyone with none.
- Signed out, the link is lost at sign-in, as every link is. Open it again once signed in.

**Tests:** `test_cad.py` needs no database. `test_cad_postgres.py` covers pairing, races, limits and submissions against a real Postgres; it is skipped unless `CAD_TEST_DATABASE_URL` names a local disposable database.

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

Fingerprint the saved drawing and the model files it references, not the exported PDF, which can differ on every export. If there are unsaved changes, ask the user to save first.

---

## Done means

- All gates pass, and the PR lists anything not verified.
- The PR includes phone and desktop screenshots for UI changes.
- The reviewer has read the diff against this file, not only the agent's summary.
- Any change to a contract above is updated here in the same PR.
