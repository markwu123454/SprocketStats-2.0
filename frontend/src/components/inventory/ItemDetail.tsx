import { useEffect, useState, type ReactNode } from "react"
import { Link } from "react-router-dom"
import { ChevronDown, ChevronRight, ExternalLink, Pencil } from "lucide-react"
import Button from "@/components/ui/Button"
import FormFooter from "@/components/ui/FormFooter"
import Notice from "@/components/ui/Notice"
import Sheet from "@/components/ui/Sheet"
import ItemFormSheet from "@/components/inventory/ItemFormSheet"
import NumberEntry from "@/components/inventory/NumberEntry"
import Stepper from "@/components/inventory/Stepper"
import { fetchItem, needsOrder, type InventoryChange, type InventoryItem } from "@/lib/inventoryApi"
import { MONTHS } from "@/lib/taskFormat"
import type { Inventory } from "@/lib/useInventory"
import { useRefocus } from "@/lib/useRefocus"
import { buttonClass, focusRing, typeH2, typeTitle } from "@/lib/uiClasses"

const labelClass = `${typeH2} theme-subtext-color`

const day = (iso: string) => {
    const d = new Date(iso)
    return `${MONTHS[d.getMonth()]} ${d.getDate()}`
}

/** What's happened to the count, fetched when the details open and again after a change. */
function History({ item }: { item: InventoryItem }) {
    const [changes, setChanges] = useState<InventoryChange[]>([])
    const [open, setOpen] = useState(false)
    useEffect(() => {
        let current = true
        // A failed fetch keeps what's there; history is never worth an error.
        fetchItem(item.id).then(detail => { if (current) setChanges(detail.changes) }, () => {})
        return () => { current = false }
    }, [item.id, item.quantity, item.updated_at])

    if (changes.length === 0) return null
    return (
        <div className="border-t theme-border pt-2 flex flex-col">
            <button type="button" aria-expanded={open} onClick={() => setOpen(v => !v)}
                className={`self-start flex items-center gap-1 min-h-11 rounded-lg text-sm font-semibold theme-subtext-color cursor-pointer ${focusRing}`}>
                {open ? <ChevronDown size={14} aria-hidden="true" /> : <ChevronRight size={14} aria-hidden="true" />}
                History
            </button>
            {open && (
                <ul aria-label="History" className="divide-y divide-[var(--theme-border)]">
                    {changes.map(c => (
                        <li key={c.id} className="flex items-baseline gap-3 py-2">
                            <span className="w-14 shrink-0 text-sm font-semibold tabular-nums theme-h1-color">{c.delta > 0 ? `+${c.delta}` : `−${-c.delta}`}</span>
                            <span className="flex-1 min-w-0 text-xs theme-subtext-color wrap-anywhere">{[day(c.created_at), c.by_name].filter(Boolean).join(" · ")}</span>
                            <span className="text-xs theme-subtext-color whitespace-nowrap">{c.quantity_after} left</span>
                        </li>
                    ))}
                </ul>
            )}
        </div>
    )
}

