import { useEffect, useRef } from "react"
import { useSearchParams } from "react-router-dom"
import Notice from "@/components/ui/Notice"
import { needsOrder } from "@/lib/inventoryApi"
import { useInventory } from "@/lib/useInventory"
import { focusRing } from "@/lib/uiClasses"

const VIEWS = [{ value: "", label: "Parts" }, { value: "inventory", label: "Inventory" }]

// Each view draws its own switch, so a pick has to hand focus on to the next one.
let picked = false

/** Parts or Inventory: the two halves of the page, kept in the URL (`?view=inventory`). */
export default function InventorySwitch({ toOrder }: {
    /** How many things need ordering. */
    toOrder: number
}) {
    const [params, setParams] = useSearchParams()
    const current = params.get("view") === "inventory" ? "inventory" : ""
    const group = useRef<HTMLDivElement>(null)
    useEffect(() => {
        if (!picked) return
        picked = false
        group.current?.querySelector<HTMLElement>("[aria-pressed=true]")?.focus()
    }, [current])
    const pick = (view: string) => setParams(prev => {
        const next = new URLSearchParams(prev)
        next.delete("part")
        next.delete("item")
        if (view) next.set("view", view)
        else next.delete("view")
        return next
    }, { replace: true })

    return (
        <div ref={group} role="group" aria-label="View" className="grid grid-cols-2 w-full md:w-72 rounded-lg border theme-outline theme-bg overflow-hidden">
            {VIEWS.map(v => {
                const on = v.value === current
                const count = v.value === "inventory" ? toOrder : 0
                return (
                    <button key={v.label} type="button" aria-pressed={on} onClick={() => { if (!on) { picked = true; pick(v.value) } }}
                        aria-label={count > 0 ? `${v.label}, ${count} to order` : undefined}
                        className={`flex items-center justify-center gap-2 min-h-11 md:min-h-10 text-sm cursor-pointer focus-visible:ring-inset ${focusRing} ${on ? "font-semibold theme-text-contrast" : "theme-text"}`}
                        style={on ? { background: "color-mix(in oklch, var(--theme-text-contrast) 16%, var(--theme-bg))" } : undefined}>
                        {v.label}
                        {count > 0 && <span className="text-xs font-bold theme-text-contrast">{count}</span>}
                    </button>
                )
            })}
        </div>
    )
}

/** The switch as the parts list shows it, with a count that couldn't be saved. */
export function PartsViewSwitch() {
    const { items, actionError, clearError } = useInventory()
    return (
        <>
            <InventorySwitch toOrder={items.filter(needsOrder).length} />
            {actionError && (
                <div className="sticky top-2 z-10">
                    <Notice onDismiss={clearError}>{actionError}</Notice>
                </div>
            )}
        </>
    )
}
