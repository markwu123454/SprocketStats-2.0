import { useState, useRef, useEffect, useLayoutEffect, type KeyboardEvent, type ReactNode } from "react"
import { Outlet, Link, useLocation, useNavigate } from "react-router-dom"
import { useAuth, useOnboardedUser } from "@/contexts/authContext"
import {
    Settings, LogOut, ChevronDown, ChevronLeft, PanelLeftClose, PanelLeftOpen, SlidersHorizontal,
} from "lucide-react"
import AccountSummary from "@/components/AccountSummary"
import Avatar from "@/components/Avatar.tsx"
import { OfflineLabel } from "@/components/Offline"
import SlideLink from "@/components/SlideLink"
import { barSlideDirection, routeRendered } from "@/lib/pageTransition"
import { focusRing, menuRowClass, navActiveTint } from "@/lib/uiClasses"
import NotificationGate from "@/components/NotificationGate.tsx"
import PageErrorBoundary from "@/components/ErrorBoundary"
import { can } from "@/lib/permissions"
import { CORE_TABS, isOffBarPage, mobileBarTabs } from "@/lib/navTabs"
import { visibleSections, type ControlSection } from "@/lib/controlSections"
import { useAppReady } from "@/contexts/appReadyContext"
import { PageHeaderContext, type PageHeader } from "@/contexts/pageHeaderContext"
import { onNotificationNavigate, syncPushSubscription } from "@/lib/push"

const NAV_TEXT_KEY = "nav-show-text"

// One cell of the mobile bottom bar. Cells share the spare width on top of their label's, so a
// long label ("Leaderboards") gets a wider cell and never touches its neighbour or the screen edge.
const barItemClass = `flex-auto min-w-12 min-h-12 flex flex-col items-center justify-center gap-0.5 transition-opacity focus-visible:ring-inset ${focusRing}`
const barLabelClass = "font-medium text-[11px] text-center leading-tight"

function getNavTextPref(): boolean {
    const stored = localStorage.getItem(NAV_TEXT_KEY)
    return stored === null ? true : stored === "true"
}

