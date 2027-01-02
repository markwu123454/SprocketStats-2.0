// @vitest-environment jsdom
import { act, createElement, type ComponentType } from "react"
import { createRoot, type Root } from "react-dom/client"
import { MemoryRouter, Route, Routes } from "react-router-dom"
import { afterEach, beforeEach, expect, it, vi } from "vitest"

vi.mock("@/contexts/bootstrapContext", async () => {
    const { useState } = await import("react")
    return { useBootstrapped: (_key: string, fallback: unknown) => useState(fallback) }
})
vi.mock("@/contexts/pageHeaderContext", () => ({ usePageHeader: () => undefined }))

import PushNotificationsPage, { PushDetailPage } from "./PushNotificationsPage"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let root: Root
let host: HTMLElement
let message: Record<string, unknown>
let summary: Record<string, number>
let deliveriesOk: boolean
let deliveryFetches: number

const show = (page: ComponentType, path: string) => act(async () => root.render(
    createElement(MemoryRouter, { initialEntries: [path] },
        createElement(Routes, null, createElement(Route, { path: path === "/p1" ? "/:id" : "/", element: createElement(page) }))),
))
const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })

beforeEach(() => {
    vi.useFakeTimers()
    message = {
        id: "p1", title: "Meeting moved", body: "Cafeteria", target_roles: [], sent_count: 2, created_by_name: "Cap", created_at: "2026-03-01T00:00:00Z",
        delivered_count: 0, partial_count: 0, failed_count: 0, pending_count: 0,
    }
    summary = { delivered: 0, partial: 0, failed: 0, pending: 1 }
    deliveriesOk = true
    deliveryFetches = 0
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
        if (url.endsWith("/deliveries")) {
            deliveryFetches++
            return new Response(JSON.stringify({ summary, deliveries: [] }), { status: deliveriesOk ? 200 : 500 })
        }
        return new Response(JSON.stringify(url.endsWith("/push") ? [message] : []))
    }))
    host = document.body.appendChild(document.createElement("div"))
    root = createRoot(host)
})
afterEach(() => { act(() => root.unmount()); host.remove(); vi.useRealTimers(); vi.unstubAllGlobals() })

it("counts people on a card, so one of two devices is partial and not half delivered", async () => {
    message.partial_count = 1
    await show(PushNotificationsPage, "/")
    expect(host.textContent).toContain("1 partial")
    expect(host.textContent).toContain("0 of 1 delivered")
    expect(host.textContent).toContain("0%")
})

it("refreshes a push's page until nobody is pending, keeping it if a refresh fails", async () => {
    await show(PushDetailPage, "/p1")
    expect(host.textContent).toContain("1 pending")

    deliveriesOk = false
    await tick(5000)
    expect(host.textContent).toContain("1 pending")
    expect(host.textContent).not.toContain("Couldn't load")

    deliveriesOk = true
    summary = { delivered: 1, partial: 0, failed: 0, pending: 0 }
    await tick(5000)
    expect(host.textContent).toContain("1 delivered")
    expect(host.textContent).not.toContain("pending")

    const settled = deliveryFetches
    await tick(30000)
    expect(deliveryFetches).toBe(settled)
})
