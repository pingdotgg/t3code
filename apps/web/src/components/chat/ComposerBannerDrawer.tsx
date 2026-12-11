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
    <ComposerBanner.Attachment className="group/banner relative [--drawer-peek:calc(1.25rem+1rem+1px)]">
      <span className="sr-only" role="alert">
        {expanded ? null : alertText}
      </span>
      {!expanded && (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 overflow-hidden before:absolute before:inset-x-4 before:inset-y-0 before:rounded-t-xl before:bg-neutral-200 after:absolute after:inset-x-0 after:top-2 after:bottom-0 after:rounded-t-xl after:bg-neutral-300 dark:before:bg-[#292929] dark:after:bg-[#363636]"
        />
      )}
      <button
        data-chat-composer-collapsed-controls="true"
        type="button"
        aria-label={expanded ? gt`Hide details` : gt`Show details`}
        aria-expanded={expanded}
        aria-controls={id}
        onClick={() => setExpanded(!expanded)}
        className={`absolute left-1/2 z-10 flex w-16 -translate-x-1/2 cursor-pointer justify-center rounded-full ${expanded ? "-top-5 h-7 items-start pt-1" : "top-0 h-5 items-center"} text-muted-foreground opacity-0 transition-opacity group-hover/banner:opacity-100 focus-visible:opacity-100 focus-visible:outline-ring motion-reduce:transition-none [@media(hover:none)]:opacity-100`}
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
          className={`min-h-0 overflow-clip [&_[data-slot=composer-banner]>*]:transition-opacity [&_[data-slot=composer-banner]>*]:duration-100 motion-reduce:[&_[data-slot=composer-banner]>*]:transition-none ${expanded ? "" : "invisible"}`}
        >
          <ComposerBanner.Column>{children}</ComposerBanner.Column>
        </div>
      </div>
    </ComposerBanner.Attachment>
  );
}