export default function AppShell() {
    const { logout, offline } = useAuth()
    // Guaranteed present + onboarded: AppShell only renders under <Protected>.
    const user = useOnboardedUser()
    const location = useLocation()
    const navigate = useNavigate()
    const markReady = useAppReady()

    const [menuOpen, setMenuOpen] = useState(false)
    // The current page's title, set by the page through usePageHeader.
    const [pageHeader, setPageHeader] = useState<PageHeader | null>(null)
    const menuRef       = useRef<HTMLDivElement>(null)
    const menuButtonRef = useRef<HTMLButtonElement>(null)
    const mainRef       = useRef<HTMLElement>(null)

    // <main> is the scroller and outlives the page, so a new page would open at the
    // last one's scroll: a page tapped low on the Dashboard's list would open halfway down.
    useLayoutEffect(() => { mainRef.current?.scrollTo({ top: 0 }) }, [location.pathname])

    // A slide waits for the new route to render before it animates (lib/pageTransition.ts).
    useLayoutEffect(() => { routeRendered() }, [location.key])

    const [sidebarCollapsed, setSidebarCollapsed] = useState(() =>
        localStorage.getItem("sidebar-collapsed") === "true"
    )

    const [showNavText, setShowNavText] = useState<boolean>(getNavTextPref)

    useEffect(() => {
        function onNavPrefsChange(e: Event) {
            setShowNavText((e as CustomEvent<{ showNavText: boolean }>).detail.showNavText)
        }
        window.addEventListener("nav-prefs-change", onNavPrefsChange)
        return () => window.removeEventListener("nav-prefs-change", onNavPrefsChange)
    }, [])

    useEffect(() => { markReady() }, [markReady])

    // Keep this device's push subscription registered with the backend for
    // whoever is signed in (see syncPushSubscription). Never prompts. Waits
    // for a connection when offline.
    useEffect(() => { if (!offline) void syncPushSubscription() }, [user.id, offline])

    // A notification tapped while the app is already open routes in-app.
    useEffect(() => onNotificationNavigate(path => navigate(path)), [navigate])

    useEffect(() => {
        function onClickOutside(e: MouseEvent) {
            if (menuRef.current && !menuRef.current.contains(e.target as Node)) setMenuOpen(false)
        }
        document.addEventListener("mousedown", onClickOutside)
        return () => document.removeEventListener("mousedown", onClickOutside)
    }, [])

    const menuItems = () => [...(menuRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])]

    useEffect(() => { if (menuOpen) menuItems()[0]?.focus() }, [menuOpen])

    // The keys a menu is expected to answer, as on the Members row menu.
    function onMenuKeyDown(e: KeyboardEvent) {
        if (!menuOpen) return
        if (e.key === "Escape") { setMenuOpen(false); menuButtonRef.current?.focus(); return }
        // From the button, so Tab carries on from where the menu was opened.
        if (e.key === "Tab") { setMenuOpen(false); menuButtonRef.current?.focus(); return }
        if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return
        e.preventDefault()
        const items = menuItems()
        const i = items.indexOf(document.activeElement as HTMLElement)
        const from = i < 0 && e.key === "ArrowUp" ? 0 : i
        items[(from + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length]?.focus()
    }

    function toggleSidebar() {
        setSidebarCollapsed(prev => {
            const next = !prev
            localStorage.setItem("sidebar-collapsed", String(next))
            return next
        })
    }

    const isActive = (to: string) =>
        location.pathname === to || location.pathname.startsWith(to + "/")

    const canViewControl = can(user.permissions, "control_panel.view")
    const isInsideEvent = /^\/events\/[^/]+/.test(location.pathname)

    // Core tabs can carry an optional `visible` predicate (e.g. Attendance is
    // student-only); an ungated tab is always shown. Both the desktop sidebar and
    // the mobile bar render this same filtered list so they never drift.
    const coreTabs = CORE_TABS.filter(t => !t.visible || t.visible(user.permissions))

    // Control Panel fans out into role-gated sub-pages; both this sidebar and the
    // Dashboard's list on phones filter the same list through the same predicate so they never drift.
    const controlSections = visibleSections(user.permissions)

    // Mobile bottom bar: at most five tabs, which depend on the subteam. The Dashboard lists everything else
    // (scouting, the Control Panel pages) on phones, and the avatar opens Settings.
    const barTabs = mobileBarTabs(user.permissions)
    // A page with no tab in the bar counts as under the Dashboard on phones: its tab shows as current.
    const offBarPage = isOffBarPage(location.pathname, user.permissions)
    const barPaths = barTabs.map(t => t.to)
    // Phones: every page but the Dashboard has a back arrow in place of the logo, to its
    // parent if it names one, otherwise to the Dashboard, which lists every page.
    const onDashboard = location.pathname === "/dashboard"
    const phoneBack = pageHeader?.back ?? (onDashboard ? undefined : { to: "/dashboard", label: "Dashboard" })

    // The shell is the page's height, not the on-screen height: a phone keyboard
    // slides the page rather than resizing it (lib/viewport.ts).
    return (
        <div className="flex flex-col min-h-0 theme-bg-page bg-cover" style={{ height: "var(--app-vh, 100dvh)" }}>

            {/* ── Top header ──────────────────────────────────────── */}
            {/* Holds the page title: a breadcrumb after the logo on web, centred on phones. */}
            <header className="shrink-0 border-b z-30 theme-bg theme-border">
                <div className="relative px-3 h-14 flex items-center justify-between gap-3">

                    <div className="flex items-center gap-1 min-w-0">
                        <button
                            onClick={toggleSidebar}
                            aria-label="Toggle sidebar"
                            className={`hidden md:flex items-center justify-center w-9 h-9 rounded-lg theme-text opacity-70 hover:opacity-100 transition-opacity ${focusRing}`}
                        >
                            {sidebarCollapsed ? <PanelLeftOpen size={19} /> : <PanelLeftClose size={19} />}
                        </button>

                        {/* Phones, any page but the Dashboard: a back arrow in place of the logo. */}
                        {phoneBack && (
                            <SlideLink
                                to={phoneBack.to}
                                direction="back"
                                aria-label={`Back to ${phoneBack.label}`}
                                className={`md:hidden flex items-center justify-center w-11 h-11 -ml-1 rounded-lg theme-text ${focusRing}`}
                            >
                                <ChevronLeft size={22} />
                            </SlideLink>
                        )}

                        <Link to="/dashboard" className={`${phoneBack ? "hidden md:flex" : "flex"} items-center gap-2 shrink-0 select-none pl-1 md:pl-0 rounded-lg ${focusRing}`}>
                            <div className="relative w-8 h-8 shrink-0">
                                <div
                                    className="size-8 shrink-0 scale-125"
                                    style={{
                                        backgroundColor: "var(--theme-h1-color)",
                                        mask: "url(/sprocket_logo_gear.svg) center/contain no-repeat",
                                        WebkitMask: "url(/sprocket_logo_gear.svg) center/contain no-repeat",
                                    }}
                                />
                            </div>
                            <span className="font-bold text-base theme-text hidden md:block">SprocketStats</span>
                        </Link>

                        {/* Web: SprocketStats / Parent / Title */}
                        {pageHeader && (
                            <div className="hidden md:flex items-center gap-2 min-w-0 ml-2">
                                <Crumb>/</Crumb>
                                {pageHeader.back && (
                                    <>
                                        <Link to={pageHeader.back.to} className={`shrink-0 text-base theme-subtext-color hover:opacity-80 transition-opacity rounded ${focusRing}`}>
                                            {pageHeader.back.label}
                                        </Link>
                                        <Crumb>/</Crumb>
                                    </>
                                )}
                                <h1 className="min-w-0 truncate text-base font-bold theme-h1-color">{pageHeader.title}</h1>
                                {pageHeader.badge && <HeaderBadge badge={pageHeader.badge} />}
                            </div>
                        )}
                    </div>

                    {/* Phones: the title centred in the bar, with "Offline" under it (a long title leaves no room beside it). */}
                    {pageHeader && (
                        <div className="md:hidden absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 max-w-[60%] flex flex-col items-center pointer-events-none">
                            <div className="max-w-full flex items-center gap-1.5">
                                <h1 className="min-w-0 truncate text-xl font-bold theme-h1-color">{pageHeader.title}</h1>
                                {pageHeader.badge && <HeaderBadge badge={pageHeader.badge} />}
                            </div>
                            {offline && <OfflineLabel className="leading-none" />}
                        </div>
                    )}

                    <div className="flex items-center gap-3 shrink-0">
                    {offline && <OfflineLabel className={pageHeader ? "hidden md:flex" : ""} />}

                    {/* Desktop user menu */}
                    <div className="relative hidden md:block" ref={menuRef} onKeyDown={onMenuKeyDown}>
                        <button
                            ref={menuButtonRef}
                            onClick={() => setMenuOpen(v => !v)}
                            aria-haspopup="menu"
                            aria-expanded={menuOpen}
                            className={`flex items-center gap-2 px-2 py-1 rounded-lg hover:opacity-80 transition-opacity ${focusRing}`}
                        >
                            <Avatar name={user.name} picture={user.picture} size={28} />
                            <span className="text-sm font-medium theme-text">{user.display_name}</span>
                            <ChevronDown size={14} className="theme-text opacity-60" />
                        </button>

                        {menuOpen && (
                            <div role="menu" className="absolute right-0 mt-1 w-52 rounded-xl border shadow-lg z-40 p-1 theme-bg theme-border">
                                <AccountSummary className="px-3 py-2.5 border-b theme-border mb-1" />
                                <Link
                                    to="/settings"
                                    role="menuitem"
                                    onClick={() => setMenuOpen(false)}
                                    className={`${menuRowClass} justify-start theme-text hover:opacity-80 transition-opacity`}
                                >
                                    <Settings size={16} />
                                    Settings
                                </Link>
                                <div className="my-1 border-t theme-border" role="separator" />
                                <button
                                    role="menuitem"
                                    onClick={() => { setMenuOpen(false); void logout() }}
                                    className={`${menuRowClass} justify-start theme-danger hover:opacity-80 transition-opacity`}
                                >
                                    <LogOut size={16} />
                                    Sign out
                                </button>
                            </div>
                        )}
                    </div>

                    {/* Mobile: the avatar opens Settings, which holds the account and Sign out. */}
                    <SlideLink
                        to="/settings"
                        aria-label="Settings"
                        aria-current={isActive("/settings") ? "page" : undefined}
                        className={`md:hidden shrink-0 flex items-center justify-center w-11 h-11 rounded-full hover:opacity-80 transition-opacity ${focusRing}`}
                    >
                        <Avatar name={user.name} picture={user.picture} size={32} />
                    </SlideLink>
                    </div>
                </div>
            </header>

            {/* ── Body: sidebar + content ──────────────────────────── */}
            <div className="flex-1 flex min-h-0">

                {/* Desktop sidebar */}
                <aside
                    aria-label="Sidebar"
                    className="hidden md:flex flex-col shrink-0 border-r overflow-hidden theme-bg theme-border"
                    style={{
                        width: sidebarCollapsed ? "56px" : "196px",
                        transition: "width 0.22s cubic-bezier(0.4, 0, 0.2, 1)",
                    }}
                >
                    <nav aria-label="Primary" className="flex flex-col gap-0.5 p-2 pt-3">
                        {coreTabs.map(({ to, label, icon: Icon }) => {
                            const active = isActive(to)
                            return (
                                <Link
                                    key={to}
                                    to={to}
                                    title={sidebarCollapsed ? label : undefined}
                                    aria-current={active ? "page" : undefined}
                                    aria-label={sidebarCollapsed ? label : undefined}
                                    className={[
                                        "flex items-center gap-3 px-2.5 py-2 rounded-lg text-sm font-medium transition-all",
                                        focusRing,
                                        active ? "theme-text-contrast" : "theme-text opacity-70 hover:opacity-100",
                                    ].join(" ")}
                                    style={active ? navActiveTint : undefined}
                                >
                                    <Icon size={18} className="shrink-0" />
                                    <span
                                        className="truncate whitespace-nowrap overflow-hidden"
                                        style={{
                                            opacity: sidebarCollapsed ? 0 : 1,
                                            width: sidebarCollapsed ? 0 : "auto",
                                            transition: "opacity 0.15s ease",
                                        }}
                                    >
                                        {label}
                                    </span>
                                </Link>
                            )
                        })}

                        {canViewControl && (
                            <ControlPanelNav
                                sections={controlSections}
                                collapsed={sidebarCollapsed}
                                pathname={location.pathname}
                            />
                        )}
                    </nav>
                </aside>

                {/* app-page: the part that slides on phones (lib/pageTransition.ts). */}
                <main ref={mainRef} className="app-page flex-1 min-w-0 min-h-0 overflow-y-auto overflow-x-hidden theme-scrollbar">
                    <PageErrorBoundary>
                        <PageHeaderContext.Provider value={setPageHeader}>
                            <Outlet />
                        </PageHeaderContext.Provider>
                    </PageErrorBoundary>
                </main>
            </div>

            {/* ── Mobile bottom tab bar ───────────────────────────── */}
            <nav
                aria-label="Primary"
                className={`${isInsideEvent ? "hidden" : "md:hidden"} shrink-0 border-t z-30 theme-bg theme-border`}
                style={{ paddingBottom: "env(safe-area-inset-bottom, 0px)" }}
            >
                <div className="flex h-16">
                    {barTabs.map(({ to, label, icon: Icon }) => {
                        const current = isActive(to)
                        const active = current || (to === "/dashboard" && offBarPage)
                        return (
                            <SlideLink
                                key={to}
                                to={to}
                                direction={barSlideDirection(barPaths, location.pathname, to)}
                                aria-current={current ? "page" : undefined}
                                aria-label={showNavText ? undefined : label}
                                className={`${barItemClass} ${active ? "theme-text-contrast" : "theme-text opacity-70"}`}
                            >
                                <Icon size={21} strokeWidth={active ? 2.4 : 1.8} />
                                {showNavText && <span className={barLabelClass}>{label}</span>}
                            </SlideLink>
                        )
                    })}
                </div>
            </nav>

            <NotificationGate />

            <style>{`
                @keyframes spin     { to { transform: rotate(360deg);  } }
                @keyframes spin-rev { to { transform: rotate(-360deg); } }
            `}</style>
        </div>
    )
}

