import { Minus, Plus } from "lucide-react"
import Button from "@/components/ui/Button"
import type { InventoryItem } from "@/lib/inventoryApi"
import type { Inventory } from "@/lib/useInventory"
import { focusRing, waitingClass } from "@/lib/uiClasses"

/** The quantity, with - and + for whoever may count it. */
export default function Stepper({ item, inventory, onRecount }: {
    item: InventoryItem
    inventory: Inventory
    /** Makes the number itself a button. */
    onRecount?: () => void
}) {
    const shown = inventory.shown(item)
    const counts = inventory.canStock && item.archived_at === null
    // Held open where there's no +, so the numbers stay in one column.
    const plus = !item.ordered_at || inventory.canPut(item)
    const number = "min-w-10 text-center text-base font-semibold tabular-nums theme-h1-color"

    return (
        <div className="flex items-center shrink-0">
            {counts && (
                <Button variant="icon" aria-label={`Take one ${item.name}`} aria-disabled={!inventory.canTake(item)}
                    className={`border theme-outline touch-manipulation ${waitingClass}`} onClick={() => inventory.step(item, -1)}>
                    <Minus size={16} aria-hidden="true" />
                </Button>
            )}
            {onRecount && counts ? (
                <button type="button" data-recount aria-label={`Recount, ${shown} now`} onClick={onRecount}
                    className={`${number} h-11 px-2 rounded-lg underline decoration-dotted underline-offset-4 cursor-pointer ${focusRing}`}>
                    {shown}
                </button>
            ) : (
                <span className={`${number} px-1`}><span className="sr-only">Quantity </span>{shown}</span>
            )}
            {counts && (plus ? (
                <Button variant="icon" aria-label={`Add one ${item.name}`} aria-disabled={!inventory.canPut(item)}
                    className={`border theme-outline touch-manipulation ${waitingClass}`} onClick={() => inventory.step(item, 1)}>
                    <Plus size={16} aria-hidden="true" />
                </Button>
            ) : <span aria-hidden="true" className="w-11" />)}
        </div>
    )
}
