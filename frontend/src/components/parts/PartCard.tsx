import type { ReactNode } from "react"
import OpenDrawing from "@/components/parts/OpenDrawing"
import { STAGE_LABEL, madeCount, partLine, type Part, type PartStage } from "@/lib/partsApi"
import { focusRing, typeBadge } from "@/lib/uiClasses"

export function StageBadge({ stage }: { stage: PartStage }) {
    return <span className={`rounded-full border theme-border theme-bg px-2 py-0.5 whitespace-nowrap theme-text ${typeBadge}`}>{STAGE_LABEL[stage]}</span>
}

/** One part as a row of the list; the whole row opens its details. */
export default function PartCard({ part, selected, onOpen, step, steps = false }: {
    part: Part
    /** Its details are open. */
    selected: boolean
    onOpen: () => void
    /** The next step's button. */
    step?: ReactNode
    /** This person may take steps, so every row keeps room for one and none changes height. */
    steps?: boolean
}) {
    const line = partLine(part)
    const count = madeCount(part)
    return (
        <li data-part-id={part.id} className="flex items-center" style={{ background: selected ? "var(--ag-grid-selected-bg)" : undefined, opacity: part.archived_at ? 0.7 : 1 }}>
            {/* The step lies over the row's button, not inside it. */}
            <div className="relative flex-1 min-w-0 sm:flex sm:items-center">
                {/* Phones: stage and count go under the name rather than squeezing it. */}
                <button type="button" onClick={onOpen} aria-expanded={selected}
                    className={`w-full sm:flex-1 min-w-0 min-h-14 px-4 py-3 flex flex-col sm:flex-row sm:items-center gap-x-4 gap-y-2 text-left cursor-pointer hover:bg-(--ag-grid-hover-bg) focus-visible:ring-inset ${focusRing}`}>
                    <span className="flex-1 min-w-0 flex flex-col gap-0.5">
                        <span className="text-sm font-semibold leading-snug line-clamp-2 break-words theme-h1-color">{part.name}</span>
                        {line && <span className="text-xs theme-subtext-color break-words">{line}</span>}
                    </span>
                    <span className={`flex shrink-0 sm:flex-col sm:items-end sm:justify-center gap-x-3 ${steps ? "flex-col items-start justify-center gap-y-0.5 min-h-11" : "flex-wrap items-center gap-y-1"}`}>
                        <StageBadge stage={part.stage} />
                        {count && <span className="text-xs theme-subtext-color whitespace-nowrap">{count}</span>}
                    </span>
                </button>
                {steps && <div className="absolute right-3 bottom-3 h-11 flex items-center sm:static sm:w-32 sm:justify-end sm:mr-3 sm:shrink-0">{step}</div>}
            </div>
            {/* Left of the row on phones, clear of the floating button. */}
            <OpenDrawing part={part} className="order-first ml-3 sm:order-none sm:ml-0 sm:mr-3" />
            {/* Holds the place when other rows have a drawing, so names and stages line up. */}
            <span aria-hidden="true"
                className="hidden [ul:has([data-drawing])_li:not(:has([data-drawing]))_&]:block w-16 shrink-0 order-first ml-3 sm:order-none sm:ml-0 sm:mr-3" />
        </li>
    )
}
