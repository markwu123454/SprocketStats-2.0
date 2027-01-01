# Empty and error states

Every data view handles four states: loading, empty, error and content. Every message says
what happened and what the user can do. Layout is the same on web and mobile unless noted.

## Empty

| Type | Pattern | Example |
|---|---|---|
| Nothing yet | Muted line, plus an action if the user can create | "No tasks linked to this event yet." + **Add task** |
| Inside a card or list | One `body` muted line, `py-2` | "No hours logged yet." |
| No results | "No matches", with a clear-filters action where filters apply | Dropdown search, "No tasks match" + **Clear filters** |
| Empty view of a list that has items | Title, and a button to the wider view | "Nothing unclaimed" + **Show all tasks** |
| Whole screen | Centered icon, title, one sentence, one action | First use of a page |
| No permission | Say who can grant it | "Ask a captain or mentor to approve you." |

## Error

| Type | Pattern | Placement |
|---|---|---|
| Field | `caption` in `--theme-danger` with an icon | Below the field |
| Action failed in open details | Danger notice pinned to the bottom of the sheet or panel. See [modals](modals.md#errors-inside-a-sheet-or-dialog) | Task details |
| Form save failed | Danger notice, input kept | Directly above FormFooter |
| Section failed to load | Danger notice with **Try again** | In place of the section |
| Page failed to load | Whole-screen pattern with **Try again** | Page body |
| Page crashed, or its code couldn't load | `PageErrorBoundary`: "This page couldn't load" with **Reload** (nothing short of a reload recovers it) | Page body; the top bar and tabs stay |
| Not found | Icon, title, sentence, way back | `NotFoundPage` |
| Action failed in a list | Snackbar with **Retry** | Above the tab bar on mobile, bottom start on web |
| Can't reach the server, signed out | Danger notice under the sign-in button, which becomes **Continue offline** when the phone may sign in offline | Login sheet |
| Offline, signed in | `OfflineLabel` ("Offline") in the top bar, nothing else | Top bar (the event hub's title row on phones) |

## Offline

Offline the app shows what was saved on the phone (`lib/offline.ts`) and re-checks
the connection on its own every 5 s, so there is never a **Try again** or **Retry**
for it. Being offline is only mentioned where it costs the user something:

| What | Pattern |
|---|---|
| Whole page with nothing saved (Control Panel, Scouting, another event's hub) | `OfflineUnavailable` screen: "Not available offline" |
| An action that needs the server | Disabled or hidden, with one muted line saying it needs a connection when the user would otherwise look for it ("Checking out here needs a connection…") |
| Live data that stopped updating (Comp page) | One caption with the time it's from |
| Everything else | Looks exactly as it does online, images included: the season art, wordmarks and logos are precached, and other images (profile photos, team icons) are kept once seen (`sw.js`) |

Danger notice: `rounded-lg border`, `--theme-danger` text and border,
`color-mix(in oklch, var(--theme-danger) 10%, transparent)` fill, `AlertCircle` icon, `role="alert"`.

## Copy

- Use "Couldn't save the packing list. Try again."; the event pages already do this.
- Don't use "Failed to…", "Something went wrong" or raw `err.message`.
- Show server detail only when it's written for people, as `RosterPage.tsx:245` does for 4xx.

## Decisions

- **Errors offer a retry button rather than "Refresh to try again".** A refresh throws away
  state, and an installed PWA has no visible refresh button.
- **Save errors sit above the footer** so they appear next to the button just pressed. A
  top-of-form error may be scrolled out of view on a phone.
- **No persistent success notice is added.** Snackbars cover confirmations, and nothing in the
  app needs a success message that stays.
- **Icons accompany all error color,** because color alone fails WCAG 1.4.1.

## Remaining debt

- Retry buttons: `PushNotificationsPage.tsx`, `TasksPage.tsx` and a task's notes have one. `EventTasksPage.tsx` ("Refresh to try again"), `AttendancePage.tsx`, `ScoutingPage.tsx` and `MembersPage.tsx` show a notice with no retry. A retry is a new action, so it needs its own change.
- Snackbar: there is no shared one. Success and failure of background actions still appear inline (on Tasks, a sticky notice at the top of the board). `UpdatePrompt.tsx` (z-110) is the position reference.
- Raw `err.message` where the thrown error carries no `.status`, so `failMessage` (`taskFormat.ts`) cannot tell a server detail from a network failure. The server's `detail` is shown correctly, but a network failure shows the browser's text ("Failed to fetch"): `OnboardingPageRouter.tsx` (profile save), `NotificationDetailPage.tsx` (save notice), `PushNotificationsPage.tsx` (send), `SettingPage.tsx` (three saves). Fix by attaching `.status` in those fetch paths, as `tasksApi.ts` and `eventApi.ts` do.
- Internal `new Error("Couldn't ...")` messages in `AttendancePage.tsx` and `ScoutingPage.tsx` are swallowed by their `catch` blocks and never shown.
