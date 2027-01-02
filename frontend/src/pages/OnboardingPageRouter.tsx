import { useEffect, useState } from "react"
import { useNavigate } from "react-router-dom"
import { useAuth } from "@/contexts/authContext"
import { useBootstrapped } from "@/contexts/bootstrapContext"
import { useAppReady } from "@/contexts/appReadyContext"
import type { RoleCatalogEntry } from "@/lib/permissions"
import { STUDENT_EMAIL_DOMAIN } from "@/lib/Roles"
import { useIsMobile } from "@/lib/useIsMobile"
import { useThemeSeasonInfo, type SeasonInfo } from "@/lib/seasonTheme"
import { subscribeToPush } from "@/lib/push.ts"
import OnboardingPageDesktop from "./OnboardingPageDesktop"
import OnboardingPageMobile from "./OnboardingPageMobile"

const API = import.meta.env.VITE_BACKEND_URL

export type { SeasonInfo }

export interface OnboardingPageProps {
    season: SeasonInfo | null
    displayName: string
    setDisplayName: (v: string) => void
    selectedRole: string | null
    setSelectedRole: (v: string | null) => void
    selectedGrade: string | null
    setSelectedGrade: (v: string | null) => void
    selectedTeamYear: string | null
    setSelectedTeamYear: (v: string | null) => void
    submitting: boolean
    error: string | null
    setError: (v: string | null) => void
    needsSchoolInfo: boolean
    /** The chosen role is a visitor, so the form asks whether they're on a FIRST team. */
    asksFirstTeam: boolean
    /** The "I'm on a FIRST team" checkbox. */
    onFirstTeam: boolean
    setOnFirstTeam: (v: boolean) => void
    firstProgram: string | null
    setFirstProgram: (v: string | null) => void
    /** Digits as typed; parsed on submit. */
    firstTeamNumber: string
    setFirstTeamNumber: (v: string) => void
    /** Nothing left to answer about a FIRST team (always true for non-visitors). */
    firstTeamComplete: boolean
    /** A student role is selected but the signed-in account isn't a school account. */
    studentEmailMismatch: boolean
    roleCatalog: RoleCatalogEntry[]
    handleSubmit: (e: React.FormEvent) => void
    handleSignOut: () => void
}

