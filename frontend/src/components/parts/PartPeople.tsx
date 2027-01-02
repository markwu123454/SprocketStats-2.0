import { useCallback, useEffect, useRef, useState, type ReactNode } from "react"
import { ChevronDown } from "lucide-react"
import Button from "@/components/ui/Button"
import Dropdown from "@/components/ui/Dropdown"
import HandoffSheet from "@/components/parts/HandoffSheet"
import PartHistory from "@/components/parts/PartHistory"
import TaskAvatar from "@/components/tasks/TaskAvatar"
import ContributorsSection from "@/components/tasks/TaskContributors"
import { useOnboardedUser } from "@/contexts/authContext"
import {
    addPartHelper, fetchPart, fetchPartPeople, handOffPart, removePartHelper,
    type Part, type PartPerson, type PartRole,
} from "@/lib/partsApi"
import { can } from "@/lib/permissions"
import { failMessage } from "@/lib/taskFormat"
import type { PartBoard } from "@/lib/usePartBoard"
import { compactButtonClass, typeH2, waitingClass } from "@/lib/uiClasses"

const TRIGGER = "rounded-lg border theme-outline theme-bg theme-text px-3 min-h-11 md:min-h-10 text-sm cursor-pointer"

const ROLES: { role: PartRole; label: string; mine: string; noun: string }[] = [
    { role: "designer", label: "Designed by", mine: "I designed this", noun: "design" },
    { role: "maker", label: "Made by", mine: "I'm making this", noun: "making" },
]

