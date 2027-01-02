import type { Part } from "@/lib/partsApi"
import { useSettled } from "@/lib/useSettled"
import type { StepUndo } from "@/lib/useStepUndo"
import { compactButtonClass, waitingClass } from "@/lib/uiClasses"

/** A row's one next step, or Undo just after taking it. Beside the row's button, never in it. */
export default function StepButton({ part, steps }: { part: Part; steps: StepUndo }) {
    const spot = steps.spot(part)
    const settled = useSettled(`${spot?.label}|${spot?.waiting}`)
    if (!spot) return null
    return (
        <button type="button" onClick={() => { if (settled()) spot.onPress() }} aria-disabled={spot.waiting} aria-label={`${spot.label}, ${part.name}`}
            className={`${compactButtonClass} ${waitingClass} shrink-0 whitespace-nowrap border theme-outline theme-bg theme-text-contrast hover:bg-(--ag-grid-selected-bg)`}>
            {spot.label}
        </button>
    )
}
