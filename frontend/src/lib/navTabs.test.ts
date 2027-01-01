import { describe, expect, it } from "vitest"

import { CORE_TABS, dashboardListTabs, isOffBarPage } from "./navTabs"
import type { PermPolicy } from "./permissions"

// Policies shaped like the backend's ROLE_DEFINITIONS entries (only the paths
// the menus read). The server refuses the data either way; these pin down
// that the menus don't offer pages a role can't open.
const MEMBER: PermPolicy = {
    tasks: { view: true, participate: true },
    events: { details: true },
    meetings: { details: true },
    leaderboards: { view: true },
    scouting: { view: true },
}
const ALUMNI: PermPolicy = {
    tasks: { view: true, participate: false },
    events: { details: true },
    meetings: { details: true },
    leaderboards: { view: true },
}
const VISITOR: PermPolicy = { tasks: { view: false } }

const tabsFor = (perms: PermPolicy) => CORE_TABS.filter(t => !t.visible || t.visible(perms)).map(t => t.label)

describe("CORE_TABS", () => {
    it("shows a member every tab", () => {
        expect(tabsFor(MEMBER)).toEqual(["Dashboard", "Meetings", "Events", "Tasks", "Leaderboards", "Scouting"])
    })

    it("hides Scouting from alumni", () => {
        expect(tabsFor(ALUMNI)).toEqual(["Dashboard", "Meetings", "Events", "Tasks", "Leaderboards"])
    })

    it("gives visitors the dashboard, meetings and events only", () => {
        expect(tabsFor(VISITOR)).toEqual(["Dashboard", "Meetings", "Events"])
    })
})

const barFor = (perms: PermPolicy) =>
    CORE_TABS.filter(t => t.mobile && (!t.visible || t.visible(perms))).map(t => t.label)

describe("the mobile bar", () => {
    it("gives a member five tabs, Leaderboards last", () => {
        expect(barFor(MEMBER)).toEqual(["Dashboard", "Meetings", "Events", "Tasks", "Leaderboards"])
    })

    it("gives a visitor the dashboard, meetings and events", () => {
        expect(barFor(VISITOR)).toEqual(["Dashboard", "Meetings", "Events"])
    })
})

describe("dashboardListTabs", () => {
    it("gives a member every tab but the Dashboard, bar tabs included", () => {
        expect(dashboardListTabs(MEMBER).map(t => t.label)).toEqual(["Meetings", "Events", "Tasks", "Leaderboards", "Scouting"])
    })

    it("drops what a role can't open", () => {
        expect(dashboardListTabs(ALUMNI).map(t => t.label)).toEqual(["Meetings", "Events", "Tasks", "Leaderboards"])
        expect(dashboardListTabs(VISITOR).map(t => t.label)).toEqual(["Meetings", "Events"])
    })
})

describe("isOffBarPage", () => {
    it("covers the pages with no tab in the bar", () => {
        for (const path of ["/scouting", "/scouting/scout", "/control", "/control/members"]) {
            expect(isOffBarPage(path)).toBe(true)
        }
    })

    it("leaves bar pages, Settings and look-alike paths out", () => {
        for (const path of ["/dashboard", "/tasks", "/leaderboards", "/events/2025casj", "/settings", "/controls", "/scouting-old"]) {
            expect(isOffBarPage(path)).toBe(false)
        }
    })
})
