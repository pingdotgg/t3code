import type { DesktopPopoutWindowKind } from "@t3tools/contracts";
import { useGT } from "gt-react";
import {
  ArrowDownLeftIcon,
  ArrowUpRightIcon,
  PanelBottomIcon,
  PanelRightIcon,
  PinIcon,
  PinOffIcon,
} from "lucide-react";
import { useEffect } from "react";

import { Button } from "~/components/ui/button";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { Toggle } from "~/components/ui/toggle";
import { isElectron } from "~/env";

import { setPopoutWindowTitle } from "./popoutWindows";

export function PopoutWindowHeader(props: {
  readonly kind: DesktopPopoutWindowKind;
  readonly title: string;
  readonly pinned: boolean;
  readonly dockShortcutLabel: string | null;
  readonly onTogglePin: () => void;
  readonly onDockBack: () => void;
}) {
  const { kind, title, pinned, dockShortcutLabel, onTogglePin, onDockBack } = props;
  const gt = useGT();
  const kindLabel = kind === "right-panel" ? gt("Right panel") : gt("Terminal");
  const windowTitle = title.trim().length > 0 ? `${title} · ${kindLabel}` : kindLabel;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- updates the standalone child window document title to reflect the active or pinned context
  useEffect(() => {
    setPopoutWindowTitle(kind, windowTitle);
  }, [kind, windowTitle]);

  const pinLabel = pinned ? gt("Unpin from current context") : gt("Pin to current context");
  const dockBaseLabel = gt("Dock back to main window");
  const dockTooltip = dockShortcutLabel
    ? gt("Dock back to main window ({shortcut})", { shortcut: dockShortcutLabel })
    : dockBaseLabel;
  const WindowIcon = kind === "right-panel" ? PanelRightIcon : PanelBottomIcon;

  return (
    <header
      className="flex h-9 shrink-0 select-none items-center gap-1.5 border-b border-border bg-background px-2.5"
      data-popout-window-header={kind}
    >
      <WindowIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
      <span
        className="min-w-0 flex-1 truncate text-xs font-medium text-foreground"
        data-popout-context-title
      >
        {title || kindLabel}
      </span>
      {pinned ? (
        <span className="shrink-0 rounded bg-accent px-1.5 py-0.5 text-2xs font-medium text-accent-foreground">
          {gt("Pinned")}
        </span>
      ) : null}
      <SharedTooltipTrigger
        render={<span className="inline-flex shrink-0" />}
        label={pinLabel}
        side="bottom"
      >
        <Toggle
          size="sm"
          variant="ghost"
          pressed={pinned}
          onPressedChange={onTogglePin}
          aria-label={pinLabel}
          data-popout-pin-toggle
        >
          {pinned ? <PinOffIcon className="size-3.5" /> : <PinIcon className="size-3.5" />}
        </Toggle>
      </SharedTooltipTrigger>
      <SharedTooltipTrigger
        render={<span className="inline-flex shrink-0" />}
        label={dockTooltip}
        side="bottom"
      >
        <Button
          size="icon-xs"
          variant="ghost"
          onClick={onDockBack}
          aria-label={dockBaseLabel}
          data-popout-dock-back
        >
          <ArrowDownLeftIcon className="size-3.5" />
        </Button>
      </SharedTooltipTrigger>
    </header>
  );
}

export function PopoutTriggerButton(props: {
  readonly kind: DesktopPopoutWindowKind;
  readonly shortcutLabel: string | null;
  readonly onPopOut: () => void;
  readonly compact?: boolean;
}) {
  const { kind, shortcutLabel, onPopOut, compact = false } = props;
  const gt = useGT();
  if (!isElectron) return null;
  const baseLabel = gt("Pop out to new window");
  const tooltipLabel = shortcutLabel
    ? gt("Pop out to new window ({shortcut})", { shortcut: shortcutLabel })
    : baseLabel;

  if (compact) {
    return (
      <SharedTooltipTrigger
        render={<span className="inline-flex h-full shrink-0 items-center" />}
        label={tooltipLabel}
        side="bottom"
      >
        <button
          type="button"
          className="inline-flex h-full items-center p-1 text-foreground/90 transition-colors hover:bg-accent"
          onClick={onPopOut}
          aria-label={baseLabel}
          data-popout-trigger={kind}
        >
          <ArrowUpRightIcon className="size-3.25" />
        </button>
      </SharedTooltipTrigger>
    );
  }

  return (
    <SharedTooltipTrigger
      render={<span className="inline-flex shrink-0 [-webkit-app-region:no-drag]" />}
      label={tooltipLabel}
      side="bottom"
    >
      <Button
        size="icon-xs"
        variant="ghost-muted"
        onClick={onPopOut}
        aria-label={baseLabel}
        data-popout-trigger={kind}
      >
        <ArrowUpRightIcon className="size-3.5" />
      </Button>
    </SharedTooltipTrigger>
  );
}
