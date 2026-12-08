import { Link, useLocation, useNavigate, useResolvedPath, type LinkProps } from "react-router-dom"
import { slideTo, type SlideDirection } from "@/lib/pageTransition"

/**
 * A Link whose page slides in on phones: from the right for "forward", from the
 * left for "back" (lib/pageTransition.ts). A modified click (new tab, etc.) or a
 * link to the page already open behaves like a plain Link.
 */
export default function SlideLink({ direction = "forward", onClick, ...props }: LinkProps & { direction?: SlideDirection }) {
    const navigate = useNavigate()
    const { pathname } = useLocation()
    const target = useResolvedPath(props.to)

    return (
        <Link
            {...props}
            onClick={e => {
                onClick?.(e)
                if (
                    e.defaultPrevented || e.button !== 0 || e.metaKey || e.altKey || e.ctrlKey || e.shiftKey
                    || (props.target && props.target !== "_self")
                    || target.pathname === pathname
                ) return
                e.preventDefault()
                slideTo(navigate, props.to, direction, { replace: props.replace, state: props.state })
            }}
        />
    )
}
