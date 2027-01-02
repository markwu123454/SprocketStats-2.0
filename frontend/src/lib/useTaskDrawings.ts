import { useEffect, useRef, useState } from "react"
import { isNamed, matchDrawing, numberFrom, stemOf } from "@/lib/drawingNames"
import type { Part } from "@/lib/partsApi"
import { failMessage } from "@/lib/taskFormat"
import type { PartBoard } from "@/lib/usePartBoard"
import { addUploads, fileProblem, usePartsConfig, useUploads, type UploadItem } from "@/lib/usePartUploads"

interface Group {
    files: File[]
    part: Part | null
    name: string
}

/** One entry per part the files are for; files that differ only in type are one part. */
export function groupDrawings(files: File[], onTask: Part[], all: Part[]): { groups: Group[]; unclear: string[] } {
    const groups = new Map<string, Group>()
    const unclear: string[] = []
    const fresh: { file: File; name: string }[] = []
    const add = (key: string, file: File, part: Part | null, name: string) => {
        const group = groups.get(key)
        if (group) group.files.push(file)
        else groups.set(key, { files: [file], part, name })
    }
    for (const file of files) {
        // This task's own parts first: another of the same name may be elsewhere.
        const part = matchDrawing(file.name, onTask).part ?? matchDrawing(file.name, all).part
        if (part) add(part.id, file, part, part.name)
        else if (isNamed(file.name, all)) unclear.push(file.name)
        else fresh.push({ file, name: matchDrawing(file.name, []).name })
    }
    for (const { file, name } of fresh) {
        // "Bracket_L" and "Bracket_R" are two parts: then each keeps its whole name.
        const stem = stemOf(file.name)
        const shared = fresh.some(f => f.name.toLowerCase() === name.toLowerCase() && stemOf(f.file.name).toLowerCase() !== stem.toLowerCase())
        const full = shared ? stem : name
        add(`new ${full.toLowerCase()}`, file, null, full)
    }
    return { groups: [...groups.values()], unclear }
}

/**
 * Drawings given to a task: each goes to the part its name says, which is linked
 * if it wasn't, or to a new part of that name. Nothing is asked.
 */
export function useTaskDrawings({ board, onTask, link, make, onError }: {
    board: PartBoard
    /** The parts on the task, or null while they load. */
    onTask: Part[] | null
    link: (part: Part) => Promise<void>
    /** Makes a part, before it is linked. */
    make: (name: string, partNumber: string | null) => Promise<Part>
    onError: (message: string | null) => void
}): { take: ((files: File[]) => void) | null; working: boolean; uploads: UploadItem[] } {
    const config = usePartsConfig()
    const [working, setWorking] = useState(0)
    // One lot after another, so two with the same new name make one part.
    const queue = useRef<Promise<void>>(Promise.resolve())
    const now = useRef({ board, onTask })
    useEffect(() => { now.current = { board, onTask } })
    // Made here, which the board may not list yet when the next lot starts.
    const made = useRef<Part[]>([])
    const ids = new Set(onTask?.map(p => p.id))
    const uploads = useUploads().filter(u => u.partId && ids.has(u.partId) && u.state !== "done")
    // Names can't be matched until both lists are in.
    const ready = !!config?.uploads_enabled && !board.offline && board.canEdit && board.answered && onTask !== null

    async function run(files: File[], maxBytes: number) {
        const problems: string[] = []
        const good = files.filter(file => {
            const problem = fileProblem(file, maxBytes)
            if (problem) problems.push(`${file.name}: ${problem}`)
            return !problem
        })
        const all = [...now.current.board.parts, ...made.current.filter(m => !now.current.board.find(m.id))]
        const { groups, unclear } = groupDrawings(good, now.current.onTask ?? [], all)
        unclear.forEach(name => problems.push(`${name}: more than one part has that name. Add it from the right part.`))
        for (const group of groups) {
            let part = group.part
            try {
                if (!part) {
                    part = await make(group.name, numberFrom(group.name))
                    made.current.push(part)
                }
            } catch (err) {
                problems.push(`${group.name}: ${failMessage(err, "couldn't make the part.")}`)
                continue
            }
            const target = part
            addUploads(group.files.map(file => ({ file, partId: target.id })), maxBytes)
            if (now.current.onTask?.some(p => p.id === target.id)) continue
            // The drawing is on its way either way.
            await link(target).catch(err => { problems.push(`${target.name}: ${failMessage(err, "couldn't link it to this task.")}`) })
        }
        if (problems.length) onError(problems.join(" "))
    }

    const take = (files: File[]) => {
        onError(null)
        setWorking(n => n + 1)
        queue.current = queue.current.then(() => run(files, config!.max_file_bytes)).finally(() => setWorking(n => n - 1))
    }
    return { take: ready ? take : null, working: working > 0, uploads }
}
