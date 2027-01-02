import { describe, expect, it } from "vitest"
import type { Part } from "@/lib/partsApi"
import { groupDrawings } from "@/lib/useTaskDrawings"

const part = (id: string, name: string, part_number: string | null = null) => ({ id, part_number, name, season: 2027 }) as Part
const file = (name: string) => new File(["x"], name)
const grouped = (names: string[], onTask: Part[] = [], all: Part[] = onTask) => {
    const { groups, unclear } = groupDrawings(names.map(file), onTask, all)
    return { groups: groups.map(g => [g.part?.id ?? null, g.name, g.files.map(f => f.name)]), unclear }
}

describe("sorting a task's drawings into parts", () => {
    it("sends a file to the part it names, and one nobody has to a new part", () => {
        expect(grouped(["Plate.pdf", "Spacer.pdf"], [part("p1", "Plate")]).groups).toEqual([
            ["p1", "Plate", ["Plate.pdf"]], [null, "Spacer", ["Spacer.pdf"]],
        ])
    })

    it("makes one part for files that differ only in type or revision", () => {
        expect(grouped(["Arm.pdf", "arm.step"]).groups).toEqual([[null, "Arm", ["Arm.pdf", "arm.step"]]])
        expect(grouped(["Arm.pdf", "Arm rev 2.pdf", "Arm_B.pdf"]).groups).toEqual([[null, "Arm", ["Arm.pdf", "Arm rev 2.pdf", "Arm_B.pdf"]]])
    })

    it("keeps a left and a right apart", () => {
        expect(grouped(["Bracket_L.pdf", "Bracket_R.pdf", "Bracket_R.step"]).groups).toEqual([
            [null, "Bracket_L", ["Bracket_L.pdf"]], [null, "Bracket_R", ["Bracket_R.pdf", "Bracket_R.step"]],
        ])
        expect(grouped(["Bracket_L.pdf", "Bracket_R.pdf"], [part("left", "Bracket_L")]).groups).toEqual([
            ["left", "Bracket_L", ["Bracket_L.pdf"]], [null, "Bracket_R", ["Bracket_R.pdf"]],
        ])
    })

    it("prefers this task's part over another of the same name", () => {
        const mine = part("mine", "Plate"), other = part("other", "Plate")
        expect(grouped(["Plate.pdf"], [mine], [mine, other]).groups).toEqual([["mine", "Plate", ["Plate.pdf"]]])
    })

    it("takes a whole name elsewhere over a shortened one here", () => {
        const arm = part("arm", "Arm"), armB = part("arm-b", "Arm B")
        expect(grouped(["Arm B.pdf"], [arm], [arm, armB]).groups).toEqual([["arm-b", "Arm B", ["Arm B.pdf"]]])
    })

    it("doesn't guess between two parts, or make a third", () => {
        expect(grouped(["Plate.pdf"], [], [part("a", "Plate"), part("b", "Plate")])).toEqual({ groups: [], unclear: ["Plate.pdf"] })
    })
})
