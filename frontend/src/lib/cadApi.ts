// Typed client for the signed-in half of `/cad`: approving a computer and listing your own.

import { apiFetch } from "@/lib/tasksApi"

export interface CadDevice {
    id: string
    name: string
    created_at: string
    last_used_at: string | null
}

const post = (path: string, code: string) =>
    apiFetch<{ device_name: string }>(path, { method: "POST", body: JSON.stringify({ code }) })

export const lookUpPairing = (code: string) => post("/cad/pairings/lookup", code)
export const approvePairing = (code: string) => post("/cad/pairings/approve", code)
export const fetchCadDevices = () => apiFetch<CadDevice[]>("/cad/devices")
export const disconnectCadDevice = (id: string) => apiFetch<void>(`/cad/devices/${id}`, { method: "DELETE" })
