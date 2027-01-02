import { useEffect, useState } from "react"

export function useWindowWidth(): number {
    const [width, setWidth] = useState(() => window.innerWidth)
    useEffect(() => {
        const onResize = () => setWidth(window.innerWidth)
        window.addEventListener("resize", onResize)
        return () => window.removeEventListener("resize", onResize)
    }, [])
    return width
}

/** Boards and lists show details beside themselves from this width; narrower, in a sheet over them. */
export const SIDE_PANEL_MIN = 1280
