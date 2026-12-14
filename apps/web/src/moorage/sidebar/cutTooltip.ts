import { useSharedTooltip } from "~/components/ui/shared-tooltip";

/** Whether the part marked `data-cut-name` shows less than its whole text. */
function isCut(control: HTMLElement) {
  const name = control.querySelector("[data-cut-name]");
  return name !== null && name.scrollWidth > name.clientWidth;
}

/**
 * T3 Code's shared tooltip for a control whose name may be cut with an ellipsis, or hidden with
 * `sr-only`. It stays away while the whole name can be read.
 */
export function useCutTooltip(
  name: string,
  side: "top" | "bottom" | "right" = "top",
): Partial<NonNullable<ReturnType<typeof useSharedTooltip>>> {
  const tooltip = useSharedTooltip({ render: () => name, contentKey: name, side });
  if (tooltip === null) return {};
  return {
    ...tooltip,
    onPointerEnter: (event) => {
      if (isCut(event.currentTarget)) tooltip.onPointerEnter(event);
    },
    onFocus: (event) => {
      if (isCut(event.currentTarget)) tooltip.onFocus(event);
    },
  };
}
