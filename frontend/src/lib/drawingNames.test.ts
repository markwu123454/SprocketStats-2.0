import { describe, expect, it } from "vitest"
import { matchDrawing } from "@/lib/drawingNames"
import type { Part } from "@/lib/partsApi"

const part = (id: string, part_number: string | null, name: string, season = 2027) => ({ id, part_number, name, season }) as Part
const plate = part("plate", "3473-27-101", "Gearbox plate")
const spacer = part("spacer", null, "Spacer")
const parts = [plate, spacer]
const found = (file: string, among = parts) => matchDrawing(file, among).part?.id ?? null

describe("matching a drawing to a part by its file name", () => {
    it.each([
        "3473-27-101.pdf", "3473-27-101_B.pdf", "3473-27-101-b.step", "3473-27-101 C.dxf", "3473-27-101 rev 2.pdf",
        "3473-27-101_RevA.PDF", "3473-27-101-rev-b.stp", " 3473-27-101 .pdf",
    ])("takes %s by its number", file => expect(found(file)).toBe("plate"))

    it.each(["gearbox PLATE.pdf", "Gearbox plate_B.pdf", "gearbox plate rev C.pdf"])("takes %s by its name", file => expect(found(file)).toBe("plate"))

    it("reads the whole name before dropping an ending", () => {
        const both = [part("a", null, "Arm"), part("b", null, "Arm B")]
        expect(found("Arm B.pdf", both)).toBe("b")
        expect(found("Arm C.pdf", both)).toBe("a")
    })

    it("takes a left and a right as two parts, not revisions of one", () => {
        expect(found("Arm_L.pdf", [part("a", null, "Arm")])).toBeNull()
        expect(matchDrawing("Arm-R.pdf", []).name).toBe("Arm-R")
    })

    it("puts a number ahead of a name", () => {
        expect(found("Spacer.pdf", [part("named", null, "Spacer"), part("numbered", "spacer", "Other")])).toBe("numbered")
    })

    it.each(["3473-27-102.pdf", "3473-27-101-1.pdf", "3473-27-101_2.pdf", "Gearbox.pdf", "Spacer revamp.pdf"])("leaves %s unmatched", file => {
        expect(found(file)).toBeNull()
    })

    it("uses the newest season with the number, and asks when that one has two", () => {
        const old = part("old", "101", "Plate", 2026)
        expect(found("101.pdf", [old, part("new", "101", "Plate", 2027)])).toBe("new")
        expect(found("101.pdf", [old, part("x", "101", "A", 2027), part("y", "101", "B", 2027)])).toBeNull()
    })

    it("offers the name without the ending for a new part", () => {
        expect(matchDrawing("3473-27-140_A.pdf", parts).name).toBe("3473-27-140")
        expect(matchDrawing("Intake roller rev 3.step", parts).name).toBe("Intake roller")
        expect(matchDrawing("_A.pdf", parts).name).toBe("_A")
    })
})
