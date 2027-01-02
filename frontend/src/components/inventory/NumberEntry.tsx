import { useState, type FormEvent } from "react"
import Button from "@/components/ui/Button"
import { MAX_QUANTITY } from "@/lib/inventoryApi"
import { inputClass } from "@/lib/uiClasses"

/** One whole number, asked for in place. Enter saves and Escape leaves it. */
export default function NumberEntry({ label, initial = "", onSave, onCancel, className = "" }: {
    label: string
    initial?: string
    onSave: (value: number) => void
    onCancel: () => void
    className?: string
}) {
    const [text, setText] = useState(initial)
    const value = Number(text)
    const valid = text.trim() !== "" && Number.isInteger(value) && value >= 0 && value <= MAX_QUANTITY

    function submit(e: FormEvent) {
        e.preventDefault()
        e.stopPropagation()
        if (valid) onSave(value)
    }

    return (
        <form noValidate onSubmit={submit} className={`flex items-center gap-2 ${className}`}
            onKeyDown={e => {
                if (e.key !== "Escape") return
                // Only this closes, not the sheet around it.
                e.stopPropagation()
                onCancel()
            }}>
            <input type="number" inputMode="numeric" min={0} max={MAX_QUANTITY} value={text} onChange={e => setText(e.target.value)}
                aria-label={label} placeholder="How many?" autoFocus onFocus={e => e.target.select()} enterKeyHint="done"
                className={`${inputClass} flex-1 min-w-0 w-full`} />
            <Button type="submit" disabled={!valid}>Save</Button>
            <Button variant="text" className="px-2" onClick={onCancel}>Cancel</Button>
        </form>
    )
}
