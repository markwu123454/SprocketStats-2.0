import { getPerm, type PermPolicy } from "@/lib/permissions"

export type PageView = "mine" | "make" | "all" | "inventory"

const VIEWS: PageView[] = ["mine", "make", "all", "inventory"]

/** The view `?view=` names. Without one, the shop opens on what to make and everyone else on all parts. */
export const viewOf = (params: URLSearchParams, perms: PermPolicy | null | undefined): PageView =>
    VIEWS.find(v => v === params.get("view")) ?? (getPerm(perms, "subteam") === "manufacturing" ? "make" : "all")
