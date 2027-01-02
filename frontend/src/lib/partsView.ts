export type PageView = "mine" | "all" | "inventory"

/** The view in the URL: `?view=mine`, `?view=inventory`, and all parts without one. */
export const viewOf = (params: URLSearchParams): PageView => {
    const view = params.get("view")
    return view === "mine" || view === "inventory" ? view : "all"
}
