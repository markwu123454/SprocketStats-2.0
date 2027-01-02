import { useEffect, useRef, useState } from "react"
import { useLocation, useSearchParams } from "react-router-dom"
import { ArrowUpDown, Plus, Search, SlidersHorizontal, X } from "lucide-react"
import Button from "@/components/ui/Button"
import Checkbox from "@/components/ui/Checkbox"
import Dropdown from "@/components/ui/Dropdown"
import EmptyState from "@/components/ui/EmptyState"
import FormFooter from "@/components/ui/FormFooter"
import Notice from "@/components/ui/Notice"
import Skeleton from "@/components/ui/Skeleton"
import InventoryView from "@/components/inventory/InventoryView"
import { PartsViewSwitch } from "@/components/inventory/InventorySwitch"
import PartBatch, { UploadDrawingsButton } from "@/components/parts/PartBatch"
import PartCard from "@/components/parts/PartCard"
import PartDetail, { PartSheet } from "@/components/parts/PartDetail"
import PartFormSheet from "@/components/parts/PartFormSheet"
import StepButton from "@/components/parts/StepButton"
import { useOnboardedUser } from "@/contexts/authContext"
import { usePageHeader } from "@/contexts/pageHeaderContext"
import {
    NO_FILTERS, PROCESS_LABEL, STAGES, STAGE_LABEL, fetchPart, filterParts, isMyPart, isPartDone, isToMake,
    type Part, type PartFilters,
} from "@/lib/partsApi"
import { viewOf } from "@/lib/partsView"
import { useBatchUpload } from "@/lib/useBatchUpload"
import { PART_SORTS, asPartSort, groupParts, queueParts, type PartSort } from "@/lib/partSort"
import { useIsMobile } from "@/lib/useIsMobile"
import { usePartBoard } from "@/lib/usePartBoard"
import { useKeepFocus } from "@/lib/useKeepFocus"
import { useSidePanelKeys } from "@/lib/useSidePanelKeys"
import { useStepUndo } from "@/lib/useStepUndo"
import { SIDE_PANEL_MIN, useWindowWidth } from "@/lib/useWindowWidth"
import { focusRing, typeTitle } from "@/lib/uiClasses"

const CONTROL = "rounded-lg border theme-outline theme-bg theme-text px-3 min-h-11 md:min-h-10 text-sm"
const GONE = "That part doesn't exist any more."
const LOAD_FAILED = "Couldn't load that part."
const SORT_KEY = "parts-sort"

const STAGE_OPTIONS = [{ value: "", label: "All stages" }, ...STAGES.map(s => ({ value: s, label: STAGE_LABEL[s] }))]
const PROCESS_OPTIONS = [
    { value: "", label: "Any process" },
    { value: "none", label: "No process" },
    ...Object.entries(PROCESS_LABEL).map(([value, label]) => ({ value, label })),
]

/** Parts (mine, to make or all) and beside them the inventory (`?view=`). */
export default function PartsPage() {
    const [params] = useSearchParams()
    const user = useOnboardedUser()
    return viewOf(params, user.permissions) === "inventory" ? <InventoryView /> : <PartsList />
}

/**
 * Every part in one list, with search and filters. A row opens the part's
 * details: a side panel on a wide screen, a sheet otherwise. The open part is
 * in the URL (`?part=<id>`), so a link or a refresh comes back to it.
 */
