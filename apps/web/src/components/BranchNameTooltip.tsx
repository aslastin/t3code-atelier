import { useRef, useState, type ReactElement, type ReactNode } from "react";

import { Tooltip, TooltipPopup, TooltipTrigger } from "./ui/tooltip";

// A middle-truncated name marks its cut head with data-overflow; an end-truncated one overflows.
function isCut(element: HTMLElement | null) {
  if (element === null) return false;
  return [element, ...element.querySelectorAll<HTMLElement>("*")].some(
    (node) => node.hasAttribute("data-overflow") || node.scrollWidth > node.clientWidth,
  );
}

/**
 * Atelier fork: a ref picker row's full text on hover, only when the row cuts it. Long remote
 * names, such as a VCS plugin's fetched branches, otherwise read alike.
 */
export function BranchNameTooltip({ name, children }: { name: ReactNode; children: ReactElement }) {
  // Typed as Base UI's default button; `render` puts the row's own element there.
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  return (
    <Tooltip open={open} onOpenChange={(next) => setOpen(next && isCut(triggerRef.current))}>
      <TooltipTrigger ref={triggerRef} render={children} />
      <TooltipPopup side="top" className="max-w-96 break-all whitespace-normal">
        {name}
      </TooltipPopup>
    </Tooltip>
  );
}
