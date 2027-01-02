import { useRef, useState } from "react"
import { Pencil, Plus } from "lucide-react"
import { useEventContext } from "@/contexts/eventContext"
import { useIsOffline, useOnboardedUser } from "@/contexts/authContext"
import { can } from "@/lib/permissions"
import type { EventInfo, Instruction, PackingCategory } from "@/lib/eventApi"
import { cleanStrings, editEntry, saveErrorMessage, validateInstruction, validatePackingCategory } from "@/lib/eventContent"
import { ContentChanged, saveEventList } from "@/lib/eventContentSave"
import PackingCategoryEditor from "@/components/events/PackingCategoryEditor"
import InstructionEditor from "@/components/events/InstructionEditor"
import Button from "@/components/ui/Button"
import Checkbox from "@/components/ui/Checkbox"
import { confirmDialog } from "@/lib/confirmDialog"
import { typeH2 } from "@/lib/uiClasses"

const cardStyle = { background: "var(--theme-bg)", borderColor: "var(--theme-border)" }

// Only one thing on the page — a category or an instruction, existing or
// brand-new — is ever in edit mode at once.
type Editing =
    | { kind: "category"; name: string | null }
    | { kind: "instruction"; index: number | null }
    | null

export default function PackingPage() {
    const { eventKey, info, updateInfo } = useEventContext()
    const user = useOnboardedUser()
    // Read-only offline: edits need the server.
    const offline = useIsOffline()
    const isEditor = !offline && can(user.permissions, "events.edit")
    const [checked, setChecked] = useState<Set<string>>(new Set())

    const [editing, setEditing] = useState<Editing>(null)
    const [saving, setSaving] = useState(false)
    const [saveError, setSaveError] = useState<string | null>(null)

    const hasPacking      = (info?.packing_list?.length ?? 0) > 0
    const hasInstructions = (info?.instructions?.length ?? 0) > 0

    function toggle(id: string) {
        setChecked(prev => {
            const next = new Set(prev)
            if (next.has(id)) next.delete(id)
            else next.add(id)
            return next
        })
    }

    // Someone else's version, shown once the editor that clashed with it closes.
    const newer = useRef<Partial<EventInfo> | null>(null)

    function stopEditing() {
        if (newer.current) updateInfo(newer.current)
        newer.current = null
        setSaveError(null)
        setEditing(null)
    }

    const categoryName = (c: PackingCategory) => c.category.toLowerCase()

    async function save<F extends "packing_list" | "instructions">(
        field: F, edit: (list: NonNullable<EventInfo[F]>) => NonNullable<EventInfo[F]> | null, fallback: string,
    ) {
        setSaving(true)
        setSaveError(null)
        try {
            const shown = (info?.[field] ?? []) as NonNullable<EventInfo[F]>
            updateInfo({ [field]: await saveEventList(eventKey, field, shown, edit) })
            newer.current = null
            setEditing(null)
        } catch (e) {
            if (e instanceof ContentChanged) newer.current = e.latest
            setSaveError(saveErrorMessage(e, fallback))
        } finally {
            setSaving(false)
        }
    }

    async function handleSaveCategory(originalName: string | null, newName: string, items: string[]) {
        const current = info?.packing_list ?? []
        const others = current.filter(c => c.category !== originalName).map(c => c.category)
        const err = validatePackingCategory(newName, items, others)
        if (err) { setSaveError(err); return }

        const original = current.find(c => c.category === originalName) ?? null
        const entry: PackingCategory = { category: newName.trim(), items: cleanStrings(items) }
        await save("packing_list", list => editEntry(list, original, entry, categoryName),
            "Couldn't save the packing list. Try again.")
    }

    async function handleDeleteCategory(name: string) {
        if (!await confirmDialog({ title: "Delete this category?", body: `Delete the "${name}" category? This can't be undone.`, confirmLabel: "Delete", danger: true })) return
        const original = info?.packing_list?.find(c => c.category === name)
        if (!original) return
        await save("packing_list", list => editEntry(list, original, null), "Couldn't delete this category. Try again.")
    }

    async function handleSaveInstruction(originalIndex: number | null, heading: string, body: string) {
        const err = validateInstruction(heading, body)
        if (err) { setSaveError(err); return }

        const original = originalIndex === null ? null : info?.instructions?.[originalIndex] ?? null
        const entry: Instruction = { heading: heading.trim(), body: body.trim() }
        await save("instructions", list => editEntry(list, original, entry), "Couldn't save the instructions. Try again.")
    }

    async function handleDeleteInstruction(index: number) {
        if (!await confirmDialog({ title: "Delete this instruction?", body: "This can't be undone.", confirmLabel: "Delete", danger: true })) return
        const original = info?.instructions?.[index]
        if (!original) return
        await save("instructions", list => editEntry(list, original, null), "Couldn't delete this instruction. Try again.")
    }

    return (
        <div className="max-w-xl mx-auto px-4 py-6 flex flex-col gap-8">

            {/* Packing list */}
            <section className="flex flex-col rounded-xl border" style={cardStyle}>
                <h2 className={`${typeH2} theme-subtext-color px-4 pt-3 pb-2`}>
                    Packing List
                </h2>
                {hasPacking ? (
                    <div className="flex flex-col">
                        {info!.packing_list!.map(({ category, items }) => {
                            const isEditingThis = editing?.kind === "category" && editing.name === category
                            return (
                                <div
                                    key={category}
                                    className="border-t px-4 py-3"
                                    style={cardStyle}
                                >
                                    {isEditingThis ? (
                                        <PackingCategoryEditor
                                            category={category}
                                            items={items}
                                            saving={saving}
                                            error={saveError}
                                            onCancel={stopEditing}
                                            onSave={(name, newItems) => void handleSaveCategory(category, name, newItems)}
                                            onDelete={() => void handleDeleteCategory(category)}
                                        />
                                    ) : (
                                        <>
                                            <div className="flex items-center justify-between gap-2 mb-3">
                                                <h3 className="text-sm font-semibold" style={{ color: "var(--theme-text)" }}>
                                                    {category}
                                                </h3>
                                                {isEditor && editing === null && (
                                                    <Button
                                                        variant="icon"
                                                        aria-label={`Edit ${category}`}
                                                        onClick={() => setEditing({ kind: "category", name: category })}
                                                        className="-my-2 -mr-2.5 shrink-0"
                                                    >
                                                        <Pencil size={14} />
                                                    </Button>
                                                )}
                                            </div>
                                            <div className="flex flex-col gap-2">
                                                {items.map(item => {
                                                    const id   = `${category}:${item}`
                                                    const done = checked.has(id)
                                                    return (
                                                        <label key={id} className="flex items-center gap-2.5 cursor-pointer">
                                                            <Checkbox checked={done} onChange={() => toggle(id)} />
                                                            <span
                                                                className="text-sm transition-opacity"
                                                                style={{
                                                                    color:          done ? "var(--theme-subtext-color)" : "var(--theme-text)",
                                                                    opacity:        done ? 0.5 : 1,
                                                                    textDecoration: done ? "line-through" : "none",
                                                                }}
                                                            >
                                                                {item}
                                                            </span>
                                                        </label>
                                                    )
                                                })}
                                            </div>
                                        </>
                                    )}
                                </div>
                            )
                        })}
                    </div>
                ) : (
                    <div
                        className="border-t px-4 py-3 text-sm"
                        style={{ ...cardStyle, color: "var(--theme-subtext-color)" }}
                    >
                        Packing list not yet posted.
                    </div>
                )}

                {isEditor && editing === null && (
                    <Button variant="outlined" className="self-start mx-4 mb-4 mt-3" onClick={() => setEditing({ kind: "category", name: null })}>
                        <Plus size={15} />
                        Add category
                    </Button>
                )}

                {isEditor && editing?.kind === "category" && editing.name === null && (
                    <div className="border-t px-4 py-3" style={cardStyle}>
                        <PackingCategoryEditor
                            category=""
                            items={[]}
                            saving={saving}
                            error={saveError}
                            onCancel={stopEditing}
                            onSave={(name, newItems) => void handleSaveCategory(null, name, newItems)}
                        />
                    </div>
                )}
            </section>

            {/* Instructions */}
            <section className="flex flex-col rounded-xl border" style={cardStyle}>
                <h2 className={`${typeH2} theme-subtext-color px-4 pt-3 pb-2`}>
                    Instructions
                </h2>
                {hasInstructions ? (
                    <div className="flex flex-col">
                        {info!.instructions!.map((instr, idx) => {
                            const isEditingThis = editing?.kind === "instruction" && editing.index === idx
                            return (
                                <div key={idx} className="border-t px-4 py-3" style={cardStyle}>
                                    {isEditingThis ? (
                                        <InstructionEditor
                                            heading={instr.heading}
                                            body={instr.body}
                                            saving={saving}
                                            error={saveError}
                                            onCancel={stopEditing}
                                            onSave={(h, b) => void handleSaveInstruction(idx, h, b)}
                                            onDelete={() => void handleDeleteInstruction(idx)}
                                        />
                                    ) : (
                                        <>
                                            <div className="flex items-center justify-between gap-2 mb-1">
                                                <h3 className="text-sm font-semibold" style={{ color: "var(--theme-text)" }}>
                                                    {instr.heading}
                                                </h3>
                                                {isEditor && editing === null && (
                                                    <Button
                                                        variant="icon"
                                                        aria-label={`Edit ${instr.heading}`}
                                                        onClick={() => setEditing({ kind: "instruction", index: idx })}
                                                        className="-my-2 -mr-2.5 shrink-0"
                                                    >
                                                        <Pencil size={14} />
                                                    </Button>
                                                )}
                                            </div>
                                            <p className="text-sm leading-relaxed" style={{ color: "var(--theme-subtext-color)" }}>
                                                {instr.body}
                                            </p>
                                        </>
                                    )}
                                </div>
                            )
                        })}
                    </div>
                ) : (
                    <div
                        className="border-t px-4 py-3 text-sm"
                        style={{ ...cardStyle, color: "var(--theme-subtext-color)" }}
                    >
                        Instructions not yet posted.
                    </div>
                )}

                {isEditor && editing === null && (
                    <Button variant="outlined" className="self-start mx-4 mb-4 mt-3" onClick={() => setEditing({ kind: "instruction", index: null })}>
                        <Plus size={15} />
                        Add instruction
                    </Button>
                )}

                {isEditor && editing?.kind === "instruction" && editing.index === null && (
                    <div className="border-t px-4 py-3" style={cardStyle}>
                        <InstructionEditor
                            heading=""
                            body=""
                            saving={saving}
                            error={saveError}
                            onCancel={stopEditing}
                            onSave={(h, b) => void handleSaveInstruction(null, h, b)}
                        />
                    </div>
                )}
            </section>
        </div>
    )
}
