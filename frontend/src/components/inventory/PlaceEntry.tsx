import { useEffect, useId, useRef, useState, type FormEvent } from "react"
import AreaInput from "@/components/tasks/AreaInput"
import Button from "@/components/ui/Button"
import { inputClass } from "@/lib/uiClasses"

/** Where a thing just added is. Enter on nothing, or Escape, leaves it unsaid. */
export default function PlaceEntry({ suggestions, onSave, onSkip, className = "" }: {
    suggestions: string[]
    onSave: (location: string) => void
    onSkip: () => void
    className?: string
}) {
    const id = useId()
    const form = useRef<HTMLFormElement>(null)
    const [text, setText] = useState("")
    useEffect(() => { form.current?.querySelector("input")?.focus() }, [])

    function submit(e: FormEvent) {
        e.preventDefault()
        e.stopPropagation()
        if (text.trim()) onSave(text.trim())
        else onSkip()
    }

    return (
        <form ref={form} noValidate onSubmit={submit} className={`flex items-center gap-2 ${className}`}
            onKeyDown={e => { if (e.key === "Escape") onSkip() }}>
            <label htmlFor={id} className="sr-only">Where it is</label>
            <div className="flex-1 min-w-0">
                <AreaInput id={id} value={text} onChange={setText} suggestions={suggestions} placeholder="Where is it?" className={`${inputClass} w-full`} />
            </div>
            <Button type="submit" disabled={!text.trim()}>Save</Button>
            <Button variant="text" className="px-2" onClick={onSkip}>Skip</Button>
        </form>
    )
}
