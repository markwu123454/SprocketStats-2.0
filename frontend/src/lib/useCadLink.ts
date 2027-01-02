import { useState } from "react"
import { useSearchParams } from "react-router-dom"

/** The SolidWorks pairing code in `/settings?cad=<code>`, held so the answer
 *  stays up after the code leaves the address. */
export function useCadLink() {
    const [params, setParams] = useSearchParams()
    const linked = params.get("cad")
    const [code, setCode] = useState(linked)
    const [seen, setSeen] = useState(linked)
    const [connections, setConnections] = useState(0)
    // A code that arrives while the page is open. Compared with the last one
    // seen, not the one shown: the address can lag behind a dismissal.
    if (linked !== seen) {
        setSeen(linked)
        if (linked) setCode(linked)
    }

    const dropFromAddress = () => setParams(previous => {
        const next = new URLSearchParams(previous)
        next.delete("cad")
        return next
    }, { replace: true })

    return {
        code,
        /** How many computers were connected from this page; the list refreshes on each. */
        connections,
        dismiss: () => { setCode(null); dropFromAddress() },
        connected: () => { setConnections(n => n + 1); dropFromAddress() },
    }
}
