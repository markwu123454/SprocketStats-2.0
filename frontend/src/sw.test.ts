import { describe, expect, it, vi } from "vitest"

type Match = (context: { request: { mode: string; destination: string }; url: URL }) => boolean
const routes = vi.hoisted(() => [] as unknown[])
vi.mock("workbox-precaching", () => ({ addPlugins: vi.fn(), cleanupOutdatedCaches: vi.fn(), precacheAndRoute: vi.fn() }))
vi.mock("workbox-core", () => ({ clientsClaim: vi.fn() }))
vi.mock("workbox-routing", () => ({ registerRoute: (match: unknown) => routes.push(match) }))
vi.mock("workbox-strategies", () => ({ NetworkFirst: class {}, StaleWhileRevalidate: class {} }))
vi.mock("workbox-cacheable-response", () => ({ CacheableResponsePlugin: class {} }))
vi.mock("workbox-expiration", () => ({ ExpirationPlugin: class {} }))

const ORIGIN = "https://app.example"

describe("the service worker", () => {
    it("keeps neither a drawing's download nor the storage host", async () => {
        vi.stubGlobal("self", { addEventListener: vi.fn(), location: { origin: ORIGIN }, __WB_MANIFEST: [] })
        // @ts-expect-error The worker is plain JavaScript, built on its own.
        await import("./sw.js")
        const cached = (url: string) => (routes as Match[]).some(match => match({ request: { mode: "navigate", destination: "document" }, url: new URL(url) }))
        expect(cached(`${ORIGIN}/parts?part=p1`)).toBe(true)
        expect(cached(`${ORIGIN}/api/parts/files/abc/download`)).toBe(false)
        expect(cached(`${ORIGIN}/parts/files/abc/download`)).toBe(false)
        expect(cached("https://bucket.example/parts/p1/f1")).toBe(false)
        vi.unstubAllGlobals()
    })
})
