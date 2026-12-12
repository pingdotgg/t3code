import { useGT } from "gt-react";
import { ChevronDownIcon, ChevronUpIcon } from "lucide-react";
import { useId, useState, type ReactNode } from "react";

import { ComposerBanner } from "./ComposerBanner";

export function ComposerBannerDrawer({
  children,
  alertText,
}: {
  children: ReactNode;
  alertText: string;
}) {
  const gt = useGT();
  const id = useId();
  const [expanded, setExpanded] = useState(false);
  const Chevron = expanded ? ChevronDownIcon : ChevronUpIcon;

  return (
    <ComposerBanner.Attachment className="group/banner relative [--drawer-peek:calc(7px+1rem+1px)]">
      <span className="sr-only" role="alert">
        {expanded ? null : alertText}
      </span>
      <button
        data-chat-composer-collapsed-controls="true"
        type="button"
        aria-label={expanded ? gt`Hide details` : gt`Show details`}
        aria-expanded={expanded}
        aria-controls={id}
        onClick={() => setExpanded(!expanded)}
        className={`absolute left-1/2 z-10 flex w-16 -translate-x-1/2 cursor-pointer justify-center rounded-full text-muted-foreground opacity-0 group-hover/banner:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100 transition-opacity focus-visible:outline-ring motion-reduce:transition-none ${expanded ? "-top-5 h-7 items-start pt-1" : "bottom-[calc(1rem+1px)] h-6 items-end"}`}
      >
        <span className="flex h-3.5 w-11 items-center justify-center rounded-full border border-border bg-card">
          <Chevron className="size-3" />
        </span>
      </button>
      <div
        id={id}
        inert={!expanded}
        aria-hidden={!expanded}
        className={`grid transition-[grid-template-rows] duration-250 ease-in-out motion-reduce:transition-none ${expanded ? "grid-rows-[minmax(var(--drawer-peek),1fr)]" : "grid-rows-[minmax(var(--drawer-peek),0fr)]"}`}
      >
        <div
          className={`min-h-0 overflow-clip [&_[data-slot=composer-banner]>*]:transition-opacity [&_[data-slot=composer-banner]>*]:duration-100 motion-reduce:[&_[data-slot=composer-banner]>*]:transition-none ${expanded ? "" : "[&_[data-slot=composer-banner]]:before:bg-[var(--composer-drawer-peek,color-mix(in_srgb,var(--chat-composer-glass-surface,var(--card)),var(--foreground)_5%))]! [&_[data-slot=composer-banner]]:before:bg-none! [&_[data-slot=composer-banner]>*]:opacity-0 [&_[data-slot=composer-banner]>*]:delay-150"}`}
        >
          <ComposerBanner.Column>{children}</ComposerBanner.Column>
        </div>
      </div>
    </ComposerBanner.Attachment>
  );
}
