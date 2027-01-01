// @vitest-environment jsdom
import { act, createElement } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

// What the calendar asks of the sheet is the point here; jsdom has no layout to measure.
const sheet = vi.hoisted(() => ({ kind: undefined as string | undefined, opened: 0 }))
vi.mock("./Sheet", () => ({
    default: ({ kind, children }: { kind?: string; children: unknown }) => {
        sheet.kind = kind
        sheet.opened++
        return children
    },
}))
vi.mock("@/lib/useIsMobile", () => ({ useIsMobile: () => true }))

import DatePicker from "./DatePicker"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let root: Root
let host: HTMLElement
beforeEach(() => {
    sheet.kind = undefined
    sheet.opened = 0
    host = document.body.appendChild(document.createElement("div"))
    root = createRoot(host)
})
afterEach(() => { act(() => root.unmount()); host.remove() })

const open = (props: Partial<Parameters<typeof DatePicker>[0]> = {}) => {
    act(() => root.render(createElement(DatePicker, { value: "2027-01-31", onChange: vi.fn(), label: "Repeat until", ...props })))
    act(() => host.querySelector<HTMLButtonElement>("[aria-haspopup=dialog]")!.click())
}
const day = (label: string) => host.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!

describe("DatePicker on a phone", () => {
    it("opens at the sheet's full form height, not the menu height that hid a long month's last week", () => {
        open()
        expect(sheet.opened).toBeGreaterThan(0)
        expect(sheet.kind ?? "form").toBe("form")
    })

    it("can pick the last day of a six-week month when it's the only one allowed", () => {
        const onChange = vi.fn()
        open({ min: "2027-01-31", onChange })
        expect(host.querySelectorAll("[data-day]:not(:disabled)")).toHaveLength(1)
        act(() => day("Sunday, Jan 31, 2027").click())
        expect(onChange).toHaveBeenCalledWith("2027-01-31")
    })

    it("offers Clear date only where a date is optional", () => {
        open()
        expect(host.textContent).not.toContain("Clear date")
        act(() => root.render(createElement(DatePicker, { value: "2027-01-31", onChange: vi.fn(), label: "Due date", clearable: true })))
        expect(host.textContent).toContain("Clear date")
    })
})
