import { useEffect, useRef, useState } from "react"
import { useLocation, useSearchParams } from "react-router-dom"
import { Plus, Search, X } from "lucide-react"
import Button from "@/components/ui/Button"
import Checkbox from "@/components/ui/Checkbox"
import EmptyState from "@/components/ui/EmptyState"
import FormFooter from "@/components/ui/FormFooter"
import Notice from "@/components/ui/Notice"
import Skeleton from "@/components/ui/Skeleton"
import InventorySwitch from "@/components/inventory/InventorySwitch"
import ItemDetail, { ItemSheet } from "@/components/inventory/ItemDetail"
import ItemFormSheet from "@/components/inventory/ItemFormSheet"
import ItemRow, { type Entering } from "@/components/inventory/ItemRow"
import { usePageHeader } from "@/contexts/pageHeaderContext"
import { createItem, fetchItem, groupInventory, needsOrder, searchInventory, type InventoryGroup, type InventoryItem } from "@/lib/inventoryApi"
import { failMessage } from "@/lib/taskFormat"
import { useHeldOrder } from "@/lib/useHeldOrder"
import { useInventory } from "@/lib/useInventory"
import { SIDE_PANEL_MIN, useWindowWidth } from "@/lib/useWindowWidth"
import { focusRing, typeTitle } from "@/lib/uiClasses"
import { useSidePanelKeys } from "@/lib/useSidePanelKeys"

const GONE = "That item doesn't exist any more."

