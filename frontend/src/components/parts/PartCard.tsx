import type { ReactNode } from "react"
import OpenDrawing from "@/components/parts/OpenDrawing"
import TaskAvatar from "@/components/tasks/TaskAvatar"
import { STAGE_LABEL, isPartDone, madeCount, partLine, type Part, type PartStage } from "@/lib/partsApi"
import { DANGER_RED, formatDue, startOfTodayMs } from "@/lib/taskFormat"
import { focusRing, typeBadge } from "@/lib/uiClasses"

export function StageBadge({ stage }: { stage: PartStage }) {
    return <span className={`rounded-full border theme-border theme-bg px-2 py-0.5 whitespace-nowrap theme-text ${typeBadge}`}>{STAGE_LABEL[stage]}</span>
}

/** Said on a row while something reported on the part isn't fixed. */
export function ProblemFlag({ part }: { part: Part }) {
    if (!part.problem_count) return null
    return <span className="text-xs font-semibold whitespace-nowrap" style={{ color: DANGER_RED }}>Problem</span>
}

/** "Due Jan 13", in the danger colour once that day has passed and the part still isn't made. */
function PartDue({ part }: { part: Part }) {
    if (!part.due_date) return null
    const late = !isPartDone(part) && new Date(`${part.due_date}T00:00`).getTime() < startOfTodayMs()
    return <span className="text-xs theme-subtext-color" style={late ? { color: DANGER_RED } : undefined}>{formatDue(part.due_date)}</span>
}

/** Who's making a row's part, once someone is, and how many are made. */
export function MakerAndCount({ part }: { part: Part }) {
    const count = madeCount(part)
    if (!part.maker_id && !count) return null
    return (
        <span className="flex items-center gap-1.5 min-h-5">
            {part.maker_id && (
                <span className="flex" title={`Made by ${part.maker_name}`}>
                    <span aria-hidden="true" className="flex"><TaskAvatar name={part.maker_name} picture={part.maker_picture} /></span>
                    <span className="sr-only">Made by {part.maker_name}</span>
                </span>
            )}
            {count && <span className="text-xs theme-subtext-color whitespace-nowrap">{count}</span>}
        </span>
    )
}

/** One part as a row of the list; the whole row opens its details. */
export default function PartCard({ part, selected, onOpen, step, steps = false, dated = false }: {
    part: Part
    /** Its details are open. */
    selected: boolean
    onOpen: () => void
    /** The next step's button. */
    step?: ReactNode
    /** This person may take steps, so every row keeps room for one and none changes height. */
    steps?: boolean
    /** Say when it's due. */
    dated?: boolean
}) {
    const line = partLine(part)
    return (
        <li data-part-id={part.id} className="relative flex items-center" style={{ background: selected ? "var(--ag-grid-selected-bg)" : undefined, opacity: part.archived_at ? 0.7 : 1 }}>
            {/* The step lies over the row's button, not inside it. */}
            <div className="relative flex-1 min-w-0 sm:flex sm:items-center">
                {/* Phones: stage and count go under the name rather than squeezing it. */}
                <button type="button" onClick={onOpen} aria-expanded={selected}
                    className={`w-full sm:flex-1 min-w-0 min-h-14 px-4 py-3 flex flex-col sm:flex-row sm:items-center gap-x-4 gap-y-2 text-left cursor-pointer hover:bg-(--ag-grid-hover-bg) focus-visible:ring-inset ${steps ? "max-sm:[li:has([data-drawing])_&]:min-h-32" : ""} ${focusRing}`}>
                    <span className="flex-1 min-w-0 flex flex-col gap-0.5 max-sm:[li:has([data-drawing])_&]:pr-18">
                        <span className="text-sm font-semibold leading-snug line-clamp-2 break-words theme-h1-color">{part.name}</span>
                        {line && <span className="text-xs theme-subtext-color break-words">{line}</span>}
                        {/* Here, not beside the stage: on a phone the next step's button needs that room. */}
                        {(!!part.problem_count || (dated && part.due_date)) && (
                            <span className="flex flex-wrap items-center gap-x-2">
                                <ProblemFlag part={part} />
                                {dated && <PartDue part={part} />}
                            </span>
                        )}
                    </span>
                    <span className={`flex shrink-0 sm:flex-col sm:items-end sm:justify-center gap-x-3 ${steps ? "flex-col items-start justify-center gap-y-1 min-h-[3.125rem]" : "flex-wrap items-center gap-y-1"}`}>
                        <StageBadge stage={part.stage} />
                        <MakerAndCount part={part} />
                    </span>
                </button>
                {steps && <div className="absolute right-3 bottom-3 h-11 flex items-center sm:static sm:w-32 sm:justify-end sm:mr-3 sm:shrink-0">{step}</div>}
            </div>
            {/* Beside the name on phones, over the step, as in a task. */}
            <OpenDrawing part={part} className="absolute top-3 right-3 sm:static sm:mr-3" />
            {/* Holds the place beside the row when others have a drawing, so stages line up. */}
            <span aria-hidden="true"
                className="hidden sm:[ul:has([data-drawing])_li:not(:has([data-drawing]))_&]:block w-16 shrink-0 mr-3" />
        </li>
    )
}
