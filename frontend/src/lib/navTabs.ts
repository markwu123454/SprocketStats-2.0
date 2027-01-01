// Single source of truth for primary navigation. The desktop sidebar lists every
// tab; the mobile bottom bar (5 destinations at most, navigation.md) shows only
// those marked `mobile`, and on phones the Dashboard lists every page
// (components/DashboardPageList.tsx).

import {
    CalendarCheck, ClipboardList, LayoutDashboard, ListChecks, Milestone,
    Trophy, type LucideIcon,
} from "lucide-react"
import { can, type PermPolicy } from "./permissions"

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
    { to: "/leaderboards", label: "Leaderboards", icon: Trophy,          mobile: true, visible: p => can(p, "leaderboards.view") },
    { to: "/scouting",     label: "Scouting",     icon: ClipboardList,   visible: p => can(p, "scouting.view") },
]

/** The tabs the Dashboard lists on phones: every tab this role can see but the Dashboard, bar tabs included. */
export function dashboardListTabs(perms: PermPolicy | null | undefined): NavTab[] {
    return CORE_TABS.filter(t => t.to !== "/dashboard" && (!t.visible || t.visible(perms)))
}

/** Pages the Dashboard's list opens besides its tabs: the Control Panel pages. */
const OFF_BAR_ROUTES = ["/control"]

/**
 * Whether `pathname` is a page with no tab in the bar, reached on phones through
 * the Dashboard's list, so the bar's Dashboard tab shows as current there.
 * Ignores permissions: a page a role can't open redirects away before this matters.
 */
export function isOffBarPage(pathname: string): boolean {
    const under = (to: string) => pathname === to || pathname.startsWith(to + "/")
    return CORE_TABS.some(t => !t.mobile && under(t.to)) || OFF_BAR_ROUTES.some(under)
}
