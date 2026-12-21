import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { msg, T, useMessages } from "gt-react";
import { LinkIcon, MoreHorizontalIcon } from "lucide-react";
import { useState, type MouseEvent, type ReactNode } from "react";

import { toastManager } from "~/components/ui/toast";
import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { cn } from "~/lib/utils";

import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";

export function useLinkedItemRowMenu() {
  const [open, setOpen] = useState(false);
  const [position, setPosition] = useState<{ x: number; y: number } | null>(null);
  return {
    open,
    position,
    onContextMenu: (event: MouseEvent<HTMLElement>) => {
      event.preventDefault();
      event.stopPropagation();
      setPosition({ x: event.clientX, y: event.clientY });
      setOpen(true);
    },
    onOpenChange: (next: boolean) => {
      setOpen(next);
      if (!next) setPosition(null);
    },
  };
}

/** The hover ⋯ button and right-click menu of a Linked items row (`group/pr-row`). */
export function LinkedItemRowMenu({
  menu,
  label,
  className,
  children,
}: {
  menu: ReturnType<typeof useLinkedItemRowMenu>;
  label: string;
  className?: string;
  children: ReactNode;
}) {
  const { position } = menu;
  return (
    <span
      className={cn(
        "absolute right-0 bottom-0.5 flex items-center rounded-r-md bg-background pr-1 pl-5",
        "[mask-image:linear-gradient(to_right,transparent,black_1rem)]",
        // Hidden controls would intercept link taps on touch screens.
        "pointer-events-none opacity-0 group-hover/pr-row:pointer-events-auto group-hover/pr-row:opacity-100",
        "has-[[data-popup-open]]:pointer-events-auto has-[[data-popup-open]]:opacity-100",
        "has-[:focus-visible]:pointer-events-auto has-[:focus-visible]:opacity-100",
        className,
      )}
    >
      <span aria-hidden className="absolute inset-0 bg-accent/60" />
      <Menu open={menu.open} onOpenChange={menu.onOpenChange}>
        <MenuTrigger
          render={
            <Button variant="ghost" size="icon-micro" aria-label={label}>
              <MoreHorizontalIcon className="size-3.5" />
            </Button>
          }
        />
        <MenuPopup
          anchor={
            position
              ? { getBoundingClientRect: () => new DOMRect(position.x, position.y, 0, 0) }
              : undefined
          }
          align={position ? "start" : "end"}
          side="bottom"
          sideOffset={position ? 0 : 4}
        >
          {children}
        </MenuPopup>
      </Menu>
    </span>
  );
}

export function CopyLinkMenuItem({ url }: { url: string }) {
  const m = useMessages();
  const { copyToClipboard } = useCopyToClipboard({
    target: {
      target: "link",
      unavailableMessage: msg("Clipboard API is unavailable while copying link."),
      failureMessage: msg("Failed to copy link to the clipboard."),
    },
    onError: (error) =>
      toastManager.add({
        type: "error",
        title: thrownErrorMessage(error, m) ?? error.message,
      }),
  });
  return (
    <MenuItem onClick={() => copyToClipboard(url, undefined)}>
      <LinkIcon className="size-3.5" />
      <T>Copy link</T>
    </MenuItem>
  );
}