/** "Designed by" and "Made by", the helpers, and who had the part before. */
export default function PartPeople({ part, board, onAsk }: {
    part: Part
    board: PartBoard
    /** Put the cursor in the question field. */
    onAsk: () => void
}) {
    const user = useOnboardedUser()
    const archived = part.archived_at !== null
    const canWrite = !board.offline && !archived && can(user.permissions, "tasks.participate") && can(user.permissions, "parts.view")
    const release = can(user.permissions, "parts.release")
    // Who made an installed part stays, but for the authority set.
    const canChange = canWrite && (part.stage !== "installed" || release)

    // `holder` is who had it when the sheet opened, not who a later refresh says: the
    // server refuses the hand-off if it has moved on, rather than taking it from them unseen.
    const [handing, setHanding] = useState<{ role: PartRole; holder: string | null; error?: string } | null>(null)
    // Counts sheets opened and closed, so a late answer knows whether its own is still there.
    const sheet = useRef(0)
    useEffect(() => () => { sheet.current += 1 }, [])
    // The same for the menus: who each showed when it was opened.
    const seen = useRef<Partial<Record<PartRole, string | null>>>({})
    const [people, setPeople] = useState<PartPerson[] | null>(null)
    const [peopleFailed, setPeopleFailed] = useState(false)
    const [busy, setBusy] = useState(false)
    const running = useRef(false)
    const rows = useRef<HTMLDivElement>(null)
    // The role just changed: the button pressed may be gone with it.
    const land = useRef<PartRole | null>(null)
    useEffect(() => {
        if (busy || !land.current) return
        const button = rows.current?.querySelector<HTMLButtonElement>(`[data-role="${land.current}"] button`)
        land.current = null
        if (!document.activeElement?.closest("a, button, input, textarea")) button?.focus()
    })

    const loadPeople = useCallback(() => {
        setPeopleFailed(false)
        fetchPartPeople().then(setPeople, () => setPeopleFailed(true))
    }, [])
    // For handing over, and for the authority set's "Add" under the helpers.
    const needPeople = handing !== null || (canWrite && release && !!part.maker_id)
    useEffect(() => { if (needPeople) loadPeople() }, [needPeople, loadPeople])

    async function run(action: () => Promise<void>) {
        if (running.current) return
        running.current = true
        setBusy(true)
        board.setActionError(null)
        await action()
        running.current = false
        setBusy(false)
    }

    function openSheet(role: PartRole, holder: string | null) {
        sheet.current += 1
        setHanding({ role, holder })
    }

    function closeSheet() {
        sheet.current += 1
        setHanding(null)
    }

    function hand(role: PartRole, to: string | null, holder: string | null, note?: string, fromSheet = false) {
        const mine = fromSheet ? sheet.current : null
        if (fromSheet) setHanding(h => h && { ...h, error: undefined })
        const noun = role === "maker" ? "making" : "design"
        return run(async () => {
            try {
                board.applyPart(await handOffPart(part.id, role, to, holder, note))
                // Before the triggers wake, so focus isn't looked for inside the sheet.
                if (mine === sheet.current) closeSheet()
                land.current = role
            } catch (err) {
                let holderNow = holder
                let archivedNow = false
                let message = failMessage(err, `Couldn't change the ${noun}.`)
                if ((err as { status?: number }).status === 409) {
                    // Someone else got there first: show who has it now.
                    const fresh = await fetchPart(part.id).catch(() => null)
                    if (fresh) {
                        board.applyPart(fresh)
                        holderNow = fresh[`${role}_id`]
                        archivedNow = !!fresh.archived_at
                        const name = fresh[`${role}_name`]
                        if (!fresh.archived_at) message = name ? `${name} has the ${noun} now.` : `Nobody has the ${noun} now.`
                    } else void board.refreshSilently()
                }
                // The sheet stays, with who was picked and what was written.
                if (mine === sheet.current && !archivedNow) setHanding({ role, holder: holderNow, error: message })
                else {
                    board.setActionError(message)
                    land.current = role
                }
            }
        })
    }

    function helpers(action: () => Promise<Part>) {
        void run(async () => { await board.runAction(action) })
    }

    function person(role: PartRole, label: string, mine: string): ReactNode {
        const id = part[`${role}_id`]
        if (!id) {
            return canChange && (
                <>
                    <Button variant="outlined" className={waitingClass} aria-disabled={busy} onClick={() => void hand(role, user.id, null)}>{mine}</Button>
                    {role === "maker" && (
                        <button type="button" onClick={() => openSheet(role, null)}
                            className={`${compactButtonClass} border theme-outline theme-text-contrast hover:bg-(--ag-grid-selected-bg)`}>
                            Assign
                        </button>
                    )}
                </>
            )
        }
        const name = part[`${role}_name`] ?? "Someone"
        const face = (
            <>
                <TaskAvatar name={name} picture={part[`${role}_picture`]} />
                <span className="min-w-0 text-sm theme-text break-words">{name}</span>
            </>
        )
        if (!canChange) return <span className="flex items-center gap-2 min-w-0 min-h-8">{face}</span>
        return (
            <Dropdown value="" placeholder={name} label={label} disabled={busy} className="min-w-0 max-w-full" triggerClassName={`${TRIGGER} py-2`}
                onOpenChange={open => { if (open) seen.current[role] = id }}
                triggerContent={<span className="flex items-center gap-2 min-w-0">{face}<ChevronDown size={16} className="shrink-0 theme-subtext-color" aria-hidden="true" /></span>}
                options={[
                    { value: "hand", label: "Hand off" },
                    ...(id === user.id ? [] : [{ value: "take", label: "Take over" }]),
                    { value: "free", label: "Set free" },
                ]}
                onChange={v => {
                    const holder = seen.current[role] ?? id
                    if (v === "hand") openSheet(role, holder)
                    else void hand(role, v === "take" ? user.id : null, holder)
                }} />
        )
    }

    const shown = ROLES.map(r => ({ ...r, content: person(r.role, r.label, r.mine) })).filter(r => r.content)
    const designer = part.designer_id && part.designer_id !== user.id ? part.designer_name : null
    // The authority set add other people, so theirs depends on there being someone to add.
    const taken = new Set([part.maker_id, ...part.contributors.map(c => c.id)])
    const canJoin = canWrite && part.stage !== "installed"
        && (release ? peopleFailed || !!people?.some(p => !taken.has(p.id)) : !taken.has(user.id))
    const helping = !!part.maker_id && (part.contributors.length > 0 || canJoin)

    return (
        <>
            {(shown.length > 0 || helping) && (
                <div ref={rows} className="border-t theme-border pt-4 flex flex-col gap-3">
                    {shown.length > 0 && (
                        <div className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-3 items-start">
                            {shown.map(r => (
                                <div key={r.role} className="contents">
                                    {/* Level with the name, even when Ask wraps under it. */}
                                    <span className={`flex items-center ${canChange ? "min-h-11 md:min-h-10" : "min-h-8"} ${typeH2} theme-subtext-color`}>{r.label}</span>
                                    <div data-role={r.role} className="min-w-0 flex flex-wrap items-center gap-x-2 gap-y-3">
                                        {r.content}
                                        {r.role === "designer" && canWrite && (
                                            <button type="button" onClick={onAsk}
                                                className={`${compactButtonClass} border theme-outline theme-text-contrast hover:bg-(--ag-grid-selected-bg)`}>
                                                {designer ? `Ask ${designer.split(" ")[0]}` : "Ask"}
                                            </button>
                                        )}
                                    </div>
                                </div>
                            ))}
                        </div>
                    )}
                    {helping && (
                        <ContributorsSection
                            task={{ assignee_id: part.maker_id, contributors: part.contributors, status: part.stage === "installed" ? "done" : "todo" }}
                            canAssign={release}
                            readOnly={!canWrite}
                            currentUserId={user.id}
                            people={people ?? []}
                            dropdownTriggerClassName={`${TRIGGER} w-full`}
                            onAddSelf={() => helpers(() => addPartHelper(part.id))}
                            onAddOther={id => helpers(() => addPartHelper(part.id, id))}
                            onRemoveContributor={id => helpers(() => removePartHelper(part.id, id))}
                            onLeave={() => helpers(() => removePartHelper(part.id, "me"))}
                        />
                    )}
                    {helping && release && canWrite && peopleFailed && !people && (
                        <div className="flex items-center gap-2 text-sm theme-subtext-color">
                            Couldn't load people.
                            <Button variant="text" onClick={loadPeople}>Try again</Button>
                        </div>
                    )}
                </div>
            )}
            <PartHistory part={part} offline={board.offline} />
            {handing && canChange && (
                <HandoffSheet role={handing.role} first={handing.holder === null} people={people} failed={peopleFailed} onRetry={loadPeople}
                    exclude={[user.id, handing.holder]}
                    error={handing.error} saving={busy}
                    onClose={closeSheet}
                    onSubmit={(to, note) => void hand(handing.role, to, handing.holder, note, true)} />
            )}
        </>
    )
}
