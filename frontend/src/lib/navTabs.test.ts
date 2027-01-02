import { describe, expect, it } from "vitest"

import { CORE_TABS, dashboardListTabs, isOffBarPage, mobileBarTabs } from "./navTabs"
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
    parts: { view: true, edit: false },
}
const ALUMNI: PermPolicy = {
    tasks: { view: true, participate: false },
    events: { details: true },
    meetings: { details: true },
    leaderboards: { view: true },
    parts: { view: true },
}
const VISITOR: PermPolicy = { tasks: { view: false }, parts: { view: false } }

const tabsFor = (perms: PermPolicy) => CORE_TABS.filter(t => !t.visible || t.visible(perms)).map(t => t.label)

describe("CORE_TABS", () => {
    it("shows a member every tab", () => {
        expect(tabsFor(MEMBER)).toEqual(["Dashboard", "Meetings", "Events", "Tasks", "Parts", "Leaderboards", "Scouting"])
    })

    it("hides Scouting from alumni", () => {
        expect(tabsFor(ALUMNI)).toEqual(["Dashboard", "Meetings", "Events", "Tasks", "Parts", "Leaderboards"])
    })

    it("gives visitors the dashboard, meetings and events only", () => {
        expect(tabsFor(VISITOR)).toEqual(["Dashboard", "Meetings", "Events"])
    })
})

const barFor = (perms: PermPolicy) => mobileBarTabs(perms).map(t => t.label)
const withRole = (subteam: string | null, level: string): PermPolicy => ({ ...MEMBER, level, ...(subteam ? { subteam } : {}) })

const PARTS_BAR = ["Dashboard", "Meetings", "Events", "Tasks", "Parts"]
const USUAL_BAR = ["Dashboard", "Meetings", "Events", "Tasks", "Leaderboards"]

// [who, policy, bar, current tab on /leaderboards, current tab on /parts]
const ROLES: [string, PermPolicy, string[]][] = [
    ["CAD member", withRole("cad", "member"), PARTS_BAR],
    ["CAD lead", withRole("cad", "lead"), PARTS_BAR],
    ["manufacturing member", withRole("manufacturing", "member"), PARTS_BAR],
    ["manufacturing lead", withRole("manufacturing", "lead"), PARTS_BAR],
    ["programming member", withRole("programming", "member"), USUAL_BAR],
    ["programming lead", withRole("programming", "lead"), USUAL_BAR],
    ["captain", withRole(null, "captain"), USUAL_BAR],
    ["mentor", withRole(null, "mentor"), USUAL_BAR],
    ["alumni", ALUMNI, USUAL_BAR],
]

describe("the mobile bar", () => {
    it.each(ROLES)("is right for a %s", (_who, perms, bar) => {
        expect(barFor(perms)).toEqual(bar)
        expect(barFor(perms).length).toBeLessThanOrEqual(5)
        // The page that isn't in the bar shows the Dashboard tab as current.
        const parts = bar === PARTS_BAR
        expect(isOffBarPage("/leaderboards", perms)).toBe(parts)
        expect(isOffBarPage("/parts", perms)).toBe(!parts)
    })

    it("gives a visitor the dashboard, meetings and events", () => {
        expect(barFor(VISITOR)).toEqual(["Dashboard", "Meetings", "Events"])
    })
})

describe("dashboardListTabs", () => {
    it("gives every tab but the Dashboard, bar tabs included, whatever the bar holds", () => {
        const all = ["Meetings", "Events", "Tasks", "Parts", "Leaderboards", "Scouting"]
        expect(dashboardListTabs(MEMBER).map(t => t.label)).toEqual(all)
        expect(dashboardListTabs(withRole("cad", "member")).map(t => t.label)).toEqual(all)
        // The sidebar's list is the same filter.
        expect(tabsFor(withRole("cad", "member"))).toEqual(["Dashboard", ...all])
    })

    it("drops what a role can't open", () => {
        expect(dashboardListTabs(ALUMNI).map(t => t.label)).toEqual(["Meetings", "Events", "Tasks", "Parts", "Leaderboards"])
        expect(dashboardListTabs(VISITOR).map(t => t.label)).toEqual(["Meetings", "Events"])
    })
})

describe("isOffBarPage", () => {
    it("covers the pages with no tab in the bar", () => {
        for (const path of ["/scouting", "/scouting/scout", "/control", "/control/members"]) {
            expect(isOffBarPage(path, MEMBER)).toBe(true)
        }
    })

    it("leaves bar pages, Settings and look-alike paths out", () => {
        for (const path of ["/dashboard", "/tasks", "/leaderboards", "/events/2025casj", "/settings", "/controls", "/scouting-old"]) {
            expect(isOffBarPage(path, MEMBER)).toBe(false)
        }
    })
})
