import { describe, expect, it } from "vitest"
import { countChange, nextStep, stageChoices } from "@/lib/partRules"
import type { PartStage } from "@/lib/partsApi"

const part = (stage: PartStage, qty_made = 0, qty_needed = 3, archived_at: string | null = null) => ({ stage, qty_made, qty_needed, archived_at })

describe("the next step", () => {
    const labels = (canEdit: boolean, canMake: boolean) => (["design", "ready", "making", "made", "installed"] as PartStage[])
        .map(s => nextStep(part(s), canEdit, canMake)?.label ?? null)

    it("depends on who is asking", () => {
        expect(labels(true, true)).toEqual(["Mark ready", "Start making", "Mark made", "Mark installed", null])
        expect(labels(true, false)).toEqual(["Mark ready", null, null, null, null])
        expect(labels(false, true)).toEqual([null, "Start making", "Mark made", "Mark installed", null])
        expect(labels(false, false)).toEqual([null, null, null, null, null])
    })

    it("is nothing on an archived part", () => {
        expect(nextStep(part("design", 0, 1, "2026-03-01"), true, true)).toBeNull()
    })

    it("offers no stage menu to someone who can't move the part", () => {
        expect(stageChoices("making", true, false)).toEqual([])
        expect(stageChoices("design", true, false)).toEqual(["design", "ready"])
    })
})

describe("the count moves the stage", () => {
    it("starts making on the first one, and is made once there are enough", () => {
        expect(countChange(part("ready"), 1)).toEqual({ stage: "making", qty_made: 1 })
        expect(countChange(part("ready", 0, 1), 1)).toEqual({ stage: "made", qty_made: 1 })
        expect(countChange(part("making", 1), 2)).toEqual({ qty_made: 2 })
        expect(countChange(part("making", 2), 3)).toEqual({ stage: "made", qty_made: 3 })
    })

    it("goes back to making when a made part drops below what's needed", () => {
        expect(countChange(part("made", 3), 2)).toEqual({ stage: "making", qty_made: 2 })
        expect(countChange(part("made", 5), 4)).toEqual({ qty_made: 4 })
        expect(countChange(part("making", 1), 0)).toEqual({ qty_made: 0 })
        expect(countChange(part("ready", 2), 1)).toEqual({ qty_made: 1 })
    })

    it("never moves to or from design or installed", () => {
        expect(countChange(part("design"), 3)).toEqual({ qty_made: 3 })
        expect(countChange(part("installed", 3), 2)).toEqual({ qty_made: 2 })
        expect(countChange(part("installed", 2), 3)).toEqual({ qty_made: 3 })
    })
})
