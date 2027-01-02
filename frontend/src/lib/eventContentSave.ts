import { fetchEventInfo, patchEventContent, type EventContentPatch, type EventInfo } from "@/lib/eventApi"

type ListField = keyof EventContentPatch
type List<F extends ListField> = NonNullable<EventInfo[F]>

/** The edit no longer applies to what's on the server; `latest` is what is. */
export class ContentChanged extends Error {
    readonly status = 409
    readonly latest: Partial<EventInfo>

    constructor(latest: Partial<EventInfo>) {
        super("Someone else changed this while you were editing. Cancel to see their version.")
        this.latest = latest
    }
}

/**
 * Save one change to an event's itinerary, packing list or instructions. The
 * server refuses a write based on an older list than it holds; the change is
 * then made to the newer one, so edits to different entries both survive.
 * `edit` returns `null` when the change no longer applies (see `editEntry`).
 *
 * @param shown The list on screen, which the edit was made from.
 * @returns The list as saved.
 */
export async function saveEventList<F extends ListField>(
    eventKey: string, field: F, shown: List<F>, edit: (list: List<F>) => List<F> | null,
): Promise<List<F>> {
    const write = async (base: List<F>) => {
        const next = edit(base)
        if (next === null) throw new ContentChanged({ [field]: base })
        const result = await patchEventContent(eventKey, { [field]: next, base: { [field]: base } })
        return (result[field] ?? []) as List<F>
    }
    try {
        return await write(shown)
    } catch (e) {
        if (e instanceof ContentChanged || (e as { status?: number }).status !== 409) throw e
        const latest = await fetchEventInfo(eventKey)
        return await write((latest[field] ?? []) as List<F>)
    }
}
