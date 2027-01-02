import OpenDrawing from "@/components/parts/OpenDrawing"
import TaskAvatar from "@/components/tasks/TaskAvatar"
import { STAGE_LABEL, madeCount, partLine, type Part, type PartStage } from "@/lib/partsApi"
import { focusRing, typeBadge } from "@/lib/uiClasses"

export function StageBadge({ stage }: { stage: PartStage }) {
    return <span className={`rounded-full border theme-border theme-bg px-2 py-0.5 whitespace-nowrap theme-text ${typeBadge}`}>{STAGE_LABEL[stage]}</span>
}

/** A row's stage, with who's making the part beside it once someone is. */
export function StageAndMaker({ part, className = "" }: { part: Part; className?: string }) {
    return (
        <span className={`flex items-center gap-2 ${className}`}>
            <StageBadge stage={part.stage} />
            {part.maker_id && (
                <span className="flex" title={`Made by ${part.maker_name}`}>
                    <span aria-hidden="true" className="flex"><TaskAvatar name={part.maker_name} picture={part.maker_picture} /></span>
                    <span className="sr-only">Made by {part.maker_name}</span>
                </span>
            )}
        </span>
    )
}

/** One part as a row of the list; the whole row opens its details. */
export default function PartCard({ part, selected, onOpen }: {
    part: Part
    /** Its details are open. */
    selected: boolean
    onOpen: () => void
}) {
    const line = partLine(part)
    const count = madeCount(part)
    return (
        <li data-part-id={part.id} className="flex items-center" style={{ background: selected ? "var(--ag-grid-selected-bg)" : undefined, opacity: part.archived_at ? 0.7 : 1 }}>
            {/* Phones: stage and count go under the name rather than squeezing it. */}
            <button type="button" onClick={onOpen} aria-expanded={selected}
                className={`flex-1 min-w-0 min-h-14 px-4 py-3 flex flex-col sm:flex-row sm:items-center gap-x-4 gap-y-2 text-left cursor-pointer hover:bg-(--ag-grid-hover-bg) focus-visible:ring-inset ${focusRing}`}>
                <span className="flex-1 min-w-0 flex flex-col gap-0.5">
                    <span className="text-sm font-semibold leading-snug line-clamp-2 break-words theme-h1-color">{part.name}</span>
                    {line && <span className="text-xs theme-subtext-color break-words">{line}</span>}
                </span>
                <span className="flex flex-wrap items-center sm:flex-col sm:items-end gap-x-3 gap-y-1 shrink-0">
                    <StageAndMaker part={part} className="sm:flex-row-reverse" />
                    {count && <span className="text-xs theme-subtext-color whitespace-nowrap">{count}</span>}
                </span>
            </button>
            {/* Left of the row on phones, clear of the floating button. */}
            <OpenDrawing part={part} className="order-first ml-3 sm:order-none sm:ml-0 sm:mr-3" />
            {/* Holds the place when other rows have a drawing, so names and stages line up. */}
            <span aria-hidden="true"
                className="hidden [ul:has([data-drawing])_li:not(:has([data-drawing]))_&]:block w-16 shrink-0 order-first ml-3 sm:order-none sm:ml-0 sm:mr-3" />
        </li>
    )
}
