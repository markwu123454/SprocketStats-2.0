# Spacing

The base unit is Tailwind's 4px scale.

| Alias | Step | px | Use |
|---|---|---|---|
| `space-xs` | `1` | 4 | Icon to label |
| `space-sm` | `2` | 8 | Between buttons, label to input |
| `space-md` | `3` | 12 | Footer vertical padding, rows |
| `space-base` | `4` | 16 | Between fields, mobile gutter |
| `space-lg` | `5` | 20 | Card padding |
| `space-page` | `6` | 24 | Web gutter, between sections |
| `space-xl` | `8` | 32 | Major page groups |

## Layout by breakpoint

| Area | Web | Mobile |
|---|---|---|
| Page gutter | `px-6` | `px-4` |
| Field gap | `gap-4` | `gap-4` |
| Dialog or sheet padding | `p-6` | `px-4` |
| Single-column form width | `max-w-2xl` | Full width |
| Sheet width | Not used | Full width up to `md` |
| Bottom inset | None | Add `env(safe-area-inset-bottom)` to the lowest bar |

## Decisions

- **Content never sits directly on the season background.** Only the `h1`, its subtitle and page tabs may; everything else is on a card (`rounded-xl border theme-border theme-bg`, `p-5`). Form pages are one centred `max-w-2xl` card with `gap-4`, an internal `border-t` between groups and the `FormFooter` as its flush last child.
- **Pages fill the content column unless the content needs a cap.** Boards, card grids and two-pane layouts (Dashboard, Tasks, Members, Attendance, push history) have no `max-w-*`; grids add columns as the screen widens instead. Cap a page only when stretching would hurt it: a single-column form (`max-w-2xl`), running text, or a single-column list whose rows would spread too far apart (Meetings, Events, the event pages, Leaderboards).
- **The task board (`/board`) is sized for a TV from `md` up,** where type follows the screen and four columns
  scroll themselves. Below `md` it uses the normal scale and gutter, and the columns stack into one that
  scrolls, each heading sticky (`z-10`) while its tasks pass.
- **A board column is a card.** On `/tasks` and `/board` each status is one card (`p-3`, `gap-2`) with its
  heading and count as the first row and the task cards below, so headings never sit on the artwork. An empty
  column shows only its heading: the 0 already says it.
- **A page never scrolls sideways at any width.** Wide content (AG Grid, tables, tab strips) scrolls inside its own container; `html` and `body` use `overflow-x: clip` (not `hidden`, which would break sticky footers) and the app shell's content column is `min-w-0`. Below `md`, rows with several fixed controls wrap to a second line instead of squeezing the text.
- **Add 16 and 24 as named steps.** The old scale jumped from 12 to 20, yet `gap-4` and
  `px-4` are common in the code and are what a form needs.
- **Gutters follow Material 3's window sizes:** 16px on compact and 24px on expanded.
- **Only the lowest bar handles the safe area.** When a sheet owns the inset and its footer
  sticks inside it, content can show beneath the footer. The footer should own it.
- **Sheets span the full width below `md`.** A narrower cap
  leaves side gaps on landscape phones and small tablets.
- **Pixel-tuned values stay allowed only in auth hero layouts.**