/* ── Router ──────────────────────────────────────────────────── */
export default function OnboardingPageRouter() {
    const { user, loading, refreshUser, logout } = useAuth()
    const navigate  = useNavigate()
    const markReady = useAppReady()
    const season    = useThemeSeasonInfo()
    const isMobile  = useIsMobile()

    const [displayName,      setDisplayName]     = useState("")
    const [selectedRole,     setSelectedRole]     = useState<string | null>(null)
    const [selectedGrade,    setSelectedGrade]    = useState<string | null>(null)
    const [selectedTeamYear, setSelectedTeamYear] = useState<string | null>(null)
    const [onFirstTeam,      setOnFirstTeam]      = useState(false)
    const [firstProgram,     setFirstProgram]     = useState<string | null>(null)
    const [firstTeamNumber,  setFirstTeamNumber]  = useState("")
    const [submitting,       setSubmitting]       = useState(false)
    const [error,            setError]            = useState<string | null>(null)
    const [roleCatalog,      setRoleCatalog]      = useBootstrapped<RoleCatalogEntry[]>("roles", [])

    // The role catalog (labels + school-info rule for every role) is owned by the
    // backend; fetch it for the picker since the user has no role yet.
    useEffect(() => {
        let cancelled = false
        fetch(`${API}/auth/roles`, { credentials: "include" })
            .then(r => (r.ok ? r.json() : []))
            .then((data: RoleCatalogEntry[]) => { if (!cancelled) setRoleCatalog(data) })
            .catch(() => {})
        return () => { cancelled = true }
    }, [setRoleCatalog])

    // Whether the chosen role requires grade/team-year, per the backend catalog.
    // Defaults to true until the catalog loads (a role can't be picked before then).
    const needsSchoolInfo =
        selectedRole !== null &&
        (roleCatalog.find(r => r.value === selectedRole)?.school_info_required ?? true)

    // Visitors are asked for their own FIRST team; the backend checks the same rule.
    const asksFirstTeam =
        selectedRole !== null &&
        roleCatalog.find(r => r.value === selectedRole)?.level === "visitor"
    const teamNumber = Number(firstTeamNumber)
    const teamNumberValid = /^\d{1,6}$/.test(firstTeamNumber) && teamNumber >= 1
    const firstTeamComplete = !asksFirstTeam || !onFirstTeam || (firstProgram !== null && teamNumberValid)

    // Student roles require a school account; the backend enforces this too.
    const studentEmailMismatch =
        selectedRole !== null &&
        (roleCatalog.find(r => r.value === selectedRole)?.student ?? false) &&
        !(user?.email ?? "").trim().toLowerCase().endsWith(`@${STUDENT_EMAIL_DOMAIN}`)

    useEffect(() => { markReady() }, [markReady])

    useEffect(() => {
        if (!loading) {
            if (!user) {
                navigate("/", { replace: true })
            } else if (user.onboarding_complete) {
                navigate("/dashboard", { replace: true })
            } else if (user.given_name && !displayName) {
                setDisplayName(user.given_name)
            }
        }
    }, [user, loading, displayName, navigate])

    async function handleSubmit(e: React.FormEvent) {
        e.preventDefault()
        const name = displayName.trim()
        if (!name)                                { setError("Please enter your name.");                    return }
        if (!selectedRole)                        { setError("Please select your role.");                   return }
        if (studentEmailMismatch)                 { setError(`Student roles require a @${STUDENT_EMAIL_DOMAIN} email.`); return }
        if (needsSchoolInfo && !selectedGrade)    { setError("Please select your grade.");                 return }
        if (needsSchoolInfo && !selectedTeamYear) { setError("Please select your year on Team Sprocket."); return }
        const onTeam = asksFirstTeam && onFirstTeam
        if (onTeam && !firstProgram)              { setError("Please select your FIRST program.");          return }
        if (onTeam && !teamNumberValid)           { setError("Please enter your team number.");             return }

        setSubmitting(true)
        setError(null)

        // Best-effort, using this click's user gesture -- browsers require the
        // permission prompt to originate from a direct interaction, and this is
        // the last click before the user lands on the dashboard. Called
        // synchronously (requestPermission is its first await, so the gesture
        // is still fresh) but deliberately not awaited: onboarding never waits
        // on the prompt or the subscribe round-trips, and an unsupported
        // browser, a denied prompt, or any subscribe failure is swallowed --
        // the user can still enable push later from Settings. The promise
        // outlives this page's unmount, so it finishes on the dashboard; if
        // the save is rejected (e.g. a role pending approval), AppShell's
        // load-time re-sync registers it once they're let in.
        subscribeToPush().catch(() => {})

        try {
            const res = await fetch(`${API}/auth/onboarding`, {
                method: "POST",
                credentials: "include",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    display_name: name,
                    role:      selectedRole,
                    grade:     needsSchoolInfo ? selectedGrade     : null,
                    team_year: needsSchoolInfo ? selectedTeamYear  : null,
                    first_program:     onTeam ? firstProgram : null,
                    first_team_number: onTeam ? teamNumber   : null,
                }),
            })
            // 409: already set up (sent twice, or finished on another device), so just carry on in.
            if (!res.ok && res.status !== 409) {
                const data = await res.json().catch(() => ({}))
                throw new Error(data?.detail ?? "Couldn't save your profile. Try again.")
            }
            await refreshUser()
            navigate("/dashboard", { replace: true })
        } catch (err: unknown) {
            setError(err instanceof Error ? err.message : "Couldn't save your profile. Try again.")
        } finally {
            setSubmitting(false)
        }
    }

    async function handleSignOut() {
        await logout()
        navigate("/", { replace: true })
    }

    if (loading) return null

    const props: OnboardingPageProps = {
        season,
        displayName,      setDisplayName,
        selectedRole,     setSelectedRole,
        selectedGrade,    setSelectedGrade,
        selectedTeamYear, setSelectedTeamYear,
        submitting,
        error,            setError,
        needsSchoolInfo,
        asksFirstTeam,
        onFirstTeam,      setOnFirstTeam,
        firstProgram,     setFirstProgram,
        firstTeamNumber,  setFirstTeamNumber,
        firstTeamComplete,
        studentEmailMismatch,
        roleCatalog,
        handleSubmit,
        handleSignOut,
    }

    return isMobile
        ? <OnboardingPageMobile  {...props} />
        : <OnboardingPageDesktop {...props} />
}