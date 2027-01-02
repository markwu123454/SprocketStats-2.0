# Navigation

| Element | Web (`md` and up) | Mobile (below `md`) |
|---|---|---|
| Primary | Collapsible sidebar, 56 or 196px | Bottom tab bar |
| Header | Fixed top bar | Top bar, replaced by the event header inside an event |
| Account menu | Anchored menu | The avatar opens **Settings**, which holds the account and Sign out |
| Every page | Sidebar rows, Control Panel accordion | **The Dashboard's page list**; the tab bar repeats the main ones |
| Overflow and row menus | Anchored menu | **Drag sheet** |
| Select options | Anchored menu | **Drag sheet** |
| Sections in a screen | Tabs | Tabs, scrollable sideways |
| Going back | Back link | Back arrow in place of the logo on every page but the Dashboard |

## The mobile menu rule: all drag

**Every mobile menu is a drag sheet.** See [modals](modals.md) for the sheet's spec.

This replaced four patterns: a centered bubble, an anchored popover, a sheet whose handle did
not drag, and sheets with no handle.

### Why drag rather than bubble

- **Reach.** Options land at the bottom of the screen, where a thumb already is. A centered
  bubble or a popover under a top-right avatar needs a stretch.
- **Capacity.** A sheet holds a long, searchable list at full height.
- **Fit with forms.** Editing already happens in sheets, so one gesture works throughout.
- **Material 3.** It offers bottom sheets as the mobile alternative to menus.

The cost is real: `Dropdown`'s bubble tracks the keyboard with `--real-vh`, and its sheet must
keep that behavior for searchable lists.

### What stays anchored on mobile

These are not menus, so they don't become sheets:

- **Tooltips**. They hold no actions, and a sheet is too heavy for one sentence.
- **Input suggestions** such as `AreaInput`. They must stay attached to the field while typing.

## Menu rows

| | Web | Mobile |
|---|---|---|
| Container | `rounded-xl border shadow-lg`, `role="menu"` or `listbox` | Drag sheet |
| Row height | 40px | 48px |
| Selected | Check icon and accent text | Check icon and accent text |
| Destructive | `--theme-danger`, after a divider, last | Same |
| Dismiss | Outside click, Esc, choosing | Scrim, drag, close button, Esc, choosing |
| Submenus | Avoid | Never; open a new sheet step instead |

## Tab bar and sidebar

- The tab bar holds at most 5 destinations, Material 3's limit and today's maximum.
- Each tab's target fills its cell, at least 48px high and wide. Cells are as wide as their label plus an
  equal share of the spare width, so the gaps between labels match and none reaches the screen edge.
- Active: accent color, heavier icon stroke and `aria-current="page"`. Inactive: `opacity-70`.
- The tab bar is `h-16` plus the safe area, in place of today's `h-20`/`h-24`.
- Sidebar rows add a tinted pill when active.
- The tabs are Dashboard, Meetings, Events, Tasks and Leaderboards, filtered by role
  (`mobileBarTabs` in `navTabs.ts`). Visitors get the first three. For the CAD and
  manufacturing subteams, leads included, Parts takes Leaderboards' fifth place.
- The sidebar and the Dashboard's page list show every page the role can open, Parts (after
  Tasks) and Leaderboards both.

## The Dashboard's page list

On phones the Dashboard lists every page this role can open, in one card
(`DashboardPageList.tsx`) after the meeting and attendance cards: the tabs other than the
Dashboard, bar tabs included (`dashboardListTabs` in `navTabs.ts`), then the Control Panel
sections (`visibleSections`), then Settings. They are all pages, so the list has no groups
inside it. Settings' tile is the member's profile picture, the same one the top bar's avatar
shows, so the row also tells people where that avatar goes.

The card is the grouped list (DESIGN_SYSTEM 4.4): an `h2`-token label, then 56px rows split
by dividers, each a filled accent icon tile, the label and a chevron. The Dashboard's status
cards lead with a muted label and big text, and the list must not read as one more of those.
Every row opens its page directly, with no list page in between.

On a page with no tab in the bar (`isOffBarPage`), the Dashboard tab shows as current.
Desktop never shows the list: the sidebar covers the same pages.

## Back arrow

On phones every page but the Dashboard shows a back arrow in place of the logo. It goes to
the page's parent if the page names one (a notification goes to Notifications, an event to
Events), and otherwise to the Dashboard, since the Dashboard lists every page. It goes up a
level rather than back through history, so it works the same after a deep link or a tapped
notification. Web keeps the logo and the breadcrumb.

## Page slides

On phones the page slides sideways when you navigate (`pageTransition.ts`, `SlideLink.tsx`):

| From | Direction |
|---|---|
| Tab bar | Toward the tapped tab's side of the current tab. A page with no tab counts as under the Dashboard, and tapping the current tab from a page under it goes back |
| The Dashboard (its page list and cards) | Forward: the new page comes in from the right |
| The avatar | Forward |
| Back arrow | Back: the new page comes in from the left |

Other links, redirects and the system back gesture change the page without a slide. So does
everything on web and under reduced motion.

## Decisions

- **Inactive tabs rise to `opacity-70`.** At today's 45% the 2026 season measures 2.55:1, and
  2025 and 2027 also miss 4.5. At 70% they measure 8.13, 5.03 and 7.20.
- **The tab bar shrinks to 64px.** It takes 80 to 96px today, and forms above it need that room
  for their footer. Material 3 uses 80px, but much of that goes to a pill indicator we don't have.
- **Web keeps anchored menus.** A pointer has no reach problem, and a bottom sheet on a wide
  screen feels disconnected from its trigger.
- **`md` stays the only chrome breakpoint.**
- **The Dashboard lists every page; there is no More tab.** Like GitHub's mobile Home, the
  bar holds the main pages and the Dashboard holds all of them, so nobody has to know which
  pages made the bar. More's slot went to Leaderboards.
  Before that, a More sheet had replaced the old Other page. That page led to a Control Panel page
  of cards, so reaching Members took three taps through two list pages, and its back arrow
  went to Control Panel rather than Other. The Dashboard's list avoids that by staying flat:
  each Control Panel section is its own row. The cost is a scroll: a captain's Control Panel
  rows sit below the meeting and attendance cards and the bar pages, where the sheet showed
  them without scrolling.

## Remaining debt

The mobile `Dropdown` is a sheet, the tab bar and inactive opacity match, and the sidebar flyout opens on keyboard focus. What is left:

- Tabs (`EventShell.tsx` links, the tab rows in `NotificationDetailPage.tsx` and `PushNotificationsPage.tsx`) have no arrow-key navigation (see accessibility.md).
- `EventShell.tsx` tab labels are 11px and scroll sideways on narrow phones rather than all fitting at 360px.
