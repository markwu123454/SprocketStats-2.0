# Motion

Motion explains where something came from. It never decorates.

| Token | Value | Use |
|---|---|---|
| `duration-fast` | 150ms | Hover, opacity, icon changes |
| `duration-base` | 200ms | Toggles, sheet and dialog exit |
| `duration-moderate` | 220ms | Sidebar collapse |
| `duration-slow` | 340ms | Sheet enter, drag settle |
| `ease-standard` | `cubic-bezier(0.4, 0, 0.2, 1)` | Resizes, menus, dialogs |
| `ease-sheet` | `cubic-bezier(0.32, 0.72, 0, 1)` | Sheet enter and settle |
| `ease-exit` (new) | `cubic-bezier(0.4, 0, 1, 1)` | Anything leaving the screen |

## By component

| Component | Web | Mobile |
|---|---|---|
| Menu | Fade and 4px slide, 150ms in, 100ms out | Sheet |
| Sheet | Not used | 340ms up with `ease-sheet`; 200ms down with `ease-exit` |
| Sheet during drag | Not used | Follows the finger with no transition |
| Dialog | Fade and scale from 95%, 200ms | Alert dialog: same |
| Scrim | Fade, same duration as its surface | Same |
| Snackbar | Slide and fade, 200ms | Same |
| Page change | None | Slide, 220ms with `ease-standard`: the old page leaves to one side as the new one arrives from the other; see [navigation](navigation.md#page-slides) |

## Rules

- Animate `transform` and `opacity` only. The login sheet's `height` animation is an accepted exception, since its content reflows.
- Nothing above 400ms except looping progress.
- Exits are faster than entrances.
- A running transition never blocks interaction. The page slide is the one exception: the
  View Transitions API holds input for its 220ms.

## Reduced motion

Add this globally to `src/index.css`:

```css
@media (prefers-reduced-motion: reduce) {
  *, ::before, ::after {
    animation-duration: 1ms !important;
    animation-iteration-count: 1 !important;
    transition-duration: 1ms !important;
    scroll-behavior: auto !important;
  }
}
```

Dragging still tracks the finger, since that's direct control. `TimeWheel` drops its coasting
and snaps at once.

## Decisions

- **A third curve is added.** Material 3 separates entering and exiting curves because an element
  leaving should accelerate away. The old doc allowed two, which left sheets exiting on a curve
  designed for arrival.
- **The sheet enter is fixed at 340ms,** in place of the 340 to 380 range. M3's emphasized enter
  is about 400ms, but these sheets open constantly, so slightly faster wins.
- **Pages slide on phones.** This replaces an earlier "no page transitions" rule. With the
  Dashboard listing every page and a back arrow on every other page, the slide shows which
  way you went: into a page or back out of it, and left or right along the tab bar. The shell
  still stays still; only `<main>` moves, at 220ms so a busy tab bar doesn't feel slow. Web
  keeps instant page changes: the sidebar is a vertical list, so left and right mean nothing there.

## Remaining debt

The reduced-motion rule is in `index.css`; sheets, dialogs and scrims animate in and out; the login sheet uses 340ms. What is left:

- `TimeWheel.tsx` drives its momentum scroll in JavaScript, so the CSS reduced-motion rule does not reach it. It should snap without momentum under `prefers-reduced-motion`.
