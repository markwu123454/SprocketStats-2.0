// @vitest-environment jsdom
import { act, createElement } from "react"
import { createRoot, type Root } from "react-dom/client"
import { MemoryRouter, useLocation } from "react-router-dom"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
    perms: {} as Record<string, Record<string, boolean>>, offline: false,
    lookUp: vi.fn(), approve: vi.fn(), devices: vi.fn(), disconnect: vi.fn(), confirm: vi.fn(),
}))
vi.mock("@/contexts/authContext", () => ({
    useAuth: () => ({ offline: mocks.offline }),
    useOnboardedUser: () => ({ permissions: mocks.perms }),
}))
vi.mock("@/lib/confirmDialog", () => ({ confirmDialog: mocks.confirm }))
vi.mock("@/lib/cadApi", () => ({
    lookUpPairing: mocks.lookUp, approvePairing: mocks.approve,
    fetchCadDevices: mocks.devices, disconnectCadDevice: mocks.disconnect,
}))

import { ConnectPrompt, DeviceList } from "@/components/settings/SolidWorks"
import { useCadLink } from "@/lib/useCadLink"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let address = ""
function Page() {
    const { code, connections, dismiss, connected } = useCadLink()
    address = useLocation().search
    return createElement("div", null,
        code && createElement(ConnectPrompt, { key: code, code, onDone: dismiss, onConnected: connected }),
        createElement(DeviceList, { connections }))
}

let root: Root
let box: HTMLDivElement
const open = (url: string) => act(async () => {
    root.render(createElement(MemoryRouter, { initialEntries: [url] }, createElement(Page)))
})
const button = (label: string) => [...box.querySelectorAll("button")].find(b => b.textContent === label)
const press = (label: string) => act(async () => { button(label)!.click() })
const refusal = (status: number, detail: string) => Object.assign(new Error(detail), { status })

beforeEach(() => {
    vi.resetAllMocks()
    mocks.perms = { parts: { edit: true } }
    mocks.offline = false
    mocks.lookUp.mockResolvedValue({ device_name: "SHOP-PC" })
    mocks.approve.mockResolvedValue({ device_name: "SHOP-PC" })
    mocks.devices.mockResolvedValue([])
    mocks.confirm.mockResolvedValue(true)
    box = document.createElement("div")
    document.body.append(box)
    root = createRoot(box)
})
afterEach(() => {
    act(() => root.unmount())
    box.remove()
})

describe("SolidWorks in Settings", () => {
    it("shows nothing to someone with no computers and no link", async () => {
        await open("/settings")
        expect(box.textContent).toBe("")
        expect(mocks.lookUp).not.toHaveBeenCalled()
    })

    it("names the computer and connects it in one tap", async () => {
        await open("/settings?cad=ABCD-2345")
        expect(box.textContent).toContain("Connect SolidWorks on SHOP-PC?")
        expect(mocks.approve).not.toHaveBeenCalled()
        await press("Connect")
        expect(mocks.approve).toHaveBeenCalledWith("ABCD-2345")
        expect(box.textContent).toContain("Connected.")
        expect(address).toBe("")
        expect(document.activeElement).toBe(button("Done"))
        await press("Done")
        expect(box.textContent).toBe("")
    })

    it("keeps the button when the request is dropped, and says so plainly", async () => {
        mocks.approve.mockRejectedValueOnce(new TypeError("Failed to fetch"))
        await open("/settings?cad=ABCD-2345")
        await press("Connect")
        expect(box.textContent).toContain("Couldn't connect. Try again.")
        expect(box.textContent).not.toContain("Failed to fetch")
        await press("Connect")
        expect(box.textContent).toContain("Connected.")
    })

    it("takes the button away once the code is dead", async () => {
        mocks.approve.mockRejectedValue(refusal(409, "That code has already been used."))
        await open("/settings?cad=ABCD-2345")
        await press("Connect")
        expect(box.textContent).toContain("That code has already been used.")
        expect(button("Connect")).toBeUndefined()
    })

    it("words a dropped lookup itself", async () => {
        mocks.lookUp.mockRejectedValue(new TypeError("Failed to fetch"))
        await open("/settings?cad=ABCD-2345")
        expect(box.textContent).toContain("Couldn't check that code.")
    })

    it("drops the code on Not now without approving", async () => {
        await open("/settings?cad=ABCD-2345")
        await press("Not now")
        expect(mocks.approve).not.toHaveBeenCalled()
        expect(address).toBe("")
        expect(box.textContent).toBe("")
    })

    it("says what the server said about a bad code, with nothing to press", async () => {
        mocks.lookUp.mockRejectedValue(refusal(410, "That code has expired. Start again in SolidWorks."))
        await open("/settings?cad=ABCD-2345")
        expect(box.textContent).toContain("That code has expired.")
        expect(button("Connect")).toBeUndefined()
    })

    it("tells a role without part editing, and tries no code", async () => {
        mocks.perms = { parts: { edit: false } }
        await open("/settings?cad=ABCD-2345")
        expect(box.textContent).toContain("Your role can't connect SolidWorks.")
        expect(mocks.lookUp).not.toHaveBeenCalled()
    })

    it("disconnects only after asking", async () => {
        mocks.devices.mockResolvedValue([{ id: "d1", name: "SHOP-PC", created_at: "2027-01-01T00:00:00Z", last_used_at: null }])
        mocks.confirm.mockResolvedValueOnce(false)
        await open("/settings")
        expect(box.textContent).toContain("Not used yet")
        await press("Disconnect")
        expect(mocks.disconnect).not.toHaveBeenCalled()
        await press("Disconnect")
        expect(mocks.disconnect).toHaveBeenCalledWith("d1")
        expect(box.textContent).toBe("")
        expect(document.activeElement?.getAttribute("aria-label")).toBe("Computer disconnected")
    })
})
