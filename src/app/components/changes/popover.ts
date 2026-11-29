import { useEffect, useRef, useState } from 'react';

const POPOVER_WIDTH = 440;
const POPOVER_HEIGHT = 420;
const GAP = 6;
const EDGE = 8;

export type Placement = { left: number; width: number; maxHeight: number } & ({ top: number } | { bottom: number });

/** Below the badge when it fits, else on whichever side has more room; clamped to the viewport. */
function placeBeside(badge: DOMRect): Placement {
  const width = Math.min(POPOVER_WIDTH, window.innerWidth - 2 * EDGE);
  const left = Math.max(EDGE, Math.min(badge.left, window.innerWidth - width - EDGE));
  const below = window.innerHeight - badge.bottom - GAP - EDGE;
  const above = badge.top - GAP - EDGE;
  if (below >= POPOVER_HEIGHT || below >= above) return { left, width, maxHeight: Math.min(POPOVER_HEIGHT, below), top: badge.bottom + GAP };
  return { left, width, maxHeight: Math.min(POPOVER_HEIGHT, above), bottom: window.innerHeight - badge.top + GAP };
}

/** A popover fixed to the viewport beside its trigger: an entity modal clips anything absolute that crosses its edge.
 *  `onEscape` returns true when it used the key (a composer closing) so the popover stays open. */
export function useFixedPopover(onEscape: () => boolean = () => false) {
  const [placement, setPlacement] = useState<Placement | null>(null);
  const rootRef = useRef<HTMLSpanElement>(null);
  const escapeRef = useRef(onEscape);
  escapeRef.current = onEscape;
  const open = placement !== null;

  useEffect(() => {
    if (!open) return;
    function onPointerDown(e: PointerEvent) {
      if (e.target instanceof Node && rootRef.current?.contains(e.target)) return;
      setPlacement(null);
    }
    // The popover is fixed to the viewport, so a scroll behind it moves it with its trigger, and closes it once the trigger leaves the window.
    function onScroll(e: Event) {
      const root = rootRef.current;
      if (!root || (e.target instanceof Node && root.contains(e.target))) return;
      const trigger = root.getBoundingClientRect();
      setPlacement(trigger.bottom < 0 || trigger.top > window.innerHeight ? null : placeBeside(trigger));
    }
    // Capture phase, so Escape closes the popover before the entity modal's own Escape handler sees it.
    function onKeyDown(e: KeyboardEvent) {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      if (!escapeRef.current()) setPlacement(null);
    }
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('scroll', onScroll, true);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('scroll', onScroll, true);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [open]);

  return {
    placement,
    rootRef,
    toggle: (trigger: HTMLElement) => setPlacement(open ? null : placeBeside(trigger.getBoundingClientRect())),
    close: () => setPlacement(null),
  };
}
