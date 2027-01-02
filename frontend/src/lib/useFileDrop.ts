import { useEffect, useRef, useState, type RefObject } from "react"

const holdsFiles = (e: DragEvent) => !!e.dataTransfer && Array.from(e.dataTransfer.types).includes("Files")

/**
 * Takes dropped files, and is true while they're over where they can be dropped.
 * With `null` it does nothing.
 *
 * Without `area` it takes drops anywhere in the window, except while a dialog is
 * open: what that covers can't be what was meant. With `area` it takes drops on
 * the panel or sheet around that element, ahead of the window's.
 */
export function useFileDrop(onFiles: ((files: File[]) => void) | null, area?: RefObject<HTMLElement | null>): boolean {
    const [over, setOver] = useState(false)
    const take = useRef(onFiles)
    useEffect(() => { take.current = onFiles })
    const listening = !!onFiles

    useEffect(() => {
        if (!listening) return
        let left: ReturnType<typeof setTimeout> | undefined
        // A sheet's backdrop counts as the sheet: a drop that misses mustn't open the file over the app.
        const outside = (e: DragEvent) => {
            const own = area?.current
            if (!area) return false
            const box = own?.closest("[role=dialog]")?.parentElement ?? own?.closest("aside") ?? own
            return !(e.target instanceof Node && box?.contains(e.target))
        }
        const blocked = () => !area && document.querySelector("[aria-modal=true]") !== null
        const drag = (e: DragEvent) => {
            if (!holdsFiles(e) || outside(e)) return
            // Without this the browser opens the file over the app.
            e.preventDefault()
            if (area) e.stopPropagation()
            if (blocked()) { e.dataTransfer!.dropEffect = "none"; return }
            setOver(true)
            // dragover repeats while the files are over, so silence means they left.
            clearTimeout(left)
            left = setTimeout(() => setOver(false), 200)
        }
        const drop = (e: DragEvent) => {
            if (!holdsFiles(e) || outside(e)) return
            e.preventDefault()
            if (area) e.stopPropagation()
            clearTimeout(left)
            setOver(false)
            if (!blocked()) take.current?.([...e.dataTransfer!.files])
        }
        const capture = !!area
        window.addEventListener("dragenter", drag, capture)
        window.addEventListener("dragover", drag, capture)
        window.addEventListener("drop", drop, capture)
        return () => {
            clearTimeout(left)
            setOver(false)
            window.removeEventListener("dragenter", drag, capture)
            window.removeEventListener("dragover", drag, capture)
            window.removeEventListener("drop", drop, capture)
        }
    }, [listening, area])

    return over
}
