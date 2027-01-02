import { useAuth, useOnboardedUser } from "@/contexts/authContext"
import { usePageHeader } from "@/contexts/pageHeaderContext"
import { getPerm } from "@/lib/permissions"
import { LogOut, Mail, ShieldCheck, Palette, Navigation, Bell, ListChecks, CalendarClock, Milestone, Megaphone, UserX, Pencil, ImagePlus, ImageOff, PackageMinus, Cog } from "lucide-react"
import { useEffect, useRef, useState } from "react"
import { useTheme } from "@/contexts/themeContext"
import Avatar from "@/components/Avatar.tsx"
import { ConnectPrompt, DeviceList } from "@/components/settings/SolidWorks"
import Button from "@/components/ui/Button"
import Toggle from "@/components/ui/Toggle"
import {
    BACKGROUND_MAX_DIM, getBackgroundDim, isCustomBackgroundEnabled,
    resetCustomBackground, setBackgroundDim, setCustomBackground,
} from "@/lib/customBackground"
import { useCadLink } from "@/lib/useCadLink"
import { useDiscardGuard } from "@/lib/useDiscardGuard"
import { fieldErrorClass, focusRing, helperClass, inputClass, typeH2 } from "@/lib/uiClasses"
import {
    getPushPreferences, getPushState, setPushPreferences, subscribeToPush, syncPushSubscription,
    pushCategoryShown, unsubscribeFromPush, type PushCategory, type PushPreferences, type PushState,
} from "@/lib/push.ts"

const NAV_TEXT_KEY = "nav-show-text"

const API = import.meta.env.VITE_BACKEND_URL

const PUSH_CATEGORY_ROWS: { key: PushCategory; label: string; description?: string; icon: typeof Bell }[] = [
    { key: "task_assigned",    label: "Task assignments",   icon: ListChecks },
    { key: "meeting_reminder", label: "Meeting reminders",  description: "A day before each team meeting",                    icon: CalendarClock },
    { key: "event_reminder",   label: "Competition events", description: "The evening before and morning of each event",      icon: Milestone },
    { key: "meeting_absence",  label: "Absence reports",    description: "When someone you oversee reports they'll miss a meeting", icon: UserX },
    { key: "low_stock",        label: "Running low",        description: "When something in the inventory needs ordering",    icon: PackageMinus },
    { key: "part_update",      label: "Parts",              description: "Drawings, problems, questions and handoffs",        icon: Cog },
]

function getNavTextPref(): boolean {
    const stored = localStorage.getItem(NAV_TEXT_KEY)
    return stored === null ? true : stored === "true"
}

