import { useId, useRef, useState, type FormEvent, type ReactNode } from "react"
import { flushSync } from "react-dom"
import { AlertCircle, ChevronDown, ChevronRight } from "lucide-react"
import Button from "@/components/ui/Button"
import FormFooter from "@/components/ui/FormFooter"
import Notice from "@/components/ui/Notice"
import Sheet from "@/components/ui/Sheet"
import AreaInput from "@/components/tasks/AreaInput"
import { MAX_QUANTITY, createItem, updateItem, type InventoryItem, type ItemFields } from "@/lib/inventoryApi"
import { failMessage } from "@/lib/taskFormat"
import { useDiscardGuard, useIsDirty } from "@/lib/useDiscardGuard"
import type { Inventory } from "@/lib/useInventory"
import { fieldErrorClass, fieldLabelClass, focusRing, inputClass } from "@/lib/uiClasses"

const blankOrCount = (text: string) => {
    const n = Number(text)
    return text.trim() === "" || (Number.isInteger(n) && n >= 0 && n <= MAX_QUANTITY)
}
const webLink = (text: string) => !text.trim() || /^https?:\/\/[^\s/]\S*$/i.test(text.trim())

export default function ItemFormSheet({ mode, item, inventory, initialName = "", onClose, onOpenOther }: {
    mode: "create" | "edit"
    /** The item being edited. */
    item?: InventoryItem
    inventory: Inventory
    initialName?: string
    onClose: () => void
    /** Opens the item that already has the name. */
    onOpenOther: (id: string) => void
}) {
    const formId = useId()
    const id = useId()
    const nameRef = useRef<HTMLInputElement>(null)
    const qtyRef = useRef<HTMLInputElement>(null)
    const lowRef = useRef<HTMLInputElement>(null)
    const linkRef = useRef<HTMLInputElement>(null)
    const [name, setName] = useState(item?.name ?? initialName)
    const [quantity, setQuantity] = useState("")
    const [location, setLocation] = useState(item?.location ?? "")
    const [low, setLow] = useState(item?.low_at?.toString() ?? "")
    const [link, setLink] = useState(item?.link ?? "")
    const [note, setNote] = useState(item?.note ?? "")
    const [more, setMore] = useState(mode === "edit")
    const [submitting, setSubmitting] = useState(false)
    const [checked, setChecked] = useState(false)
    const [saveError, setSaveError] = useState<{ message: string; id?: string } | null>(null)
    const dirty = useIsDirty({ name, quantity, location, low, link, note })
    const confirmDiscard = useDiscardGuard(dirty)

    const nameError = checked && !name.trim() ? "Give it a name." : null
    const qtyError = checked && !blankOrCount(quantity) ? "Enter a whole number, 0 or more." : null
    const lowError = checked && !blankOrCount(low) ? "Enter a whole number, 0 or more." : null
    const linkError = checked && !webLink(link) ? "The link must start with http:// or https://" : null
    const places = [...new Set(inventory.items.flatMap(i => i.location ?? []))].sort((a, b) => a.localeCompare(b))

    const values = (): ItemFields => ({
        name: name.trim(),
        location: location.trim() || null,
        low_at: low.trim() === "" ? null : Number(low),
        link: link.trim() || null,
        note: note.trim() || null,
    })
    // What the form opened with: `item` moves on under it as other people make changes.
    const [opened] = useState(values)

    async function handleSubmit(e: FormEvent) {
        e.preventDefault()
        e.stopPropagation()
        if (submitting) return
        const bad = !name.trim() ? nameRef : !blankOrCount(quantity) ? qtyRef
            : !blankOrCount(low) ? lowRef : !webLink(link) ? linkRef : null
        if (bad) {
            // Rendered at once, so a field behind "More details" is there to take focus.
            flushSync(() => {
                setChecked(true)
                if (bad === lowRef || bad === linkRef) setMore(true)
            })
            bad.current?.focus()
            return
        }
        setSubmitting(true)
        setSaveError(null)
        try {
            if (mode === "create") {
                inventory.applyItem(await createItem({ ...values(), quantity: Number(quantity) }))
            } else if (item) {
                const now = values()
                const patch = Object.fromEntries(Object.entries(now).filter(([k, v]) => v !== opened[k as keyof ItemFields])) as Partial<ItemFields>
                inventory.applyItem(await updateItem(item.id, patch))
            }
            onClose()
        } catch (err) {
            setSaveError({ message: failMessage(err, `Couldn't ${mode === "create" ? "add" : "save"} the item.`), id: (err as { id?: string }).id })
        } finally {
            setSubmitting(false)
        }
    }

    const error = (message: string | null, errorId: string) => message && (
        <p id={errorId} className={`${fieldErrorClass} flex items-center gap-1`}>
            <AlertCircle size={14} className="shrink-0" aria-hidden="true" />{message}
        </p>
    )
    const invalid = (message: string | null, errorId: string) => ({ "aria-invalid": !!message, "aria-describedby": message ? errorId : undefined })
    const text = `${inputClass} w-full`

    return (
        <Sheet
            title={mode === "create" ? "New item" : "Edit item"}
            onClose={onClose}
            dirty={dirty}
            footer={
                <>
                    {saveError && (
                        <div className="border-t theme-border px-4 md:px-6 py-3">
                            <Notice>
                                {saveError.message}
                                {saveError.id && saveError.id !== item?.id && (
                                    <> <Button variant="text" onClick={() => { onClose(); onOpenOther(saveError.id!) }}>Open it</Button></>
                                )}
                            </Notice>
                        </div>
                    )}
                    <FormFooter safeArea>
                        <Button variant="text" size="footer" className="md:ml-auto" disabled={submitting} onClick={() => void confirmDiscard().then(ok => { if (ok) onClose() })}>Cancel</Button>
                        <Button type="submit" form={formId} size="footer" className="flex-1 md:flex-none" disabled={submitting || (mode === "edit" && !dirty)}>
                            {submitting ? "Saving…" : mode === "create" ? "Add item" : "Save changes"}
                        </Button>
                    </FormFooter>
                </>
            }
        >
            <form id={formId} noValidate onSubmit={e => void handleSubmit(e)} className="flex flex-col gap-4">
                <Field label="Name" htmlFor={`${id}-name`}>
                    <input id={`${id}-name`} ref={nameRef} value={name} onChange={e => setName(e.target.value)} maxLength={200}
                        autoFocus={mode === "create"} {...invalid(nameError, `${id}-name-error`)} className={text} />
                    {error(nameError, `${id}-name-error`)}
                </Field>
                {mode === "create" && (
                    <Field label="How many (optional)" htmlFor={`${id}-qty`}>
                        <input id={`${id}-qty`} ref={qtyRef} type="number" inputMode="numeric" min={0} value={quantity} onChange={e => setQuantity(e.target.value)}
                            {...invalid(qtyError, `${id}-qty-error`)} className={text} />
                        {error(qtyError, `${id}-qty-error`)}
                    </Field>
                )}
                <Field label="Location (optional)" htmlFor={`${id}-location`}>
                    <AreaInput id={`${id}-location`} value={location} onChange={setLocation} suggestions={places} className={text} />
                </Field>
                {mode === "create" && (
                    <button type="button" aria-expanded={more} onClick={() => setMore(v => !v)}
                        className={`self-start flex items-center gap-1 min-h-11 -my-1 rounded-lg text-sm font-semibold theme-text-contrast cursor-pointer ${focusRing}`}>
                        {more ? <ChevronDown size={14} aria-hidden="true" /> : <ChevronRight size={14} aria-hidden="true" />}
                        More details
                    </button>
                )}
                {more && (
                    <>
                        <Field label="Warn at this many or fewer (optional)" htmlFor={`${id}-low`}>
                            <input id={`${id}-low`} ref={lowRef} type="number" inputMode="numeric" min={0} value={low} onChange={e => setLow(e.target.value)}
                                {...invalid(lowError, `${id}-low-error`)} className={text} />
                            {error(lowError, `${id}-low-error`)}
                        </Field>
                        <Field label="Where to buy (optional)" htmlFor={`${id}-link`}>
                            <input id={`${id}-link`} ref={linkRef} type="url" inputMode="url" value={link} onChange={e => setLink(e.target.value)} maxLength={2000}
                                placeholder="https://" {...invalid(linkError, `${id}-link-error`)} className={text} />
                            {error(linkError, `${id}-link-error`)}
                        </Field>
                        <Field label="Note (optional)" htmlFor={`${id}-note`}>
                            <textarea id={`${id}-note`} value={note} onChange={e => setNote(e.target.value)} maxLength={5000} rows={3} className={text} />
                        </Field>
                    </>
                )}
            </form>
        </Sheet>
    )
}

function Field({ label, htmlFor, children }: { label: string; htmlFor: string; children: ReactNode }) {
    return (
        <div className="flex flex-col gap-2 min-w-0">
            <label htmlFor={htmlFor} className={fieldLabelClass}>{label}</label>
            {children}
        </div>
    )
}
