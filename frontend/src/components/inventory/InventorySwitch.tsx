import { useEffect, useRef } from "react"
import { useSearchParams } from "react-router-dom"
import Notice from "@/components/ui/Notice"
import { useOnboardedUser } from "@/contexts/authContext"
import { useBootstrapped } from "@/contexts/bootstrapContext"
import { needsOrder } from "@/lib/inventoryApi"
import { isMyPart, type Part } from "@/lib/partsApi"
import { viewOf, type PageView } from "@/lib/partsView"
import { useInventory } from "@/lib/useInventory"
import { focusRing } from "@/lib/uiClasses"

const VIEWS: { key: PageView; label: string }[] = [
    { key: "mine", label: "Mine" }, { key: "all", label: "All parts" }, { key: "inventory", label: "Inventory" },
]

// Each half draws its own switch, so a pick has to hand focus on to the next one.
let picked = false

/** My parts, all parts or the inventory: one choice for the whole page. */
export default function InventorySwitch({ toOrder, parts }: {
    /** How many things need ordering. */
    toOrder: number
    /** The parts being counted; the last ones seen when left out. */
    parts?: Part[]
}) {
    const user = useOnboardedUser()
    const [known] = useBootstrapped<Part[] | null>("parts", null)
    const counted = parts ?? known
    const counts = { mine: counted?.filter(p => isMyPart(p, user.id)).length, all: counted?.length, inventory: toOrder || undefined }
    const [params, setParams] = useSearchParams()
    const current = viewOf(params)
    const group = useRef<HTMLDivElement>(null)
    useEffect(() => {
        if (!picked) return
        picked = false
        group.current?.querySelector<HTMLElement>("[aria-checked=true]")?.focus()
    }, [current])
    const pick = (view: PageView) => setParams(prev => {
        const next = new URLSearchParams(prev)
        // What's open belongs to its own half.
        if (view === "inventory") { next.delete("part"); next.delete("questions") } else next.delete("item")
        if (view === "all") next.delete("view")
        else next.set("view", view)
        return next
    }, { replace: true })

    return (
        <div ref={group} role="radiogroup" aria-label="Show" className="flex gap-1 p-1 rounded-xl border theme-border w-full md:w-auto md:self-start" style={{ background: "var(--theme-button-bg)" }}>
            {VIEWS.map(v => {
                const on = v.key === current
                const count = counts[v.key]
                return (
                    <button key={v.key} type="button" role="radio" aria-checked={on} onClick={() => { if (!on) { picked = true; pick(v.key) } }}
                        aria-label={v.key === "inventory" && count ? `${v.label}, ${count} to order` : undefined}
                        className={`flex-1 md:flex-none min-h-11 md:min-h-9 relative before:absolute before:inset-x-0 before:-inset-y-1 before:content-[''] px-2 md:px-4 rounded-lg text-sm font-semibold whitespace-nowrap cursor-pointer ${focusRing}`}
                        style={{
                            background: on ? "var(--theme-bg)" : "transparent",
                            color: on ? "var(--theme-text-contrast)" : "var(--theme-subtext-color)",
                            boxShadow: on ? "0 0 0 1px var(--theme-border)" : "none",
                        }}>
                        {v.label}{count !== undefined && <span className="font-normal opacity-80"> {count}</span>}
                    </button>
                )
            })}
        </div>
    )
}

/** The switch as the parts list shows it, with a count that couldn't be saved. */
export function PartsViewSwitch({ parts }: { parts: Part[] }) {
    const { items, actionError, clearError } = useInventory()
    return (
        <>
            <InventorySwitch toOrder={items.filter(needsOrder).length} parts={parts} />
            {actionError && (
                <div className="sticky top-2 z-10">
                    <Notice onDismiss={clearError}>{actionError}</Notice>
                </div>
            )}
        </>
    )
}