/** The Inventory half of the Parts page. The open item is in the URL (`?item=<id>`). */
export default function InventoryView() {
    usePageHeader("Parts")
    const inventory = useInventory()
    const { loading, loadError, actionError, clearError, clearActionError, find, applyItem } = inventory
    const wide = useWindowWidth() >= SIDE_PANEL_MIN

    const [query, setQuery] = useState("")
    const [wantArchived, setWantArchived] = useState(false)
    const showArchived = wantArchived && inventory.canArchive
    const [entering, setEntering] = useState<{ id: string; what: Entering } | null>(null)
    const [creating, setCreating] = useState(false)
    const [adding, setAdding] = useState(false)
    const [addError, setAddError] = useState<string | null>(null)
    const [editingId, setEditingId] = useState<string | null>(null)
    const [linkError, setLinkError] = useState<string | null>(null)

    const [params, setParams] = useSearchParams()
    const location = useLocation()
    const openId = params.get("item")
    const openItem = openId ? find(openId) ?? null : null
    const setOpenId = (id: string | null) => setParams(prev => {
        const next = new URLSearchParams(prev)
        if (id) next.set("item", id)
        else next.delete("item")
        return next
    }, { replace: true, state: location.state })
    const setOpenIdRef = useRef(setOpenId)
    useEffect(() => { setOpenIdRef.current = setOpenId })
    const open = (id: string | null) => {
        clearActionError()
        setLinkError(null)
        setEntering(null)
        setOpenId(id)
    }

    const found = openItem !== null
    // Not in the list (archived, or newer than it): ask for that one item.
    useEffect(() => {
        if (found) setLinkError(null)
        if (!openId || found || loading) return
        let current = true
        setLinkError(null)
        fetchItem(openId).then(
            item => { if (current) applyItem(item) },
            (err: { status?: number }) => {
                if (!current) return
                if (err.status === 404 || err.status === 422) {
                    setLinkError(GONE)
                    setOpenIdRef.current(null)
                } else setLinkError("Couldn't load that item.")
            },
        )
        return () => { current = false }
    }, [openId, found, loading, applyItem])

    const { loadArchived } = inventory
    useEffect(() => { if (showArchived) void loadArchived() }, [showArchived, loadArchived])

    const source = showArchived ? inventory.archivedItems : inventory.items
    const all = source ?? []
    const visible = searchInventory(all, query)
    // Just added, and its first quantity not typed yet.
    const uncounted = entering?.what === "count" ? entering.id : null
    const { groups, touch } = useHeldOrder(
        showArchived
            ? [{ key: "rest" as const, heading: null, items: [...visible].sort((a, b) => a.name.localeCompare(b.name)) }]
            : groupInventory(visible, uncounted),
        `${showArchived} ${query}`,
        entering !== null,
    )
    const places = [...new Set(inventory.items.flatMap(i => i.location ?? []))].sort((a, b) => a.localeCompare(b))
    const toOrder = inventory.items.filter(i => i.id !== uncounted && needsOrder(i)).length
    const canAdd = inventory.canStock && !showArchived
    const listLoading = showArchived ? inventory.archivedItems === null && !inventory.archivedError : loading
    const listError = showArchived ? inventory.archivedError : loadError
    const panel = wide && openItem
    const panelRef = useSidePanelKeys(panel ? panel.id : null,
        id => document.querySelector<HTMLElement>(`[data-item-id="${CSS.escape(id)}"] button[data-name]`), () => open(null))
    const typed = query.trim()

    /** Makes the thing just searched for and leaves the cursor in its quantity. */
    async function add() {
        if (adding) return
        setAdding(true)
        setAddError(null)
        try {
            const item = await createItem({ name: typed })
            applyItem(item)
            setEntering({ id: item.id, what: "count" })
        } catch (err) {
            const other = (err as { id?: string }).id
            if (other) open(other)
            setAddError(failMessage(err, "Couldn't add it."))
        } finally {
            setAdding(false)
        }
    }

    const row = (item: InventoryItem, group: InventoryGroup["key"]) => (
        <ItemRow key={item.id} item={item} group={group} inventory={inventory} selected={openId === item.id} places={places}
            entering={entering?.id === item.id ? entering.what : null}
            onEnter={what => setEntering(what && { id: item.id, what })}
            // Done with it, so the search that led to adding it goes.
            onPlaced={() => setQuery("")}
            onOpen={() => open(openId === item.id ? null : item.id)} />
    )
    const pageError = linkError ?? addError ?? (!openItem ? actionError : null)
    const newItem = inventory.canStock && <Button variant="outlined" onClick={() => setCreating(true)}>New item</Button>

    return (
        <div className="max-w-6xl mx-auto px-4 md:px-6 py-4 md:py-6 pb-28 flex flex-col gap-4">
            <InventorySwitch toOrder={toOrder} />

            <div className="flex items-center gap-2 md:gap-3">
                <label className="rounded-lg border theme-outline theme-bg theme-text px-3 min-h-11 md:min-h-10 text-sm flex-1 min-w-0 md:max-w-xs flex items-center gap-2 focus-within:ring-2 focus-within:ring-[var(--theme-text-contrast)]">
                    <Search size={16} className="shrink-0 theme-subtext-color" aria-hidden="true" />
                    <input type="search" value={query} maxLength={200} placeholder="Search inventory" aria-label="Search inventory"
                        onChange={e => { setQuery(e.target.value); setAddError(null); setEntering(null) }}
                        onKeyDown={e => {
                            // Nothing to show for it, so Enter does what the one button there does.
                            if (e.key !== "Enter" || e.nativeEvent.isComposing || !canAdd || !typed || visible.length > 0 || listLoading || listError) return
                            e.preventDefault()
                            void add()
                        }}
                        className="flex-1 min-w-0 bg-transparent outline-none text-base md:text-sm placeholder:text-[var(--theme-subtext-color)]" />
                </label>
                {/* With nothing at all, the empty list offers it. */}
                {canAdd && (all.length > 0 || typed) && <span className="shrink-0">{newItem}</span>}
            </div>

            {listError && <Notice>{listError} <Button variant="text" onClick={() => void (showArchived ? loadArchived() : inventory.retryLoad())}>Try again</Button></Notice>}
            {pageError && (
                <div className="sticky top-2 z-10">
                    <Notice onDismiss={() => { setLinkError(null); setAddError(null); clearError() }}>{pageError}</Notice>
                </div>
            )}

            <div className="flex items-start gap-5">
                <div className="flex-1 min-w-0">
                    {listLoading ? (
                        <div role="status" aria-label="Loading inventory" className="flex flex-col gap-2">
                            {[0, 1, 2, 3].map(i => <Skeleton key={i} className="h-16 w-full rounded-xl" />)}
                        </div>
                    ) : listError && all.length === 0 ? null : visible.length > 0 ? (
                        // Left to itself the browser scrolls after a row that moves.
                        <ul onPointerDownCapture={touch} onClickCapture={touch} onKeyDownCapture={touch}
                            // Open while a place is being typed, so its suggestions aren't cut off.
                            className={`rounded-xl border theme-border theme-bg [overflow-anchor:none] ${entering?.what === "place" ? "" : "overflow-hidden"} divide-y divide-[var(--theme-border)]`}>
                            {/* One flat list, headings among the rows: a row that changes group is moved, not remade. */}
                            {groups.flatMap(g => [
                                g.heading !== null && (
                                    <li key={`group ${g.key}`}>
                                        <h2 className="flex items-baseline justify-between gap-2 px-4 pt-4 pb-2 text-xs font-semibold uppercase tracking-widest theme-subtext-color">
                                            <span className="min-w-0 break-words">{g.heading}</span>
                                            <span className="tracking-normal">{g.items.length}</span>
                                        </h2>
                                    </li>
                                ),
                                ...g.items.map(item => row(item, g.key)),
                            ])}
                        </ul>
                    ) : (
                        <div className="rounded-xl border theme-border theme-bg">
                            {typed ? (
                                canAdd ? (
                                    <div className="p-3">
                                        <Button variant="outlined" className="w-full h-auto! min-h-11 py-2 whitespace-normal! wrap-anywhere" disabled={adding} onClick={() => void add()}>
                                            <Plus size={16} className="shrink-0" aria-hidden="true" />Add "{typed}"
                                        </Button>
                                    </div>
                                ) : <p className="px-4 py-3 text-sm theme-subtext-color">No items match</p>
                            ) : showArchived ? (
                                <EmptyState variant="screen" title="No archived items" />
                            ) : (
                                <EmptyState variant="screen" title="Nothing in the inventory yet" action={newItem} />
                            )}
                        </div>
                    )}
                </div>

                {panel && (
                    <aside ref={panelRef} tabIndex={-1} aria-label="Item details"
                        className={`w-[400px] shrink-0 sticky top-4 self-start rounded-xl border theme-border theme-bg flex flex-col ${focusRing}`}
                        style={{ maxHeight: "calc(var(--app-vh, 100dvh) - 7rem)" }}>
                        <div className="flex items-start gap-2 px-5 pt-4 pb-3 border-b theme-border">
                            <h2 className={`flex-1 min-w-0 leading-snug theme-h1-color wrap-anywhere ${typeTitle}`}>{panel.name}</h2>
                            <Button variant="icon" aria-label="Close item details" onClick={() => open(null)}><X size={18} /></Button>
                        </div>
                        <div className="flex-1 min-h-0 overflow-y-auto theme-scrollbar px-5 py-4">
                            <ItemDetail key={panel.id} item={panel} inventory={inventory} onEdit={() => setEditingId(panel.id)} />
                        </div>
                        {actionError && (
                            <FormFooter className="rounded-b-xl"><Notice className="flex-1 min-w-0" onDismiss={clearError}>{actionError}</Notice></FormFooter>
                        )}
                    </aside>
                )}
            </div>

            {inventory.canArchive && (
                <label className="self-start flex items-center gap-2 rounded-lg border theme-border theme-bg px-3 min-h-11 text-sm theme-text cursor-pointer">
                    <Checkbox checked={showArchived} onChange={() => setWantArchived(v => !v)} />
                    Show archived
                </label>
            )}

            {!wide && openItem && <ItemSheet key={openItem.id} item={openItem} inventory={inventory} onClose={() => open(null)} onOpenOther={open} />}

            {creating && <ItemFormSheet mode="create" inventory={inventory} initialName={typed} onClose={() => setCreating(false)} onOpenOther={open} />}
            {panel && editingId === panel.id && <ItemFormSheet mode="edit" item={panel} inventory={inventory} onClose={() => setEditingId(null)} onOpenOther={open} />}
        </div>
    )
}
