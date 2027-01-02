import { useState } from "react"
import { Plus, X } from "lucide-react"
import Dropdown from "@/components/ui/Dropdown"
import type { Person, Task } from "@/lib/tasksApi"
import { compactButtonClass, focusRing, typeH2 } from "@/lib/uiClasses"

const detailLabelClass = `${typeH2} theme-subtext-color`

export interface ContributorsSectionProps {
    task: Pick<Task, "assignee_id" | "contributors" | "status">
    canAssign: boolean
    readOnly: boolean
    currentUserId: string
    people: Person[]
    dropdownTriggerClassName: string
    onAddSelf: () => void
    onAddOther: (personId: string) => void
    onRemoveContributor: (personId: string) => void
    onLeave: () => void
}

/** Its own component (rather than inline in TaskDetail) so `addingContributor`
 *  resets every time the details open, instead of surviving a
 *  collapse/re-expand as a stale "picker open" flag. */
export default function ContributorsSection({ task, canAssign, readOnly, currentUserId, people, dropdownTriggerClassName, onAddSelf, onAddOther, onRemoveContributor, onLeave }: ContributorsSectionProps) {
    const [addingContributor, setAddingContributor] = useState(false)

    const isAssignee = task.assignee_id === currentUserId
    const isContributor = task.contributors.some(c => c.id === currentUserId)
    const excludeIds = new Set([task.assignee_id, ...task.contributors.map(c => c.id)])
    const addOtherOptions = people.filter(p => !excludeIds.has(p.id)).map(p => ({ value: p.id, label: p.display_name }))

    // Adding a contributor 400s when the task is unassigned or done (see
    // SPEC "Permissions") -- hide the affordance rather than ship a button
    // that's guaranteed to fail.
    const contributorsAllowed = !readOnly && !!task.assignee_id && task.status !== "done"
    const showAddContributor = contributorsAllowed && (canAssign ? addOtherOptions.length > 0 : (!isAssignee && !isContributor))

    // A heading over nothing says nothing.
    if (task.contributors.length === 0 && !showAddContributor) return null

    return (
        <div className="flex flex-col gap-2">
            <span className={detailLabelClass}>Helping</span>
            <div className="flex flex-wrap items-center gap-x-2 gap-y-3">
                {task.contributors.map(c => {
                    const removable = !readOnly && (canAssign || c.id === currentUserId)
                    return (
                        <span key={c.id} className={`flex items-center min-h-8 pl-3 rounded-full border theme-border text-xs theme-text ${removable ? "" : "pr-3"}`}>
                            <span>{c.display_name}</span>
                            {removable && (
                                /* 32px to look at, 44px to tap, like compactButtonClass. */
                                <button
                                    type="button"
                                    onClick={() => { if (canAssign) onRemoveContributor(c.id); else onLeave() }}
                                    aria-label={`Remove ${c.display_name}`}
                                    className={`relative size-8 grid place-items-center rounded-full cursor-pointer theme-subtext-color hover:text-(--theme-danger) before:absolute before:-inset-1.5 before:content-[''] ${focusRing}`}
                                >
                                    <X size={14} aria-hidden="true" />
                                </button>
                            )}
                        </span>
                    )
                })}
                {showAddContributor && (
                    addingContributor ? (
                        /* `defaultOpen`: this picker only exists because the
                           user just clicked "Add", so it opens straight into
                           the roster instead of making them click it a second
                           time. Dismissing it without choosing anyone puts the
                           "Add" button back, rather than stranding a closed
                           picker that would need that second click anyway. */
                        <div className="w-44">
                            <Dropdown
                                value=""
                                onChange={v => { onAddOther(v); setAddingContributor(false) }}
                                options={addOtherOptions}
                                placeholder="Add…"
                                triggerClassName={dropdownTriggerClassName}
                                searchable
                                label="Add contributor"
                                defaultOpen
                                onOpenChange={isOpen => { if (!isOpen) setAddingContributor(false) }}
                            />
                        </div>
                    ) : (
                        <button
                            type="button"
                            onClick={() => { if (canAssign) setAddingContributor(true); else onAddSelf() }}
                            className={`${compactButtonClass} border theme-outline theme-text-contrast hover:bg-(--ag-grid-selected-bg)`}
                        >
                            <Plus size={14} aria-hidden="true" />{canAssign ? "Add" : "Join"}
                        </button>
                    )
                )}
            </div>
        </div>
    )
}
