// What may happen to a part next, for its details and its rows alike.

import { STAGES, type Part, type PartStage, type ProgressChange } from "@/lib/partsApi"

const NEXT: Partial<Record<PartStage, { stage: PartStage; label: string }>> = {
    design: { stage: "ready", label: "Mark ready" },
    ready: { stage: "making", label: "Start making" },
    making: { stage: "made", label: "Mark made" },
    made: { stage: "installed", label: "Mark installed" },
}

/** The stages this person may put the part in, its own included; none when they can't move it. */
export function stageChoices(stage: PartStage, canEdit: boolean, canMake: boolean): PartStage[] {
    // The server's rule: into or out of design needs edit, and any stage past ready needs make.
    const choices = STAGES.filter(s => s === stage || (
        (canEdit || (s !== "design" && stage !== "design")) &&
        (canMake || [s, stage].every(end => end === "design" || end === "ready"))
    ))
    return choices.length > 1 ? choices : []
}

/** The one step forward this person may take, or null. */
export function nextStep(part: Pick<Part, "stage" | "archived_at">, canEdit: boolean, canMake: boolean) {
    const next = NEXT[part.stage]
    return !part.archived_at && next && stageChoices(part.stage, canEdit, canMake).includes(next.stage) ? next : null
}

/**
 * What to send for a new made count: the count, and the stage it implies. Design
 * and installed are never moved to or from by counting.
 */
export function countChange(part: Pick<Part, "stage" | "qty_made" | "qty_needed">, qty: number): ProgressChange {
    const up = qty > part.qty_made
    const enough = qty >= part.qty_needed
    let stage: PartStage | null = null
    if (up && (part.stage === "ready" || part.stage === "making")) stage = enough ? "made" : part.stage === "ready" ? "making" : null
    else if (!up && part.stage === "made" && !enough) stage = "making"
    return stage ? { stage, qty_made: qty } : { qty_made: qty }
}
