/**
 * Brings `el` into view by scrolling only the sheet or side panel it is in:
 * scrollIntoView would move the page behind a panel too.
 */
export function scrollWithin(el: HTMLElement | null | undefined, block: "start" | "center") {
    if (!el) return
    const scroller = el.closest<HTMLElement>("[data-sheet-scroller]")
    if (!scroller) { el.scrollIntoView?.({ block }); return }
    const spare = block === "center" ? (scroller.clientHeight - el.offsetHeight) / 2 : 0
    scroller.scrollTop += el.getBoundingClientRect().top - scroller.getBoundingClientRect().top - spare
}
