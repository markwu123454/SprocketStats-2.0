import { useEffect, useRef, useState } from "react"
import { isNamed, matchDrawing, numberFrom } from "@/lib/drawingNames"
import type { Part } from "@/lib/partsApi"
import { failMessage } from "@/lib/taskFormat"
import type { PartBoard } from "@/lib/usePartBoard"
import { addUploads, fileProblem, usePartsConfig, useUploads, type UploadItem } from "@/lib/usePartUploads"

interface Group {
    files: File[]
    part: Part | null
    name: string
}

/** One entry per part the files are for; files that differ only in type or revision are one part. */
export function groupDrawings(files: File[], onTask: Part[], all: Part[]): { groups: Group[]; unclear: string[] } {
    const groups = new Map<string, Group>()
    const unclear: string[] = []
    for (const file of files) {
        const among = (parts: Part[], whole: boolean) => matchDrawing(file.name, parts, whole).part
        // The whole name before one without its revision, and each time this
        // task's own parts first: another of the same name may be elsewhere.
        const part = among(onTask, true) ?? among(all, true) ?? among(onTask, false) ?? among(all, false)
        if (!part && isNamed(file.name, all)) { unclear.push(file.name); continue }
        const name = part?.name ?? matchDrawing(file.name, []).name
        const key = part?.id ?? `new ${name.toLowerCase()}`
        const group = groups.get(key)
        if (group) group.files.push(file)
        else groups.set(key, { files: [file], part, name })
    }
    return { groups: [...groups.values()], unclear }
}

/**
 * Drawings given to a task: each goes to the part its name says, which is linked
 * if it wasn't, or to a new part of that name. Nothing is asked.
 */
export function useTaskDrawings({ board, taskTitle, onTask, link, make, onError }: {
    board: PartBoard
    taskTitle: string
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
    // Made here, until the board lists them: the next lot may start before it does.
    const made = useRef<Part[]>([])
    useEffect(() => {
        now.current = { board, onTask }
        made.current = made.current.filter(m => !board.find(m.id))
    })
    // Kept until the last waiting lot is done, so one lot's problems don't replace another's.
    const problems = useRef<string[]>([])
    const waiting = useRef(0)
    // Where files went from here: one that couldn't be linked still shows its upload.
    const [sentTo, setSentTo] = useState<string[]>([])
    const ids = new Set([...onTask?.map(p => p.id) ?? [], ...sentTo])
    const uploads = useUploads().filter(u => u.partId && ids.has(u.partId) && u.state !== "done")
    // Names can't be matched until both lists are in.
    const ready = !!config?.uploads_enabled && !board.offline && board.canEdit && board.answered && !board.loadError && onTask !== null

    async function run(files: File[], maxBytes: number) {
        const say = (problem: string) => { problems.current.push(problem) }
        const good = files.filter(file => {
            const problem = fileProblem(file, maxBytes)
            if (problem) say(`${file.name}: ${problem}`)
            return !problem
        })
        const all = [...now.current.board.parts, ...made.current.filter(m => !now.current.board.find(m.id))]
        const { groups, unclear } = groupDrawings(good, now.current.onTask ?? [], all)
        unclear.forEach(name => say(`${name}: more than one part has that name. Add it from the right part.`))
        for (const group of groups) {
            let part = group.part
            try {
                if (!part) {
                    part = await make(group.name, numberFrom(group.name))
                    made.current.push(part)
                }
            } catch (err) {
                say(`${group.name}: ${failMessage(err, "couldn't make the part.")}`)
                // Most likely someone else just made it: then the next try finds it.
                if ((err as { status?: number }).status === 409) void now.current.board.refreshSilently()
                continue
            }
            const target = part
            setSentTo(list => list.includes(target.id) ? list : [...list, target.id])
            addUploads(group.files.map(file => ({ file, partId: target.id })), maxBytes)
            if (now.current.onTask?.some(p => p.id === target.id)) continue
            // The drawing is on its way either way.
            await link(target).catch(err => { say(`${target.name}: ${failMessage(err, `couldn't link it to "${taskTitle}".`)}`) })
        }
        if (problems.current.length) onError(problems.current.join(" "))
    }

    const take = (files: File[]) => {
        if (waiting.current++ === 0) {
            problems.current = []
            onError(null)
        }
        setWorking(waiting.current)
        queue.current = queue.current.then(() => run(files, config!.max_file_bytes)).finally(() => setWorking(--waiting.current))
    }
    return { take: ready ? take : null, working: working > 0, uploads }
}
