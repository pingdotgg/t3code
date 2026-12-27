import { X } from "lucide-react";
import type { ReactNode } from "react";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";

interface PanelTabCloseButtonProps {
  children: ReactNode;
  label: string;
  onClick: () => void;
  tooltip?: string;
}

export function PanelTabCloseButton({
  children,
  label,
  onClick,
  tooltip,
}: PanelTabCloseButtonProps) {
  const button = (
    <button
      type="button"
      className="pointer-events-none absolute end-1 flex size-4 cursor-pointer items-center justify-center rounded-full opacity-0 hover:bg-muted light:hover:bg-foreground/10 group-hover/tab:pointer-events-auto group-hover/tab:opacity-100 focus-visible:opacity-100 pointer-coarse:pointer-events-auto pointer-coarse:opacity-100"
      data-tab-close=""
      aria-label={label}
      onPointerDown={(event) => event.stopPropagation()}
      onClick={onClick}
    >
      <X className="size-3" />
    </button>
  );

  return (
    <>
      <span
        aria-hidden="true"
        className="pointer-events-none relative order-first flex size-4 shrink-0 items-center justify-center"
      >
        <span className="relative flex size-3 items-center justify-center">{children}</span>
      </span>
      {tooltip ? <SharedTooltipTrigger render={button} label={tooltip} /> : button}
    </>
  );
}
