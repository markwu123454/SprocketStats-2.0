import { afterEach, describe, expect, it, vi } from "vitest"
import { editEntry } from "./eventContent"
import { ContentChanged, saveEventList } from "./eventContentSave"
import type { PackingCategory } from "./eventApi"

const theirs = { category: "Theirs", items: ["b"] }
const mine = { category: "Mine", items: ["a"] }

/** A server holding `stored`, which refuses writes made from anything else. */
function server(stored: PackingCategory[]) {
    const state = { stored }
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
        if (!init?.method) return Response.json({ packing_list: state.stored })
        const body = JSON.parse(String(init.body)) as { packing_list: PackingCategory[], base: { packing_list: PackingCategory[] } }
        if (JSON.stringify(body.base.packing_list) !== JSON.stringify(state.stored)) {
            return Response.json({ detail: "changed" }, { status: 409 })
        }
        state.stored = body.packing_list
        return Response.json({ packing_list: state.stored })
    }))
    return state
}

const save = (shown: PackingCategory[], original: PackingCategory | null, next: PackingCategory) =>
    saveEventList("e1", "packing_list", shown, list => editEntry(list, original, next))

afterEach(() => vi.unstubAllGlobals())

describe("saveEventList", () => {
    it("redoes the change on the newer list, so both edits survive", async () => {
        const state = server([theirs])
        await expect(save([], null, mine)).resolves.toEqual([theirs, mine])
        expect(state.stored).toEqual([theirs, mine])
    })

    it("writes nothing when the entry being edited was changed, and hands back the newer list", async () => {
        const state = server([{ ...mine, items: ["z"] }])
        const error = await save([mine], mine, { ...mine, items: ["y"] }).catch((e: unknown) => e)
        expect(error).toBeInstanceOf(ContentChanged)
        expect((error as ContentChanged).latest).toEqual({ packing_list: state.stored })
        expect(state.stored).toEqual([{ ...mine, items: ["z"] }])
    })
})