function PartsList() {
    usePageHeader("Parts")
    const user = useOnboardedUser()
    const board = usePartBoard()
    const steps = useStepUndo(board)
    const list = useRef<HTMLDivElement>(null)
    const filterButton = useRef<HTMLButtonElement>(null)
    // The button, not the search field, which would raise a phone's keyboard.
    const keepFocus = useKeepFocus(list, () => list.current?.querySelector("[data-part-id]") ? null : filterButton.current)
    const { loading, loadError, actionError, setActionError, find, applyPart } = board
    const isMobile = useIsMobile()
    const wide = useWindowWidth() >= SIDE_PANEL_MIN
    const upload = useBatchUpload(board)

    const [filters, setFilters] = useState<PartFilters>(NO_FILTERS)
    const set = (patch: Partial<PartFilters>) => setFilters(f => ({ ...f, ...patch }))
    const [sort, setSort] = useState<PartSort>(() => asPartSort(localStorage.getItem(SORT_KEY)))
    const pickSort = (value: string) => {
        setSort(asPartSort(value))
        localStorage.setItem(SORT_KEY, value)
    }
    const [filtersOpen, setFiltersOpen] = useState(false)
    const [wantArchived, setWantArchived] = useState(false)
    const [editingId, setEditingId] = useState<string | null>(null)
    const [creating, setCreating] = useState(false)
    const [linkError, setLinkError] = useState<string | null>(null)
    const [linkAttempt, setLinkAttempt] = useState(0)

    // ── The open part lives in the URL ──────────────────────────────
    const [params, setParams] = useSearchParams()
    const location = useLocation()
    const openId = params.get("part")
    const view = viewOf(params, user.permissions)
    // The shop's queue has its own order and only two stages, so no stage filter, sort or archive.
    const queue = view === "make"
    const showArchived = wantArchived && board.canEdit && !queue
    const showAll = () => setParams(prev => {
        const next = new URLSearchParams(prev)
        next.set("view", "all")
        return next
    }, { replace: true, state: location.state })
    const openPart = openId ? find(openId) ?? null : null
    const setOpenId = (id: string | null) => setParams(prev => {
        const next = new URLSearchParams(prev)
        if (id) next.set("part", id)
        else next.delete("part")
        // Only a push's own link goes straight to the questions.
        next.delete("questions")
        return next
    }, { replace: true, state: location.state })
    const setOpenIdRef = useRef(setOpenId)
    useEffect(() => { setOpenIdRef.current = setOpenId })

    // A row that was clicked is already on screen; a linked part may need scrolling to.
    const clicked = useRef<string | null>(null)
    function open(part: Part | null) {
        setActionError(null)
        setLinkError(null)
        clicked.current = part?.id ?? null
        setOpenId(part?.id ?? null)
    }

    const found = openPart !== null
    useEffect(() => {
        setActionError(null)
    }, [openId, setActionError])
    // Not in the list (archived, or newer than it): ask for that one part.
    useEffect(() => {
        // It's here after all, so nothing about a link is left to say.
        if (found) setLinkError(null)
        if (!openId || found || loading) return
        let current = true
        setLinkError(null)
        fetchPart(openId).then(
            part => { if (current) applyPart(part) },
            (err: { status?: number }) => {
                if (!current) return
                // 422: not an id at all.
                if (err.status === 404 || err.status === 422) {
                    setLinkError(GONE)
                    setOpenIdRef.current(null)
                } else {
                    setLinkError(LOAD_FAILED)
                }
            },
        )
        return () => { current = false }
    }, [openId, found, loading, applyPart, linkAttempt])
    useEffect(() => {
        if (!openId || !found || clicked.current === openId) return
        document.querySelector(`[data-part-id="${CSS.escape(openId)}"]`)?.scrollIntoView?.({ block: "nearest" })
    }, [openId, found])

    // ── The list ────────────────────────────────────────────────────
    const { loadArchived } = board
    useEffect(() => { if (showArchived) void loadArchived() }, [showArchived, loadArchived])

    const source = showArchived ? board.archivedParts : board.parts
    const all = source ?? []
    const subsystems = [...new Set(all.map(p => p.subsystem))].sort((a, b) => a.localeCompare(b))
    // A filter on a value that's no longer in the list would hide everything, with nothing to show why.
    const active: PartFilters = {
        ...filters,
        subsystem: subsystems.includes(filters.subsystem) ? filters.subsystem : "",
        stage: queue ? "" : filters.stage,
    }
    const mine = all.filter(p => isMyPart(p, user.id))
    // A part just moved on a row stays where it was until its Undo goes.
    const inView = view === "mine" ? mine : all
    const placed = inView.map(steps.placed)
    const viewed = queue ? placed.filter(isToMake) : placed
    const visible = filterParts(viewed, active)
    const byId = new Map(all.map(p => [p.id, p]))
    const groups = queue ? queueParts(visible) : groupParts(visible, sort)
    // Dates show where they set the order.
    const dated = queue || sort === "due"
    // Stage counts only where it's behind the button: on web it has its own control.
    const activeFilters = (isMobile && active.stage ? 1 : 0) + (active.process ? 1 : 0) + (active.subsystem ? 1 : 0)
        + (showArchived ? 1 : 0)
    const filtering = active.query.trim() !== "" || !!(active.stage || active.process || active.subsystem)
    const clearAll = () => { setFilters(NO_FILTERS); setWantArchived(false) }

    const listLoading = showArchived ? board.archivedParts === null && !board.archivedError : loading
    const listError = showArchived ? board.archivedError : loadError
    const retry = showArchived ? board.loadArchived : board.retryLoad
    const panel = wide && openPart
    const panelRef = useSidePanelKeys(panel ? panel.id : null,
        id => list.current?.querySelector<HTMLElement>(`[data-part-id="${CSS.escape(id)}"] button`), () => open(null))

    const stageFilter = (
        <Dropdown value={active.stage} onChange={v => set({ stage: v as PartFilters["stage"] })} label="Stage" triggerClassName={`${CONTROL} w-full`} options={STAGE_OPTIONS} />
    )
    const pageError = linkError ?? (!openPart ? actionError : null)

    return (
        <div className="max-w-6xl mx-auto px-4 md:px-6 py-4 md:py-6 pb-28 flex flex-col gap-4">
            <PartsViewSwitch parts={all} live={board.parts} />
            <div className="flex flex-wrap items-center gap-2 md:gap-3">
                <label className={`${CONTROL} flex-1 min-w-40 md:max-w-xs flex items-center gap-2 focus-within:ring-2 focus-within:ring-[var(--theme-text-contrast)]`}>
                    <Search size={16} className="shrink-0 theme-subtext-color" aria-hidden="true" />
                    <input type="search" value={filters.query} onChange={e => set({ query: e.target.value })} placeholder="Search parts" aria-label="Search parts"
                        className="flex-1 min-w-0 bg-transparent outline-none text-base md:text-sm placeholder:text-[var(--theme-subtext-color)]" />
                </label>

                {!isMobile && !queue && <div className="w-44">{stageFilter}</div>}
                {!isMobile && !queue && (
                    <div className="w-52">
                        {/* Tall enough for every sort: a cut-off menu here gives no sign there's more. */}
                        <Dropdown value={sort} onChange={pickSort} label="Sort" initialMaxHeight={348} triggerClassName={`${CONTROL} w-full`}
                            options={PART_SORTS.map(s => ({ value: s.value, label: `Sort: ${s.label}` }))} />
                    </div>
                )}

                <button ref={filterButton} type="button" onClick={() => setFiltersOpen(v => !v)} aria-expanded={filtersOpen} aria-label={activeFilters > 0 ? `Filter, ${activeFilters} active` : "Filter"}
                    className={`${CONTROL} min-w-11 flex items-center justify-center gap-2 shrink-0 cursor-pointer ${focusRing}`}
                    style={activeFilters > 0 ? { borderColor: "var(--theme-text-contrast)", color: "var(--theme-text-contrast)" } : undefined}>
                    <SlidersHorizontal size={16} aria-hidden="true" />
                    <span className="hidden sm:inline">Filter</span>
                    {activeFilters > 0 && <span className="text-xs font-bold">{activeFilters}</span>}
                </button>

                {/* On a phone this row is full, so it's in the New part sheet. */}
                {!isMobile && upload && <UploadDrawingsButton onFiles={upload} className="ml-auto" />}
                {isMobile && !queue && (
                    <Dropdown value={sort} onChange={pickSort} label="Sort" className="shrink-0" options={PART_SORTS}
                        triggerClassName={`${CONTROL} min-w-11 cursor-pointer`} triggerContent={<ArrowUpDown size={16} aria-hidden="true" />} />
                )}
            </div>

            {filtersOpen && (
                <div className="flex flex-wrap items-center gap-3 p-3 rounded-xl border theme-border theme-bg">
                    {isMobile && !queue && <div className="w-full">{stageFilter}</div>}
                    <div className="w-full sm:w-44">
                        <Dropdown value={active.process} onChange={v => set({ process: v as PartFilters["process"] })} label="Process" triggerClassName={`${CONTROL} w-full`} options={PROCESS_OPTIONS} />
                    </div>
                    <div className="w-full sm:w-48">
                        <Dropdown value={active.subsystem} onChange={v => set({ subsystem: v })} label="Subsystem" triggerClassName={`${CONTROL} w-full`}
                            options={[{ value: "", label: "All subsystems" }, ...subsystems.map(s => ({ value: s, label: s }))]} />
                    </div>
                    {board.canEdit && !queue && (
                        <label className="flex items-center gap-2 text-sm theme-text cursor-pointer min-h-11">
                            <Checkbox checked={showArchived} onChange={() => setWantArchived(v => !v)} />
                            Show archived
                        </label>
                    )}
                    {activeFilters > 0 && (
                        <Button variant="text" className="ml-auto" onClick={() => { setFilters(f => ({ ...NO_FILTERS, query: f.query, stage: isMobile ? "" : f.stage })); setWantArchived(false) }}>Clear</Button>
                    )}
                </div>
            )}

            {listError && <Notice>{listError} <Button variant="text" onClick={() => void retry()}>Try again</Button></Notice>}
            {pageError && (
                <div className="sticky top-2 z-10">
                    <Notice onDismiss={() => { setLinkError(null); setActionError(null) }}>
                        {pageError}
                        {pageError === LOAD_FAILED && openId && <> <Button variant="text" onClick={() => setLinkAttempt(n => n + 1)}>Try again</Button></>}
                    </Notice>
                </div>
            )}

            <PartBatch board={board} upload={upload} openId={openPart?.id ?? null} />

            <div className="flex items-start gap-5">
                <div ref={list} {...keepFocus} className="flex-1 min-w-0">
                    {listLoading ? (
                        <div role="status" aria-label="Loading parts" className="flex flex-col gap-2">
                            {[0, 1, 2, 3].map(i => <Skeleton key={i} className="h-16 w-full rounded-xl" />)}
                        </div>
                    ) : listError && all.length === 0 ? null : visible.length > 0 ? (
                        <ul className="rounded-xl border theme-border theme-bg overflow-hidden divide-y divide-[var(--theme-border)]">
                            {/* One flat list, headings among the rows: a row that changes group is moved, not remade. */}
                            {groups.flatMap(g => [
                                g.heading !== null && (
                                    <li key={`group ${g.key}`}>
                                        <h2 className="flex items-baseline justify-between gap-2 px-4 pt-4 pb-2 text-xs font-semibold uppercase tracking-widest theme-subtext-color">
                                            <span className="min-w-0 break-words">{g.heading}</span>
                                            <span className="tracking-normal">{g.parts.length}</span>
                                        </h2>
                                    </li>
                                ),
                                ...g.parts.map(placed => {
                                    const p = byId.get(placed.id)!
                                    return (
                                        <PartCard key={p.id} part={p} selected={openId === p.id} onOpen={() => open(openId === p.id ? null : p)}
                                            steps={steps.any && !p.archived_at} step={<StepButton part={p} steps={steps} />}
                                            // By where it sits, so a row doesn't change height under its Undo.
                                            dated={dated && !isPartDone(placed)} />
                                    )
                                }),
                            ])}
                        </ul>
                    ) : (
                        <div className="rounded-xl border theme-border theme-bg">
                            {filtering ? (
                                <EmptyState variant="screen" title="No parts match" action={<Button variant="outlined" onClick={clearAll}>Clear filters</Button>} />
                            ) : queue ? (
                                <EmptyState variant="screen" title="Nothing to make right now" action={<Button variant="outlined" onClick={showAll}>Show all parts</Button>} />
                            ) : view === "mine" && all.length > 0 ? (
                                <EmptyState variant="screen" title="None of these are yours" action={<Button variant="outlined" onClick={showAll}>Show all parts</Button>} />
                            ) : showArchived ? (
                                <EmptyState variant="screen" title="No archived parts" action={<Button variant="outlined" onClick={() => { clearAll(); showAll() }}>Show all parts</Button>} />
                            ) : (
                                <EmptyState variant="screen" title="No parts yet" action={board.canEdit && <Button variant="outlined" onClick={() => setCreating(true)}>New part</Button>} />
                            )}
                        </div>
                    )}
                </div>

                {panel && (
                    <aside ref={panelRef} tabIndex={-1} aria-label="Part details"
                        className={`w-[400px] shrink-0 sticky top-4 self-start rounded-xl border theme-border theme-bg flex flex-col ${focusRing}`}
                        style={{ maxHeight: "calc(var(--app-vh, 100dvh) - 7rem)" }}>
                        <div className="flex items-start gap-2 px-5 pt-4 pb-3 border-b theme-border">
                            <h2 className={`flex-1 min-w-0 leading-snug theme-h1-color break-words ${typeTitle}`}>{panel.name}</h2>
                            <Button variant="icon" aria-label="Close part details" onClick={() => open(null)}><X size={18} /></Button>
                        </div>
                        <div data-sheet-scroller className="flex-1 min-h-0 overflow-y-auto theme-scrollbar px-5 py-4">
                            <PartDetail key={panel.id} part={panel} board={board} onEdit={() => setEditingId(panel.id)} />
                        </div>
                        {actionError && (
                            <FormFooter className="rounded-b-xl"><Notice className="flex-1 min-w-0" onDismiss={() => setActionError(null)}>{actionError}</Notice></FormFooter>
                        )}
                    </aside>
                )}
            </div>

            {!wide && openPart && <PartSheet key={openPart.id} part={openPart} board={board} onClose={() => open(null)} />}

            {/* Hidden while the side panel is open, where it would sit over the panel's buttons. */}
            {board.canEdit && !panel && (
                <Button variant="fab" aria-label="New part" onClick={() => setCreating(true)}>
                    <Plus size={21} />
                </Button>
            )}
            {creating && <PartFormSheet mode="create" board={board} onClose={() => setCreating(false)} onUploadDrawings={isMobile && upload ? upload : undefined} />}
            {panel && editingId === panel.id && <PartFormSheet mode="edit" part={panel} board={board} onClose={() => setEditingId(null)} />}
        </div>
    )
}
