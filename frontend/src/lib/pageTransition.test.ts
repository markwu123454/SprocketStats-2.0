import { describe, expect, it } from "vitest"

import { barSlideDirection } from "./pageTransition"

const BAR = ["/dashboard", "/meetings", "/events", "/tasks", "/leaderboards"]

describe("barSlideDirection", () => {
    it("slides toward the side the tapped tab sits on", () => {
        expect(barSlideDirection(BAR, "/meetings", "/tasks")).toBe("forward")
        expect(barSlideDirection(BAR, "/meetings", "/dashboard")).toBe("back")
        expect(barSlideDirection(BAR, "/leaderboards", "/events")).toBe("back")
    })

    it("counts a page under a tab as that tab", () => {
        expect(barSlideDirection(BAR, "/tasks/42", "/leaderboards")).toBe("forward")
        expect(barSlideDirection(BAR, "/tasks/42", "/tasks")).toBe("back")
    })

    it("counts a page with no tab as under the Dashboard", () => {
        expect(barSlideDirection(BAR, "/control/members", "/meetings")).toBe("forward")
        expect(barSlideDirection(BAR, "/control/members", "/dashboard")).toBe("back")
        expect(barSlideDirection(BAR, "/settings", "/leaderboards")).toBe("forward")
    })

    it("works with a visitor's shorter bar", () => {
        expect(barSlideDirection(["/dashboard", "/meetings", "/events"], "/events", "/meetings")).toBe("back")
    })
})