function Crumb({ children }: { children: ReactNode }) {
    return <span aria-hidden="true" className="shrink-0 text-base theme-subtext-color opacity-60">{children}</span>
}

function HeaderBadge({ badge }: { badge: NonNullable<PageHeader["badge"]> }) {
    const accent = badge.tone === "accent"
    return (
        <span
            className="shrink-0 rounded-full border px-2 py-0.5 text-[11px] font-bold tracking-wide uppercase"
            style={accent
                ? { color: "var(--theme-text-contrast)", borderColor: "color-mix(in oklch, var(--theme-text-contrast) 50%, transparent)" }
                : { color: "var(--theme-subtext-color)", borderColor: "var(--theme-border)" }}
        >
            {badge.label}
        </span>
    )
}

/**
 * Desktop sidebar navigation for the Control Panel and its role-gated sub-pages.
 *
 * Expanded sidebar → inline accordion: the parent row toggles the section list,
 * the sub-items navigate. Collapsed sidebar → the parent becomes an icon with a
 * hover flyout listing the same sub-items (there's no room for inline text).
 * Both drive the pre-filtered `sections`, so a user only ever sees what their
 * role grants. On phones the Dashboard lists the same sections.
 */
function ControlPanelNav({
    sections,
    collapsed,
    pathname,
}: {
    sections: ControlSection[]
    collapsed: boolean
    pathname: string
}) {
    const parentActive = pathname.startsWith("/control")
    const [open, setOpen] = useState(parentActive)

    // Keep the accordion open whenever we're on a control route (deep-link, or
    // opening one from the Dashboard on a phone then resizing the window up).
    useEffect(() => { if (parentActive) setOpen(true) }, [parentActive])

    const rowClass = (active: boolean) => [
        "flex items-center gap-3 px-2.5 py-2 rounded-lg text-sm font-medium transition-all w-full " + focusRing,
        active ? "theme-text-contrast" : "theme-text opacity-70 hover:opacity-100",
    ].join(" ")
    const activeStyle = (active: boolean) => (active ? navActiveTint : undefined)

    // Collapsed: icon + hover flyout.
    if (collapsed) {
        return (
            <div className="relative group">
                <Link to="/control" title="Control Panel" className={rowClass(parentActive)} style={activeStyle(parentActive)}>
                    <SlidersHorizontal size={18} className="shrink-0" />
                </Link>
                <div className="absolute left-full top-0 ml-2 z-40 hidden group-hover:block group-focus-within:block min-w-44 rounded-xl border shadow-lg py-1 theme-bg theme-border">
                    <div className="px-3 py-1.5 text-xs font-semibold theme-subtext-color">Control Panel</div>
                    {sections.map(({ to, label, icon: Icon }) => {
                        const active = pathname === `/control/${to}` || pathname.startsWith(`/control/${to}/`)
                        return (
                            <Link
                                key={to}
                                to={`/control/${to}`}
                                className={`flex items-center gap-2.5 px-3 py-2 text-sm ${active ? "theme-text-contrast" : "theme-text opacity-70 hover:opacity-100"}`}
                            >
                                <Icon size={16} className="shrink-0" />
                                {label}
                            </Link>
                        )
                    })}
                </div>
            </div>
        )
    }

    // Expanded: inline accordion.
    return (
        <div className="flex flex-col">
            <button onClick={() => setOpen(v => !v)} className={rowClass(parentActive)} style={activeStyle(parentActive)}>
                <SlidersHorizontal size={18} className="shrink-0" />
                <span className="flex-1 text-left truncate">Control Panel</span>
                <ChevronDown
                    size={15}
                    className="shrink-0 transition-transform"
                    style={{ transform: open ? "rotate(180deg)" : "none" }}
                />
            </button>
            {open && (
                <div className="flex flex-col gap-0.5 mt-0.5 pl-1 ml-2 border-l theme-border">
                    {sections.map(({ to, label, icon: Icon }) => {
                        const active = pathname === `/control/${to}` || pathname.startsWith(`/control/${to}/`)
                        return (
                            <Link key={to} to={`/control/${to}`} className={rowClass(active)} style={activeStyle(active)}>
                                <Icon size={16} className="shrink-0" />
                                <span className="truncate">{label}</span>
                            </Link>
                        )
                    })}
                </div>
            )}
        </div>
    )
}
