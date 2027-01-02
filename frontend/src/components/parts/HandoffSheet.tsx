import { useState } from "react"
import { Check } from "lucide-react"
import Button from "@/components/ui/Button"
import EmptyState from "@/components/ui/EmptyState"
import FormFooter from "@/components/ui/FormFooter"
import Notice from "@/components/ui/Notice"
import Sheet from "@/components/ui/Sheet"
import Skeleton from "@/components/ui/Skeleton"
import type { PartPerson, PartRole } from "@/lib/partsApi"
import { focusRing, inputClass, waitingClass } from "@/lib/uiClasses"

/** Who is likely to be picked, for each role. */
const LIKELY: Record<PartRole, string> = { designer: "cad", maker: "manufacturing" }

/** Tells two people with one name apart, and says why the likely ones come first. */
const subteamName = (subteam: string) => subteam === "cad" ? "CAD" : subteam.charAt(0).toUpperCase() + subteam.slice(1)

/** Pick who gets the making or the design, say something if you like, and hand it over. */
export default function HandoffSheet({ role, first, people, failed, onRetry, exclude, error, saving, onSubmit, onClose }: {
    role: PartRole
    /** Nobody has it yet. */
    first: boolean
    /** Null while loading. */
    people: PartPerson[] | null
    failed: boolean
    onRetry: () => void
    exclude: (string | null)[]
    /** Why the last try didn't go through. */
    error?: string
    saving: boolean
    onSubmit: (userId: string, note: string) => void
    onClose: () => void
}) {
    const [query, setQuery] = useState("")
    const [pickedId, setPickedId] = useState<string | null>(null)
    const [note, setNote] = useState("")
    const rank = (p: PartPerson) => (p.subteam === LIKELY[role] ? 0 : 1)
    const q = query.trim().toLowerCase()
    const offered = (people ?? [])
        .filter(p => !exclude.includes(p.id) && p.display_name.toLowerCase().includes(q))
        .sort((a, b) => rank(a) - rank(b) || a.display_name.localeCompare(b.display_name))
    // Gone once a refusal shows they're the one who has it now.
    const picked = people?.find(p => p.id === pickedId && !exclude.includes(p.id))

    return (
        <Sheet title={first ? (role === "maker" ? "Who's making it?" : "Who designed it?") : role === "maker" ? "Hand off the making" : "Hand off the design"} onClose={onClose} dirty={note.trim() !== ""}
            footer={(picked || error) && (
                <FormFooter safeArea>
                    <div className="flex-1 min-w-0 flex flex-col gap-2">
                        {error && <Notice>{error}</Notice>}
                        {picked && (
                            <>
                                <input value={note} onChange={e => setNote(e.target.value)} maxLength={500}
                                    aria-label="Note (optional)" placeholder="Note (optional)" className={`${inputClass} w-full`} />
                                <Button className={waitingClass} aria-disabled={saving} onClick={() => onSubmit(picked.id, note.trim())}>
                                    {first ? "Assign to" : "Hand off to"} {picked.display_name.split(" ")[0]}
                                </Button>
                            </>
                        )}
                    </div>
                </FormFooter>
            )}>
            <input type="search" value={query} onChange={e => setQuery(e.target.value)} placeholder="Search people" aria-label="Search people"
                className={`${inputClass} w-full mb-2`} />
            {failed && !people ? (
                <div className="flex items-center gap-2 text-sm theme-subtext-color">
                    Couldn't load people.
                    <Button variant="text" onClick={onRetry}>Try again</Button>
                </div>
            ) : people === null ? (
                <div role="status" aria-label="Loading people"><Skeleton className="h-12 w-full" /></div>
            ) : offered.length === 0 ? (
                <EmptyState>No matches</EmptyState>
            ) : (
                <ul className="divide-y divide-[var(--theme-border)]">
                    {offered.map(p => {
                        const on = p.id === pickedId
                        return (
                            <li key={p.id}>
                                <button type="button" aria-pressed={on} onClick={() => setPickedId(p.id)}
                                    className={`w-full min-h-12 md:min-h-11 px-2 flex items-center justify-between gap-3 text-left text-sm cursor-pointer hover:bg-(--ag-grid-hover-bg) focus-visible:ring-inset ${on ? "font-semibold theme-text-contrast" : "theme-text"} ${focusRing}`}>
                                    <span className="flex-1 min-w-0 break-words">{p.display_name}</span>
                                    {p.subteam && <span className="shrink-0 text-xs font-normal theme-subtext-color">{subteamName(p.subteam)}</span>}
                                    {on && <Check size={16} className="shrink-0" aria-hidden="true" />}
                                </button>
                            </li>
                        )
                    })}
                </ul>
            )}
        </Sheet>
    )
}
