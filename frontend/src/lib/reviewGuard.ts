import { confirmDialog } from "@/lib/confirmDialog"
import type { Task } from "@/lib/tasksApi"

/** Unfinished parts don't block a review, but they're worth a second look first. True to go ahead. */
export function confirmReview(task: Pick<Task, "part_count" | "parts_made_count">): Promise<boolean> {
    const left = task.part_count - task.parts_made_count
    // Not `<= 0`: a task saved on the phone before parts existed has neither count.
    if (!(left > 0)) return Promise.resolve(true)
    return confirmDialog({
        title: "Send to review with unfinished parts?",
        body: `${left} of ${task.part_count} ${task.part_count === 1 ? "part isn't" : "parts aren't"} made yet.`,
        confirmLabel: "Send to review",
    })
}
