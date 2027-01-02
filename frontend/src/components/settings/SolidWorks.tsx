import { useCallback, useEffect, useRef, useState } from "react"
import { Monitor } from "lucide-react"
import Button from "@/components/ui/Button"
import Notice from "@/components/ui/Notice"
import { useAuth, useOnboardedUser } from "@/contexts/authContext"
import { approvePairing, disconnectCadDevice, fetchCadDevices, lookUpPairing, type CadDevice } from "@/lib/cadApi"
import { confirmDialog } from "@/lib/confirmDialog"
import { can } from "@/lib/permissions"
import { helperClass, typeH2 } from "@/lib/uiClasses"

const sectionClass = "rounded-xl border theme-border theme-bg overflow-hidden"
const status = (e: unknown) => (e as { status?: number } | null)?.status
// Only the server's errors are written for people; a dropped request reads "Failed to fetch".
const message = (e: unknown, fallback: string) =>
    e instanceof Error && status(e) !== undefined && !e.message.startsWith("HTTP ") ? e.message : fallback
// Answers that mean this code will never work.
const DEAD_CODE = [404, 409, 410]

// The add-in looks for the approval every few seconds, and the computer only
// appears in the list once it has.
const REFRESH_AFTER_CONNECTING = [2000, 6000, 15000]

const day = (iso: string) => {
    const date = new Date(iso)
    const year = date.getFullYear() === new Date().getFullYear() ? undefined : "numeric"
    return date.toLocaleDateString("en-US", { month: "short", day: "numeric", year })
}

/** "Connect SolidWorks on <computer>?", for the link the add-in opens: `/settings?cad=<code>`. */
export function ConnectPrompt({ code, onDone, onConnected }: { code: string; onDone: () => void; onConnected: () => void }) {
    const { offline } = useAuth()
    const user = useOnboardedUser()
    const allowed = can(user.permissions, "parts.edit")
    const [name, setName] = useState<string | null>(null)
    const [error, setError] = useState<string | null>(null)
    const [connecting, setConnecting] = useState(false)
    const [connected, setConnected] = useState(false)
    const [failed, setFailed] = useState<string | null>(null)
    const connectRef = useRef<HTMLButtonElement>(null)
    const doneRef = useRef<HTMLButtonElement>(null)

    // The pressed button is disabled or gone by now, which drops keyboard focus.
    useEffect(() => { if (connected) doneRef.current?.focus() }, [connected])
    useEffect(() => { if (failed) connectRef.current?.focus() }, [failed])

    useEffect(() => {
        if (!allowed || offline || connected) return
        let current = true
        setName(null)
        setError(null)
        lookUpPairing(code)
            .then(found => { if (current) setName(found.device_name) })
            .catch(e => { if (current) setError(message(e, "Couldn't check that code. Reload to try again.")) })
        return () => { current = false }
    }, [code, allowed, offline, connected])

    async function connect() {
        setConnecting(true)
        setFailed(null)
        try {
            await approvePairing(code)
            setConnected(true)
            onConnected()
        } catch (e) {
            const text = message(e, "Couldn't connect. Try again.")
            if (DEAD_CODE.includes(status(e) ?? 0)) setError(text)
            else setFailed(text)
        } finally {
            setConnecting(false)
        }
    }

    const problem = !allowed ? "Your role can't connect SolidWorks. Ask a CAD or manufacturing member, or a lead." : error
    if (problem) return <Notice onDismiss={onDone}>{problem}</Notice>
    if (!offline && name === null) return null

    return (
        <section className={`${sectionClass} p-4 flex flex-col gap-3`} aria-live="polite">
            {connected ? (
                <>
                    <p className="text-sm font-medium theme-text break-words">
                        Connected. SolidWorks on {name} will finish by itself.
                    </p>
                    <Button ref={doneRef} variant="outlined" className="self-end" onClick={onDone}>Done</Button>
                </>
            ) : offline ? (
                <p className="text-sm theme-text">Connecting SolidWorks needs a connection.</p>
            ) : (
                <>
                    <div>
                        <h2 className="text-lg font-semibold theme-text break-words">Connect SolidWorks on {name}?</h2>
                        <p className={helperClass}>
                            It will be able to add parts and drawings as you. Only connect if you just started this.
                        </p>
                    </div>
                    {failed && <Notice>{failed}</Notice>}
                    <div className="flex justify-end gap-2">
                        <Button variant="outlined" onClick={onDone} disabled={connecting}>Not now</Button>
                        <Button ref={connectRef} onClick={() => void connect()} disabled={connecting}>
                            {connecting ? "Connecting…" : "Connect"}
                        </Button>
                    </div>
                </>
            )}
        </section>
    )
}

/** Your own connected computers. Nothing at all while you have none. */
export function DeviceList({ connections }: { connections: number }) {
    const { offline } = useAuth()
    const [devices, setDevices] = useState<CadDevice[]>([])
    const [error, setError] = useState<string | null>(null)
    const [removed, setRemoved] = useState(0)
    const removedRef = useRef<HTMLSpanElement>(null)

    // The button that had focus went with its row.
    useEffect(() => { if (removed) removedRef.current?.focus() }, [removed])

    // A failed load says nothing: there may be no computer to speak of.
    const load = useCallback(() => { fetchCadDevices().then(setDevices).catch(() => undefined) }, [])

    useEffect(() => {
        if (offline) return
        load()
        window.addEventListener("focus", load)
        const timers = connections ? REFRESH_AFTER_CONNECTING.map(ms => setTimeout(load, ms)) : []
        return () => {
            window.removeEventListener("focus", load)
            timers.forEach(clearTimeout)
        }
    }, [offline, connections, load])

    async function disconnect(device: CadDevice) {
        const ok = await confirmDialog({
            title: `Disconnect ${device.name}?`,
            body: "SolidWorks on it can't send parts until it is connected again.",
            confirmLabel: "Disconnect",
            danger: true,
        })
        if (!ok) return
        setError(null)
        try {
            await disconnectCadDevice(device.id)
            setDevices(list => list.filter(d => d.id !== device.id))
            setRemoved(n => n + 1)
        } catch (e) {
            setError(message(e, "Couldn't disconnect. Try again."))
            load()
        }
    }

    const announce = removed > 0 &&
        <span ref={removedRef} tabIndex={-1} role="status" aria-label="Computer disconnected" className="sr-only" />

    if (offline || devices.length === 0) return announce || null

    return (
        <>
        {announce}
        <section className={`${sectionClass} divide-y divide-[var(--theme-border)]`}>
            <h2 className={`${typeH2} theme-subtext-color px-4 py-3`}>SolidWorks</h2>
            {devices.map(device => (
                <div key={device.id} className="flex items-center justify-between px-4 py-3 gap-4">
                    <div className="flex items-center gap-3 min-w-0">
                        <Monitor size={16} className="theme-subtext-color shrink-0" />
                        <div className="min-w-0">
                            <p className="text-sm font-medium theme-text break-words">{device.name}</p>
                            <p className={helperClass}>
                                {device.last_used_at ? `Last used ${day(device.last_used_at)}` : "Not used yet"}
                            </p>
                        </div>
                    </div>
                    <Button
                        variant="outlined"
                        className="shrink-0"
                        aria-label={`Disconnect ${device.name}`}
                        onClick={() => void disconnect(device)}
                    >
                        Disconnect
                    </Button>
                </div>
            ))}
            {error && <div className="px-4 py-3"><Notice onDismiss={() => setError(null)}>{error}</Notice></div>}
        </section>
        </>
    )
}
