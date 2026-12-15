import { T } from "gt-react";
import { ArrowUpIcon, PencilIcon, XIcon } from "lucide-react";
import type { ComponentProps, ReactNode } from "react";

import { Button } from "../ui/button";
import { Kbd, KbdGroup } from "../ui/kbd";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

type MessageActionButtonProps = Omit<
  ComponentProps<typeof Button>,
  "size" | "variant" | "children"
> & {
  readonly label: ReactNode;
};

// The span keeps the tooltip, and its reason, on a disabled button.
const tooltipAnchor = <span className="flex shrink-0" />;

/** Send now, Edit and Remove look the same on a queued message and on an unread steer. */
export function SendNowButton({
  label,
  shortcutKeyParts,
  ...props
}: MessageActionButtonProps & { readonly shortcutKeyParts?: ReadonlyArray<string> | null }) {
  return (
    <SharedTooltipTrigger render={tooltipAnchor} label={label}>
      <Button size="xs" variant="ghost-muted" {...props}>
        <ArrowUpIcon />
        <T>Send now</T>
        {shortcutKeyParts ? (
          <span aria-hidden className="inline-flex pointer-coarse:hidden">
            <KbdGroup>
              {shortcutKeyParts.map((part, index) => (
                <Kbd key={index === shortcutKeyParts.length - 1 ? "key" : part}>
                  {part === "Enter" ? "↵" : part}
                </Kbd>
              ))}
            </KbdGroup>
          </span>
        ) : null}
      </Button>
    </SharedTooltipTrigger>
  );
}

export function EditInComposerButton({ label, ...props }: MessageActionButtonProps) {
  return (
    <SharedTooltipTrigger render={tooltipAnchor} label={label}>
      <Button size="icon-xs" variant="ghost-muted" {...props}>
        <PencilIcon />
      </Button>
    </SharedTooltipTrigger>
  );
}

export function RemoveButton({ label, ...props }: MessageActionButtonProps) {
  return (
    <SharedTooltipTrigger render={tooltipAnchor} label={label}>
      <Button size="icon-xs" variant="ghost-muted" {...props}>
        <XIcon />
      </Button>
    </SharedTooltipTrigger>
  );
}
