import type { ReactNode } from "react"
import { ChevronRight, type LucideIcon } from "lucide-react"
import Avatar from "@/components/Avatar"
import SlideLink from "@/components/SlideLink"
import { useOnboardedUser } from "@/contexts/authContext"
import { visibleSections } from "@/lib/controlSections"
import { dashboardListTabs } from "@/lib/navTabs"
import { can } from "@/lib/permissions"
import { focusRing, typeH2 } from "@/lib/uiClasses"

/**
 * The Dashboard's list of every page this role can open, phones only: the tabs
 * (those in the bottom bar too), then the Control Panel pages, then Settings,
 * each one tap away. On desktop the sidebar and account menu reach the same pages.
 *
 * Drawn as the grouped list (DESIGN_SYSTEM 4.4) rather than as a dashboard card,
 * with a tile per row, so it reads as a set of links among the Dashboard's
 * status cards.
 */
export default function DashboardPageList() {
    const user = useOnboardedUser()
    const pages = [
        ...dashboardListTabs(user.permissions),
        ...(can(user.permissions, "control_panel.view")
            ? visibleSections(user.permissions).map(s => ({ to: `/control/${s.to}`, label: s.label, icon: s.icon }))
            : []),
    ]
    const rows: { to: string; label: string; tile: ReactNode }[] = [
        ...pages.map(({ to, label, icon }) => ({ to, label, tile: <IconTile icon={icon} /> })),
        // Settings holds the account, so its tile is the same picture as the avatar in the top bar.
        { to: "/settings", label: "Settings", tile: <Avatar name={user.name} picture={user.picture} size={32} /> },
    ]

    return (
        <nav
            aria-labelledby="dashboard-pages"
            className="md:hidden rounded-xl border theme-border theme-bg overflow-hidden backdrop-blur-sm"
        >
            <h2 id="dashboard-pages" className={`${typeH2} theme-subtext-color px-4 py-3 border-b theme-border`}>Pages</h2>
            <ul className="divide-y divide-[var(--theme-border)]">
                {rows.map(({ to, label, tile }) => (
                    <li key={to}>
                        <SlideLink
                            to={to}
                            className={`flex items-center gap-3 px-4 min-h-14 hover:bg-(--ag-grid-hover-bg) active:bg-(--ag-grid-hover-bg) focus-visible:ring-inset ${focusRing}`}
                        >
                            <span aria-hidden="true" className="shrink-0 flex">{tile}</span>
                            <span className="flex-1 min-w-0 truncate text-base font-medium theme-text">{label}</span>
                            <ChevronRight size={15} className="shrink-0 theme-subtext-color" aria-hidden="true" />
                        </SlideLink>
                    </li>
                ))}
            </ul>
        </nav>
    )
}

/** The Filled button's colours: accent fill, surface-coloured icon. */
function IconTile({ icon: Icon }: { icon: LucideIcon }) {
    return (
        <span
            className="size-8 rounded-lg flex items-center justify-center"
            style={{ background: "var(--theme-text-contrast)", color: "var(--theme-bg)" }}
        >
            <Icon size={18} strokeWidth={2.2} />
        </span>
    )
}
