/** A part made for a task takes the task's area as its subsystem, unless that says nothing. */
export function subsystemFrom(area: string): { subsystem?: string } {
    const name = area.trim()
    return name && name.toLowerCase() !== "general" ? { subsystem: name } : {}
}