export default function SettingPage() {
    usePageHeader("Settings")
    const cadLink = useCadLink()
    const { logout, refreshUser, offline } = useAuth()
    const user = useOnboardedUser()
    const [editingName, setEditingName] = useState(false)
    const [nameDraft, setNameDraft] = useState("")
    const [nameSaving, setNameSaving] = useState(false)
    const [nameError, setNameError] = useState<string | null>(null)
    const [pictureSaving, setPictureSaving] = useState(false)
    const [pictureError, setPictureError] = useState<string | null>(null)
    // Dirty while the inline name field holds something other than the saved name.
    const confirmDiscard = useDiscardGuard(editingName && nameDraft !== user.display_name)
    const { theme, setTheme } = useTheme()
    const bgInputRef = useRef<HTMLInputElement>(null)
    const [customBg, setCustomBg] = useState(isCustomBackgroundEnabled)
    const [bgDim, setBgDim] = useState(getBackgroundDim)
    const [bgError, setBgError] = useState<string | null>(null)

    async function onPickBackground(e: React.ChangeEvent<HTMLInputElement>) {
        const file = e.target.files?.[0]
        e.target.value = ""
        if (!file) return
        try {
            setBgError(null)
            await setCustomBackground(file)
            setCustomBg(true)
        } catch (err) {
            setBgError(err instanceof Error ? err.message : "Could not set background")
        }
    }
    const [showNavText, setShowNavTextState] = useState<boolean>(getNavTextPref)
    const [pushState, setPushState] = useState<PushState>("unsubscribed")
    const [pushBusy, setPushBusy] = useState(false)
    const [pushError, setPushError] = useState<string | null>(null)
    const [prefs, setPrefs] = useState<PushPreferences | null>(null)
    const [prefsError, setPrefsError] = useState<string | null>(null)

    useEffect(() => {
        // Offline, only this device's own state can be read; the rest loads
        // when the connection is back (this re-runs then).
        if (offline) {
            void getPushState().then(setPushState)
            return
        }
        // Not just getPushState(): this also re-registers the subscription with
        // the backend, so "on" here means the server will actually send to it.
        void syncPushSubscription().then(setPushState)
        setPrefsError(null)
        getPushPreferences().then(setPrefs).catch(() => setPrefsError("Couldn't load notification preferences"))
    }, [offline])

    async function toggleCategory(key: PushCategory) {
        if (!prefs) return
        const previous = prefs
        setPrefs({ ...prefs, [key]: !prefs[key] })
        setPrefsError(null)
        try {
            setPrefs(await setPushPreferences({ [key]: !previous[key] }))
        } catch (e) {
            setPrefs(previous)
            setPrefsError(e instanceof Error ? e.message : "Couldn't save notification preferences")
        }
    }

    function startEditingName() {
        setNameDraft(user.display_name)
        setNameError(null)
        setEditingName(true)
    }

    async function saveName() {
        const trimmed = nameDraft.trim()
        if (!trimmed) {
            setNameError("Name cannot be empty")
            return
        }
        if (trimmed === user.display_name) {
            setEditingName(false)
            return
        }
        setNameSaving(true)
        setNameError(null)
        try {
            const res = await fetch(`${API}/auth/display-name`, {
                method: "PATCH",
                credentials: "include",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ display_name: trimmed }),
            })
            if (!res.ok) {
                const data = await res.json().catch(() => ({}))
                // Pydantic validation errors come back as a list of {msg}.
                const detail = Array.isArray(data?.detail) ? data.detail[0]?.msg : data?.detail
                throw new Error(detail ?? "Couldn't save your name")
            }
            await refreshUser()
            setEditingName(false)
        } catch (e) {
            setNameError(e instanceof Error ? e.message : "Couldn't save your name")
        } finally {
            setNameSaving(false)
        }
    }

    async function setPictureShown(shown: boolean) {
        setPictureSaving(true)
        setPictureError(null)
        try {
            const res = await fetch(`${API}/auth/picture-visibility`, {
                method: "PATCH",
                credentials: "include",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ hide_picture: !shown }),
            })
            if (!res.ok) throw new Error()
            await refreshUser()
        } catch {
            setPictureError("Couldn't change your profile picture setting")
        } finally {
            setPictureSaving(false)
        }
    }

    function setShowNavText(v: boolean) {
        setShowNavTextState(v)
        localStorage.setItem(NAV_TEXT_KEY, String(v))
        window.dispatchEvent(new CustomEvent("nav-prefs-change", { detail: { showNavText: v } }))
    }

    async function togglePush() {
        setPushBusy(true)
        setPushError(null)
        try {
            if (pushState === "subscribed") {
                await unsubscribeFromPush()
                setPushState("unsubscribed")
            } else {
                await subscribeToPush()
                setPushState("subscribed")
            }
        } catch (e) {
            setPushError(e instanceof Error ? e.message : "Couldn't change push notifications")
            setPushState(await getPushState())
        } finally {
            setPushBusy(false)
        }
    }

    const activeYear = theme.replace("theme-", "") as "2025" | "2026" | "2027"

    return (
        <div className="max-w-lg mx-auto px-4 py-8 flex flex-col gap-8">
            {cadLink.code && (
                <ConnectPrompt
                    key={cadLink.code}
                    code={cadLink.code}
                    onDone={cadLink.dismiss}
                    onConnected={cadLink.connected}
                />
            )}

            {/* Account Section */}
            <section className="rounded-xl border theme-border theme-bg overflow-hidden divide-y divide-[var(--theme-border)]">
                <h2 className={`${typeH2} theme-subtext-color px-4 py-3`}>Account</h2>

                <div
                    className="p-5 flex items-center gap-4"
                >
                    <Avatar name={user.name} picture={user.picture} size={64} />
                    <div className="min-w-0 flex-1">
                        {editingName ? (
                            <div className="flex flex-col gap-1.5">
                                <div className="flex flex-wrap items-center gap-2">
                                    <input
                                        autoFocus
                                        value={nameDraft}
                                        maxLength={64}
                                        disabled={nameSaving}
                                        aria-label="Display name"
                                        onChange={e => setNameDraft(e.target.value)}
                                        onKeyDown={e => {
                                            if (e.key === "Enter") void saveName()
                                            if (e.key === "Escape") void confirmDiscard().then(ok => { if (ok) setEditingName(false) })
                                        }}
                                        className={`min-w-0 flex-1 ${inputClass}`}
                                    />
                                    <Button
                                        onClick={() => void saveName()}
                                        disabled={nameSaving}
                                        className="px-3"
                                    >
                                        {nameSaving ? "Saving…" : "Save"}
                                    </Button>
                                    <Button
                                        variant="outlined"
                                        onClick={() => void confirmDiscard().then(ok => { if (ok) setEditingName(false) })}
                                        disabled={nameSaving}
                                        className="px-3"
                                    >
                                        Cancel
                                    </Button>
                                </div>
                                {nameError && <p className={fieldErrorClass}>{nameError}</p>}
                            </div>
                        ) : (
                            <div className="flex items-center gap-2 min-w-0">
                                <p className="text-lg font-semibold theme-text truncate">{user.display_name}</p>
                                {!offline && (
                                    <Button
                                        variant="icon"
                                        onClick={startEditingName}
                                        aria-label="Edit display name"
                                        title="Edit display name"
                                        className="shrink-0 -my-2"
                                    >
                                        <Pencil size={14} />
                                    </Button>
                                )}
                            </div>
                        )}
                        {user.name !== user.display_name && (
                            <p className="text-xs theme-subtext-color truncate">{user.name}</p>
                        )}
                        <div className="flex items-center gap-1.5 mt-1">
                            <Mail size={14} className="theme-subtext-color shrink-0" />
                            <p className="text-sm theme-subtext-color truncate">{user.email}</p>
                        </div>
                        <div className="flex items-center gap-1.5 mt-0.5">
                            <ShieldCheck size={14} className="theme-text-contrast shrink-0 opacity-80" />
                            <p className="text-sm theme-text-contrast opacity-80 truncate">
                                {(getPerm(user.permissions, "label") as string | undefined) ?? user.role}
                            </p>
                        </div>
                    </div>
                </div>

                <div className="flex items-center justify-between px-4 py-3 gap-4">
                    <div className="flex items-center gap-3">
                        <ImageOff size={16} className="theme-subtext-color shrink-0" />
                        <div>
                            <p className="text-sm font-medium theme-text">Let other members see my profile picture</p>
                            {offline && <p className="text-xs theme-subtext-color">Changing this needs a connection</p>}
                        </div>
                    </div>
                    <Toggle
                        aria-label="Let other members see my profile picture"
                        checked={!user.hide_picture}
                        disabled={offline || pictureSaving}
                        onChange={shown => void setPictureShown(shown)}
                    />
                </div>
                {pictureError && (
                    <p className={`px-4 py-3 ${fieldErrorClass}`}>{pictureError}</p>
                )}

                <Button
                    variant="danger"
                    onClick={() => void logout()}
                    className="w-full justify-start gap-3 px-4 rounded-none"
                >
                    <LogOut size={16} />
                    Sign out
                </Button>
            </section>

            {/* Appearance Section */}
            <section className="rounded-xl border theme-border theme-bg overflow-hidden divide-y divide-[var(--theme-border)]">
                <h2 className={`${typeH2} theme-subtext-color px-4 py-3`}>Appearance</h2>

                <div className="divide-y divide-[var(--theme-border)]">
                    {/* Theme Row */}
                    <div className="flex flex-wrap items-center justify-between px-4 py-3 gap-x-4 gap-y-3">
                        <div className="flex items-center gap-3">
                            <Palette size={16} className="theme-subtext-color shrink-0" />
                            <div>
                                <p className="text-sm font-medium theme-text">Theme</p>
                            </div>
                        </div>
                        <div
                            className="flex items-center gap-1 rounded-lg p-1"
                            style={{ background: "color-mix(in oklch, var(--theme-border) 60%, transparent)" }}
                        >
                            {(["2025", "2026", "2027"] as const).map((year) => (
                                <button
                                    key={year}
                                    onClick={() => setTheme(`theme-${year}`)}
                                    aria-pressed={activeYear === year}
                                    className={`px-3 py-2 rounded-lg text-xs font-medium transition-all ${focusRing}`}
                                    style={
                                        activeYear === year
                                            ? {
                                                background: "var(--theme-bg)",
                                                color: "var(--theme-text)",
                                                boxShadow: "0 0 0 1px var(--theme-outline)",
                                            }
                                            : { color: "var(--theme-subtext-color)" }
                                    }
                                >
                                    {year}
                                </button>
                            ))}
                        </div>
                    </div>

                    {/* Custom Background Row */}
                    <div className="px-4 py-3 space-y-3">
                        <div className="flex items-center justify-between gap-4">
                            <div className="flex items-center gap-3">
                                <ImagePlus size={16} className="theme-subtext-color shrink-0" />
                                <div>
                                    <p className="text-sm font-medium theme-text">Background</p>
                                    <p className="text-xs theme-subtext-color">
                                        {customBg ? "Using your custom image (stored on this device)" : "Default theme background"}
                                    </p>
                                </div>
                            </div>
                            <div className="flex items-center gap-2 shrink-0">
                                <input ref={bgInputRef} type="file" accept="image/*" className="hidden" onChange={onPickBackground} />
                                <Button onClick={() => bgInputRef.current?.click()}>{customBg ? "Change" : "Upload"}</Button>
                                {customBg && (
                                    <Button onClick={() => { void resetCustomBackground(); setCustomBg(false) }}>Default</Button>
                                )}
                            </div>
                        </div>
                        {customBg && (
                            <label className="flex items-center gap-3">
                                <span className="text-xs theme-subtext-color w-16">Dimming</span>
                                <input
                                    type="range" min={0} max={BACKGROUND_MAX_DIM} step={0.05} value={bgDim}
                                    aria-label="Background dimming"
                                    onChange={e => { const v = Number(e.target.value); setBgDim(v); void setBackgroundDim(v) }}
                                    className="flex-1"
                                />
                            </label>
                        )}
                        {bgError && <p className="text-xs text-red-500">{bgError}</p>}
                    </div>

                    {/* Nav Labels Row */}
                    <div className="flex items-center justify-between px-4 py-3 gap-4">
                        <div className="flex items-center gap-3">
                            <Navigation size={16} className="theme-subtext-color shrink-0" />
                            <div>
                                <p className="text-sm font-medium theme-text">Nav labels</p>
                                <p className="text-xs theme-subtext-color">Show text labels on mobile nav</p>
                            </div>
                        </div>
                        <Toggle aria-label="Nav labels" checked={showNavText} onChange={setShowNavText} />
                    </div>
                </div>
            </section>

            {/* Notifications Section */}
            <section className="rounded-xl border theme-border theme-bg overflow-hidden divide-y divide-[var(--theme-border)]">
                <h2 className={`${typeH2} theme-subtext-color px-4 py-3`}>Notifications</h2>

                <div className="divide-y divide-[var(--theme-border)]">
                    <div className="flex items-center justify-between px-4 py-3 gap-4">
                        <div className="flex items-center gap-3">
                            <Bell size={16} className="theme-subtext-color shrink-0" />
                            <div>
                                <p className="text-sm font-medium theme-text">Push notifications</p>
                                {(pushState === "unsupported" || pushState === "denied" || offline) && (
                                    <p className="text-xs theme-subtext-color">
                                        {pushState === "unsupported"
                                            ? "Not supported in this browser"
                                            : pushState === "denied"
                                                ? "Blocked - enable in your browser's site settings"
                                                : "Changing notifications needs a connection"}
                                    </p>
                                )}
                            </div>
                        </div>
                        <Toggle
                            aria-label="Push notifications"
                            checked={pushState === "subscribed"}
                            disabled={offline || pushBusy || pushState === "unsupported" || pushState === "denied"}
                            onChange={() => void togglePush()}
                        />
                    </div>

                    {pushError && (
                        <p className={`px-4 py-3 ${fieldErrorClass}`}>{pushError}</p>
                    )}

                    {pushState === "subscribed" && (
                        <>
                            <div className="flex items-center gap-3 px-4 py-3">
                                <Megaphone size={16} className="theme-subtext-color shrink-0" />
                                <div>
                                    <p className="text-sm font-medium theme-text">Team announcements</p>
                                    <p className="text-xs theme-subtext-color">Always on while push is enabled</p>
                                </div>
                            </div>
                            {PUSH_CATEGORY_ROWS.filter(row => pushCategoryShown(row.key, user)).map(({ key, label, description, icon: Icon }) => (
                                <div key={key} className="flex items-center justify-between px-4 py-3 gap-4">
                                    <div className="flex items-center gap-3">
                                        <Icon size={16} className="theme-subtext-color shrink-0" />
                                        <div>
                                            <p className="text-sm font-medium theme-text">{label}</p>
                                            {description && <p className="text-xs theme-subtext-color">{description}</p>}
                                        </div>
                                    </div>
                                    <Toggle
                                        aria-label={label}
                                        checked={prefs?.[key] ?? true}
                                        disabled={offline || !prefs}
                                        onChange={() => void toggleCategory(key)}
                                    />
                                </div>
                            ))}
                            {prefsError && (
                                <p className={`px-4 py-3 ${fieldErrorClass}`}>{prefsError}</p>
                            )}
                        </>
                    )}
                </div>
                {pushState === "subscribed" && (
                    <p className={`${helperClass} px-4 py-3`}>
                        These choices apply to every device you've turned push on for.
                    </p>
                )}
            </section>

            <DeviceList connections={cadLink.connections}/>
        </div>
    )
}
