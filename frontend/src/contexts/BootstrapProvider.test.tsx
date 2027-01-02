// @vitest-environment jsdom
import { act, createElement, useContext } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, describe, expect, it, vi } from "vitest"

import { BootstrapProvider } from "./BootstrapProvider"
import { BootstrapContext } from "./bootstrapContext"

const auth = vi.hoisted(() => ({ value: { user: null as object | null, offline: false } }))
vi.mock("./authContext", () => ({ useAuth: () => auth.value }))

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const member = (id: string, role = "cad_member", onboarding_complete = true) => ({ id, role, onboarding_complete })

let root: Root

afterEach(() => {
    act(() => root.unmount())
    vi.unstubAllGlobals()
    localStorage.clear()
})

/** Mounts the provider signed in as `user`; `signIn` changes who that is. */
async function mount(user: object | null) {
    const fetchMock = vi.fn(async () => Response.json({ roles: [] }))
    vi.stubGlobal("fetch", fetchMock)
    const seen: { cache: object } = { cache: {} }
    function Page() {
        seen.cache = useContext(BootstrapContext)
        return null
    }
    root = createRoot(document.createElement("div"))
    const signIn = async (next: object | null) => {
        auth.value = { user: next, offline: false }
        await act(async () => root.render(createElement(BootstrapProvider, null, createElement(Page))))
    }
    await signIn(user)
    return { fetchMock, seen, signIn }
}

describe("BootstrapProvider", () => {
    it("loads again for a sign-in after a sign-out in the same window", async () => {
        const app = await mount(member("a"))
        await app.signIn(null)
        expect(app.seen.cache).toEqual({})

        await app.signIn(member("b"))

        expect(app.fetchMock).toHaveBeenCalledTimes(2)
        expect(app.seen.cache).toEqual({ roles: [] })
    })

    it("loads again when sign-up finishes or the role changes", async () => {
        const app = await mount(member("a", "visitor", false))
        await app.signIn(member("a", "cad_member"))
        expect(app.fetchMock).toHaveBeenCalledTimes(2)
        await app.signIn(member("a", "cad_lead"))
        expect(app.fetchMock).toHaveBeenCalledTimes(3)
        await app.signIn(member("a", "cad_lead"))
        expect(app.fetchMock).toHaveBeenCalledTimes(3)
    })
})
