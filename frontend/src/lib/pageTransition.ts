// Page slides on phones (design-system/motion.md, "Page change").
//
// A slide runs through the View Transitions API: the browser snapshots the page,
// we navigate, and once the new route has rendered it animates the old snapshot
// out and the new page in. Only <main> slides (it carries `view-transition-name:
// page` below md, in index.css); the top bar and tab bar crossfade in place.
//
// The navigation must happen inside the transition's update callback, so a slide
// starts from the link that was tapped (SlideLink), never from a location change.
// Anything else (redirects, the system back gesture, desktop, reduced motion, a
// browser without the API) just navigates.

import type { NavigateFunction, NavigateOptions, To } from "react-router-dom"

/** "forward" brings the new page in from the right; "back" from the left. */
export type SlideDirection = "forward" | "back"

const PHONE = "(max-width: 767.98px)"
const REDUCED_MOTION = "(prefers-reduced-motion: reduce)"

// Longest the page stays frozen on the old snapshot while the new route renders
// (a page's code loading for the first time). Past it the slide runs with what's there.
const SETTLE_TIMEOUT_MS = 1000

let settle: (() => void) | null = null
let current = 0

/** AppShell calls this once a new route has rendered, so a waiting slide can start. */
export function routeRendered() {
    settle?.()
    settle = null
}

/** Navigates, sliding the page in from `direction`'s side on phones. */
export function slideTo(navigate: NavigateFunction, to: To, direction: SlideDirection, options?: NavigateOptions) {
    if (
        typeof document.startViewTransition !== "function"
        || !window.matchMedia(PHONE).matches
        || window.matchMedia(REDUCED_MOTION).matches
    ) {
        navigate(to, options)
        return
    }

    routeRendered()
    const id = ++current
    const root = document.documentElement
    root.dataset.slide = direction
    const transition = document.startViewTransition(() => new Promise<void>(resolve => {
        settle = resolve
        void navigate(to, options)
        setTimeout(resolve, SETTLE_TIMEOUT_MS)
    }))
    void transition.finished.finally(() => {
        if (id === current) delete root.dataset.slide
    })
}

/**
 * Which way a tapped tab-bar tab slides the page: from the side the tab sits on,
 * relative to the tab that's current. A page with no tab of its own counts as
 * under the Dashboard, so its Dashboard tab goes back.
 */
export function barSlideDirection(barPaths: string[], pathname: string, target: string): SlideDirection {
    const under = (to: string) => pathname === to || pathname.startsWith(to + "/")
    const found = barPaths.findIndex(under)
    const from = found === -1 ? barPaths.indexOf("/dashboard") : found
    return barPaths.indexOf(target) > from ? "forward" : "back"
}
