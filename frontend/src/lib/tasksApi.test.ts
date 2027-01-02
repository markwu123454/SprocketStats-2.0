import { afterEach, expect, it, vi } from "vitest"
import { failMessage } from "./taskFormat"
import { apiFetch } from "./tasksApi"

afterEach(() => { vi.unstubAllGlobals() })

const answer = (status: number, detail: unknown) =>
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ detail }), { status }))
const shown = () => apiFetch("/parts").then(() => "no error", (err: unknown) => failMessage(err, "Couldn't save the part."))

it("shows the server's sentence, and never a validation list", async () => {
    answer(409, "Another part already has that number")
    expect(await shown()).toBe("Another part already has that number")
    answer(422, [{ loc: ["body", "name"], msg: "Field required" }])
    expect(await shown()).toBe("Couldn't save the part.")
})
