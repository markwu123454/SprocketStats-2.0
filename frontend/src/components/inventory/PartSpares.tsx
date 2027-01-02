import { useRef, useState } from "react"
import { Link } from "react-router-dom"
import { PackagePlus } from "lucide-react"
import Button from "@/components/ui/Button"
import { useOnboardedUser } from "@/contexts/authContext"
import { addSpares } from "@/lib/inventoryApi"
import { publishItem } from "@/lib/inventoryCounts"
import { useInventory } from "@/lib/useInventory"
import type { Part } from "@/lib/partsApi"
import { can } from "@/lib/permissions"
import { failMessage } from "@/lib/taskFormat"
import type { PartBoard } from "@/lib/usePartBoard"
import { focusRing, waitingClass } from "@/lib/uiClasses"

const linkClass = `rounded-lg font-semibold underline underline-offset-2 theme-text-contrast ${focusRing}`
const itemLink = (id: string) => `/parts?view=inventory&item=${id}`

/** From the inventory itself, which hears of a count the part list is still behind on. */
function SpareCount({ spares }: { spares: { id: string; quantity: number } }) {
    const { find, shown } = useInventory()
    const item = find(spares.id)
    return (
        <Link to={itemLink(spares.id)} className={`self-start flex items-center min-h-11 -my-2 text-sm ${linkClass}`}>
            {item ? shown(item) : spares.quantity} in inventory
        </Link>
    )
}

/** A part's copies on the shelf: how many, or one tap to put the extra ones there. */
export default function PartSpares({ part, board }: { part: Part; board: PartBoard }) {
    const user = useOnboardedUser()
    const [saving, setSaving] = useState(false)
    const busy = useRef(false)
    // The item these would go to, when it's been archived.
    const [archivedId, setArchivedId] = useState<string | null>(null)

    if (part.inventory) return <SpareCount spares={part.inventory} />
    const extra = part.qty_made - part.qty_needed
    const made = part.stage === "made" || part.stage === "installed"
    const allowed = board.canView && can(user.permissions, "tasks.participate")
    if (!made || extra <= 0 || part.archived_at !== null || !allowed) return null

    async function put() {
        if (busy.current) return
        busy.current = true
        setSaving(true)
        board.setActionError(null)
        try {
            const item = await addSpares(part.id, extra)
            publishItem(item)
            board.applyPart({ ...part, inventory: { id: item.id, quantity: item.quantity } })
        } catch (err) {
            const { status, id } = err as { status?: number; id?: string }
            if (status === 409 && id) setArchivedId(id)
            else board.setActionError(failMessage(err, "Couldn't add the spares."))
        }
        busy.current = false
        setSaving(false)
    }

    if (archivedId) {
        return (
            <p role="status" className="text-sm theme-text">
                Its inventory item is archived. <Link to={itemLink(archivedId)} className={`inline-flex items-center min-h-11 -my-3 ${linkClass}`}>Open it</Link>
            </p>
        )
    }

    return (
        <Button variant="outlined" className={waitingClass} aria-disabled={saving} onClick={() => void put()}>
            <PackagePlus size={16} aria-hidden="true" />Put {extra} {extra === 1 ? "spare" : "spares"} in inventory
        </Button>
    )
}
