// Single source of truth for primary navigation. The desktop sidebar lists every
// tab; the mobile bottom bar (5 destinations at most, navigation.md) shows what
// mobileBarTabs returns, and on phones the Dashboard lists every page
// (components/DashboardPageList.tsx).

import {
    CalendarCheck, ClipboardList, Cog, LayoutDashboard, ListChecks, Milestone,
    Trophy, type LucideIcon,
} from "lucide-react"
import { can, getPerm, type PermPolicy } from "./permissions"

export interface NavTab {
    to: string
    label: string
    icon: LucideIcon
    /** Shown in the mobile bottom bar. Tabs without it are reached through the Dashboard's list there. */
    mobile?: boolean
    /** Optional gate; a tab with no predicate is always shown. */
    visible?: (perms: PermPolicy | null | undefined) => boolean
}

export const CORE_TABS: NavTab[] = [
    { to: "/dashboard",    label: "Dashboard",    icon: LayoutDashboard, mobile: true },
    { to: "/meetings",     label: "Meetings",     icon: CalendarCheck,   mobile: true },
    { to: "/events",       label: "Events",       icon: Milestone,       mobile: true },
    { to: "/tasks",        label: "Tasks",        icon: ListChecks,      mobile: true, visible: p => can(p, "tasks.view") },
    { to: "/parts",        label: "Parts",        icon: Cog,             visible: p => can(p, "parts.view") },
    { to: "/leaderboards", label: "Leaderboards", icon: Trophy,          mobile: true, visible: p => can(p, "leaderboards.view") },
    { to: "/scouting",     label: "Scouting",     icon: ClipboardList,   visible: p => can(p, "scouting.view") },
]

/** The tabs the Dashboard lists on phones: every tab this role can see but the Dashboard, bar tabs included. */
export function dashboardListTabs(perms: PermPolicy | null | undefined): NavTab[] {
    return CORE_TABS.filter(t => t.to !== "/dashboard" && (!t.visible || t.visible(perms)))
}

/** Subteams that build the robot: their bar carries Parts instead of Leaderboards. */
const PARTS_SUBTEAMS = ["cad", "manufacturing"]

/** The phone's bottom bar for this role, in order. */
export function mobileBarTabs(perms: PermPolicy | null | undefined): NavTab[] {
    const visible = CORE_TABS.filter(t => !t.visible || t.visible(perms))
    const bar = visible.filter(t => t.mobile)
    const parts = visible.find(t => t.to === "/parts")
    const subteam = getPerm(perms, "subteam")
    if (!parts || typeof subteam !== "string" || !PARTS_SUBTEAMS.includes(subteam)) return bar
    return [...bar.filter(t => t.to !== "/leaderboards"), parts]
}

/** Pages the Dashboard's list opens besides its tabs: the Control Panel pages. */
const OFF_BAR_ROUTES = ["/control"]

/**
 * Whether `pathname` is a page with no tab in the bar, reached on phones through
 * the Dashboard's list, so the bar's Dashboard tab shows as current there.
 * A page a role can't open redirects away before this matters.
 */
export function isOffBarPage(pathname: string, perms: PermPolicy | null | undefined): boolean {
    const under = (to: string) => pathname === to || pathname.startsWith(to + "/")
    const bar = mobileBarTabs(perms)
    return CORE_TABS.some(t => !bar.includes(t) && under(t.to)) || OFF_BAR_ROUTES.some(under)
}
