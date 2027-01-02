import { describe, expect, it } from "vitest"
import { PART_SORTS, asPartSort, groupParts, sortParts, type PartSort } from "@/lib/partSort"
import type { Part } from "@/lib/partsApi"

const part = (id: string, over: Partial<Part> = {}): Part => ({
    id, part_number: null, name: id, season: 2027, subsystem: "General", material: null, process: null,
    notes: null, qty_needed: 1, qty_made: 0, stage: "design", source: "manual", designer_id: null, designer_name: null, designer_picture: null, maker_id: null, maker_name: null, maker_picture: null, contributors: [], note_count: 0, created_by: "u1",
    created_by_name: null, task_count: 0, drawing: null, archived_at: null,
    created_at: "2027-01-01T00:00:00+00:00", updated_at: "2027-01-01T00:00:00+00:00", ...over,
})
const ids = (parts: Part[], sort: PartSort) => sortParts(parts, sort).map(p => p.id)

describe("sortParts", () => {
    it("puts the newest first, and the most recently changed first", () => {
        const parts = [
            part("old", { created_at: "2027-01-01T00:00:00+00:00", updated_at: "2027-01-09T00:00:00+00:00" }),
            part("new", { created_at: "2027-01-03T00:00:00+00:00", updated_at: "2027-01-04T00:00:00+00:00" }),
        ]
        expect(ids(parts, "newest")).toEqual(["new", "old"])
        expect(ids(parts, "updated")).toEqual(["old", "new"])
    })

    it("reads names and numbers as people do", () => {
        const parts = [
            part("a", { name: "Plate 10", part_number: "3473-27-10" }),
            part("b", { name: "plate 2", part_number: "3473-27-9" }),
            part("c", { name: "Axle", part_number: null }),
        ]
        expect(ids(parts, "name")).toEqual(["c", "b", "a"])
        // No number goes last.
        expect(ids(parts, "number")).toEqual(["b", "a", "c"])
    })

    it("orders stages as the shop does, not by letter", () => {
        const stages = ["installed", "made", "design", "making", "ready"] as const
        expect(ids(stages.map(stage => part(stage, { stage })), "stage")).toEqual(["design", "ready", "making", "made", "installed"])
    })

    it("puts parts with no subsystem or process last", () => {
        const parts = [
            part("none"),
            part("mill", { process: "mill", subsystem: "Intake" }),
            part("cnc", { process: "cnc_router", subsystem: "Drivetrain" }),
        ]
        expect(ids(parts, "process")).toEqual(["cnc", "mill", "none"])
        expect(ids(parts, "subsystem")).toEqual(["cnc", "mill", "none"])
    })

    it("breaks ties by name, then id, whatever order they arrive in", () => {
        const parts = [part("2", { name: "Same" }), part("3", { name: "Earlier" }), part("1", { name: "Same" })]
        for (const { value } of PART_SORTS) {
            expect(ids(parts, value)).toEqual(["3", "1", "2"])
            expect(ids([...parts].reverse(), value)).toEqual(["3", "1", "2"])
        }
    })

    it("leaves the list it was given alone", () => {
        const parts = [part("b"), part("a")]
        sortParts(parts, "name")
        expect(parts.map(p => p.id)).toEqual(["b", "a"])
    })
})

describe("groupParts", () => {
    const parts = [
        part("a", { stage: "made", subsystem: "Intake", process: "lathe" }),
        part("b", { stage: "design" }),
        part("c", { stage: "made", subsystem: "Intake" }),
    ]

    it("groups by stage, subsystem and process, with no empty group and every part once", () => {
        const seen = (sort: PartSort) => groupParts(parts, sort).map(g => [g.heading, g.parts.length])
        expect(seen("stage")).toEqual([["In design", 1], ["Made", 2]])
        expect(seen("subsystem")).toEqual([["Intake", 2], ["General", 1]])
        expect(seen("process")).toEqual([["Lathe", 1], ["No process", 2]])
        for (const { value } of PART_SORTS) {
            expect(groupParts(parts, value).flatMap(g => g.parts).map(p => p.id).sort()).toEqual(["a", "b", "c"])
        }
    })

    it("keeps each spelling under one heading when two read the same", () => {
        const subsystems = ["Arm 1", "Arm 01", "Arm 1", "Arm 01", "Cafe", "Caf\u00e9", "Cafe"]
        const groups = groupParts(subsystems.map((subsystem, i) => part(`p${i}`, { subsystem })), "subsystem")
        expect(groups.map(g => [g.heading, g.parts.length])).toEqual([["Arm 01", 2], ["Arm 1", 2], ["Cafe", 2], ["Caf\u00e9", 1]])
    })

    it("is one plain list for the other sorts, and nothing for no parts", () => {
        expect(groupParts(parts, "name").map(g => g.heading)).toEqual([null])
        expect(groupParts([], "stage")).toEqual([])
    })
})

describe("asPartSort", () => {
    it("takes an unknown stored value as Newest", () => {
        expect(asPartSort("stage")).toBe("stage")
        for (const value of [null, "", "priority"]) expect(asPartSort(value)).toBe("newest")
    })
})