/** Everything about one item. Only the contents: the surface around it shows the name and errors. */
export default function ItemDetail({ item, inventory, onEdit }: {
    item: InventoryItem
    inventory: Inventory
    onEdit: () => void
}) {
    const [entering, setEntering] = useState<"count" | "arrived" | null>(null)
    const [quantityRef, refocus] = useRefocus<HTMLDivElement>()
    const close = (...back: string[]) => {
        refocus(...back, "[data-recount]")
        setEntering(null)
    }
    const archived = item.archived_at !== null
    const stock = inventory.canStock && !archived

    const facts: [string, ReactNode][] = [
        ["Location", item.location],
        ["Warn at", item.low_at === null ? null : `${item.low_at} or fewer`],
        ["Spare of", item.part_id && (
            <Link to={`/parts?part=${item.part_id}`} className={`inline-flex items-center min-h-11 -my-3 rounded underline underline-offset-2 theme-text-contrast ${focusRing}`}>
                {item.part_name}{item.part_number ? ` (${item.part_number})` : ""}
            </Link>
        )],
    ]
    const shownFacts = facts.filter(([, value]) => value)
    const link = item.link && /^https?:\/\//i.test(item.link) ? item.link : null

    return (
        <div className="flex flex-col gap-5">
            <div ref={quantityRef} className="flex flex-col gap-3">
                <div className="flex items-center justify-between gap-3">
                    <span className={labelClass}>Quantity</span>
                    <Stepper item={item} inventory={inventory} onRecount={() => setEntering("count")} />
                </div>
                {entering && (
                    <NumberEntry label={entering === "arrived" ? "How many arrived" : "How many there are"}
                        initial={entering === "count" ? String(inventory.shown(item)) : ""}
                        onCancel={() => close(...(entering === "arrived" ? ["[data-arrived]"] : []))}
                        onSave={n => {
                            close()
                            void (entering === "arrived" ? inventory.arrived(item, n) : inventory.recount(item, n))
                        }} />
                )}
                {item.ordered_at && (
                    <span className="text-sm theme-text">Ordered {day(item.ordered_at)}{item.ordered_by_name ? ` by ${item.ordered_by_name}` : ""}</span>
                )}
                {stock && item.ordered_at && entering !== "arrived" && (
                    <div className="flex items-center gap-2">
                        <Button data-arrived onClick={() => setEntering("arrived")}>Arrived</Button>
                        <Button variant="text" onClick={() => void inventory.order(item, false)}>Not ordered</Button>
                    </div>
                )}
                {stock && needsOrder(item) && <Button onClick={() => void inventory.order(item, true)}>Mark ordered</Button>}
                {link && (
                    <a href={link} target="_blank" rel="noopener noreferrer" className={buttonClass({ variant: "outlined" })}>
                        <ExternalLink size={16} aria-hidden="true" />Buy
                    </a>
                )}
            </div>

            {shownFacts.length > 0 && (
                <div className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-3 items-baseline border-t theme-border pt-4">
                    {shownFacts.map(([label, value]) => (
                        <div key={label} className="contents">
                            <span className={labelClass}>{label}</span>
                            <span className="min-w-0 text-sm theme-text wrap-anywhere">{value}</span>
                        </div>
                    ))}
                </div>
            )}

            {item.note && (
                <div className="border-t theme-border pt-4 flex flex-col gap-2">
                    <h4 className={labelClass}>Note</h4>
                    <p className="text-sm theme-text whitespace-pre-wrap wrap-anywhere">{item.note}</p>
                </div>
            )}

            {!inventory.offline && <History item={item} />}

            <div className="border-t theme-border pt-3 flex flex-col gap-2">
                <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs theme-subtext-color">
                    <span>Added {day(item.created_at)}{item.created_by_name ? ` by ${item.created_by_name}` : ""}</span>
                    {archived && <span>Archived</span>}
                </div>
                {archived ? (
                    inventory.canArchive && <Button variant="outlined" className="self-end" onClick={() => void inventory.restore(item)}>Restore</Button>
                ) : (inventory.canArchive || inventory.canStock) && (
                    <div className="flex items-center justify-between gap-2">
                        {inventory.canArchive && <Button variant="danger" className="-ml-4" onClick={() => void inventory.archive(item)}>Archive</Button>}
                        {inventory.canStock && <Button variant="outlined" className="ml-auto" onClick={onEdit}><Pencil size={16} aria-hidden="true" />Edit</Button>}
                    </div>
                )}
            </div>
        </div>
    )
}

/** An item's details in a sheet, with its errors and its edit form. */
export function ItemSheet({ item, inventory, onClose, onOpenOther }: {
    item: InventoryItem
    inventory: Inventory
    onClose: () => void
    onOpenOther: (id: string) => void
}) {
    const [editing, setEditing] = useState(false)
    const close = () => { inventory.clearError(); onClose() }
    return (
        <>
            <Sheet title="Item" onClose={close}
                footer={inventory.actionError && (
                    <FormFooter safeArea><Notice className="flex-1 min-w-0" onDismiss={inventory.clearError}>{inventory.actionError}</Notice></FormFooter>
                )}>
                <h3 className={`mb-4 leading-snug theme-h1-color wrap-anywhere ${typeTitle}`}>{item.name}</h3>
                <ItemDetail key={item.id} item={item} inventory={inventory} onEdit={() => setEditing(true)} />
            </Sheet>
            {editing && <ItemFormSheet mode="edit" item={item} inventory={inventory} onClose={() => setEditing(false)} onOpenOther={onOpenOther} />}
        </>
    )
}
