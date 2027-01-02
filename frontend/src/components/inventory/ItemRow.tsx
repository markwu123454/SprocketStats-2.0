import { useState } from "react"
import NumberEntry from "@/components/inventory/NumberEntry"
import PlaceEntry from "@/components/inventory/PlaceEntry"
import Stepper from "@/components/inventory/Stepper"
import { needsOrder, type InventoryGroup, type InventoryItem } from "@/lib/inventoryApi"
import type { Inventory } from "@/lib/useInventory"
import { useRefocus } from "@/lib/useRefocus"
import { compactButtonClass, focusRing } from "@/lib/uiClasses"

/** `count` is the first quantity of a thing just added, and `place` where it is. */
export type Entering = "count" | "arrived" | "place"

/** A second tap this soon after "Ordered" is the same tap again, not an undo. */
export const UNDO_AFTER_MS = 600

/** One thing on the shelf: where it is, how many, and the one tap its group calls for. */
export default function ItemRow({ item, group, inventory, selected, entering, places, onEnter, onPlaced, onOpen }: {
    item: InventoryItem
    /** The group the row is in on screen, which can lag behind the item. */
    group: InventoryGroup["key"]
    inventory: Inventory
    selected: boolean
    /** What's being asked for on this row. */
    entering: Entering | null
    /** Locations already in use. */
    places: string[]
    onEnter: (what: Entering | null) => void
    /** The last question about a thing just added has been answered or skipped. */
    onPlaced: () => void
    onOpen: () => void
}) {
    const [ref, refocus] = useRefocus<HTMLLIElement>()
    const [orderedAt, setOrderedAt] = useState<number | null>(null)
    const stock = inventory.canStock && item.archived_at === null
    const toOrder = stock && needsOrder(item)
    const coming = stock && !!item.ordered_at
    // Ordered here a moment ago: the same button takes it back.
    const undo = coming && group === "order" && orderedAt !== null
    const numbers = entering === "count" || entering === "arrived"
    // A line of its own on a phone, so the name keeps its width.
    const action = "order-last basis-full px-4 pb-3 sm:order-none sm:basis-auto sm:px-2 sm:pb-0"
    const entry = "order-last basis-full px-4 pb-3"

    function press() {
        if (undo) {
            if (Date.now() - orderedAt < UNDO_AFTER_MS) return
            setOrderedAt(null)
            void inventory.order(item, false)
        } else if (coming) onEnter("arrived")
        else {
            setOrderedAt(Date.now())
            void inventory.order(item, true)
        }
    }

    function closeNumber(value?: number) {
        if (entering === "arrived") {
            // Saved, the button is about to go.
            refocus(...(value === undefined ? ["[data-action]"] : []), "[data-name]")
            onEnter(null)
            if (value !== undefined) void inventory.arrived(item, value)
            return
        }
        const next = value === undefined || item.location ? null : "place"
        // The next question takes focus itself.
        if (!next) refocus("[data-name]")
        onEnter(next)
        if (value === undefined) return
        void inventory.recount(item, value)
        if (item.location) onPlaced()
    }

    function closePlace(location?: string) {
        refocus("[data-name]")
        onEnter(null)
        if (location) void inventory.place(item, location)
        onPlaced()
    }

    return (
        <li ref={ref} data-item-id={item.id} className={`flex flex-wrap items-center ${entering ? "" : "sm:flex-nowrap"}`} style={{ background: selected ? "var(--ag-grid-selected-bg)" : undefined }}>
            <button type="button" data-name onClick={onOpen} aria-expanded={selected}
                className={`flex-1 min-w-0 min-h-14 pl-4 pr-2 py-3 flex flex-col justify-center gap-0.5 text-left cursor-pointer hover:bg-(--ag-grid-hover-bg) focus-visible:ring-inset ${focusRing}`}>
                <span className="text-sm font-semibold leading-snug line-clamp-2 wrap-anywhere theme-h1-color">{item.name}</span>
                {item.location && <span className="text-xs theme-subtext-color line-clamp-2 wrap-anywhere">{item.location}</span>}
            </button>
            {numbers ? (
                <NumberEntry className={entry}
                    label={entering === "arrived" ? "How many arrived" : "How many there are"}
                    initial={entering === "count" && inventory.shown(item) > 0 ? String(inventory.shown(item)) : ""}
                    onCancel={() => closeNumber()}
                    onSave={closeNumber} />
            ) : entering === "place" ? (
                <PlaceEntry className={entry} suggestions={places} onSave={closePlace} onSkip={() => closePlace()} />
            ) : (toOrder || coming) && (
                <div className={action}>
                    <button type="button" data-action
                        aria-label={undo ? `Undo ordering ${item.name}` : coming ? `${item.name} arrived` : `Mark ${item.name} ordered`}
                        className={`${compactButtonClass} border theme-outline theme-text-contrast`} onClick={press}>
                        {undo ? "Undo" : coming ? "Arrived" : "Mark ordered"}
                    </button>
                </div>
            )}
            {!numbers && (
                <div className="pr-3">
                    <Stepper item={item} inventory={inventory} />
                </div>
            )}
        </li>
    )
}
