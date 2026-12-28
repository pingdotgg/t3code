import { Autocomplete } from "@base-ui/react/autocomplete";
import { Dialog } from "@base-ui/react/dialog";
import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import {
  ArrowDownIcon,
  ArrowUpIcon,
  Building2Icon,
  CheckIcon,
  CornerDownLeftIcon,
  ExternalLinkIcon,
  LogOutIcon,
  type LucideIcon,
  SearchIcon,
} from "lucide-react";
import { useEffect, useState } from "react";

import { useAdmin, useOrgFilter } from "../lib/admin";
import { authClient, authProblem } from "../lib/auth";
import { orgsQuery } from "../lib/queries";
import { isPaletteShortcut } from "../lib/shortcuts";
import { setTheme, useTheme } from "../lib/theme";
import { cn } from "../lib/utils";
import { usePages } from "./navigation";
import { THEMES } from "./ThemeToggle";
import { DIALOG_BACKDROP, DIALOG_SURFACE } from "./ui/dialog-styles";
import { Kbd, KbdGroup } from "./ui/kbd";
import { toast } from "./ui/toast";

interface Command {
  readonly id: string;
  readonly title: string;
  readonly subtitle?: string;
  readonly keywords?: string;
  readonly icon: LucideIcon;
  /** Set on a choice that can be the one in effect. */
  readonly current?: boolean;
  readonly run: () => void;
}

interface CommandGroup {
  readonly label: string;
  readonly items: ReadonlyArray<Command>;
}

/** Every word typed has to appear somewhere, in any order. */
export const matchesCommand = (
  { title, subtitle = "", keywords = "" }: Pick<Command, "title" | "subtitle" | "keywords">,
  query: string,
) => {
  const text = `${title} ${subtitle} ${keywords}`.toLowerCase();
  return query
    .toLowerCase()
    .split(/\s+/u)
    .every((word) => text.includes(word));
};

const signOut = async () => {
  if (await authProblem(authClient.signOut())) toast.error("Could not sign out. Try again.");
};

function useCommandGroups(): ReadonlyArray<CommandGroup> {
  const { isSuperadmin } = useAdmin();
  const [orgId, setOrgId] = useOrgFilter();
  const { data: orgs } = useQuery(orgsQuery);
  const navigate = useNavigate();
  const theme = useTheme();
  const pages = usePages();
  const webUrl = import.meta.env.VITE_CABRICODE_WEB_URL;

  const scopes: ReadonlyArray<Command> = [
    ...(isSuperadmin
      ? [
          {
            id: "org:",
            title: "All organizations",
            icon: Building2Icon,
            current: orgId === undefined,
            run: () => setOrgId(undefined),
          },
        ]
      : []),
    ...(orgs ?? []).map(({ id, name, slug }) => ({
      id: `org:${id}`,
      title: name,
      subtitle: slug,
      icon: Building2Icon,
      current: id === orgId,
      run: () => setOrgId(id),
    })),
  ];
  return [
    {
      label: "Navigation",
      items: pages.map(({ to, label, icon, keywords }) => ({
        id: to,
        title: label,
        keywords,
        icon,
        run: () => void navigate({ to }),
      })),
    },
    ...(scopes.length > 0 ? [{ label: "Organization scope", items: scopes }] : []),
    {
      label: "Appearance",
      items: THEMES.map(({ value, name, icon }) => ({
        id: `theme:${value}`,
        title: `Theme: ${name}`,
        icon,
        current: value === theme,
        run: () => setTheme(value),
      })),
    },
    {
      label: "Account",
      items: [
        ...(webUrl
          ? [
              {
                id: "web",
                title: "Open CabriCode",
                keywords: "web app",
                icon: ExternalLinkIcon,
                run: () => void window.open(webUrl, "_blank", "noopener"),
              },
            ]
          : []),
        {
          id: "sign-out",
          title: "Sign out",
          keywords: "log out",
          icon: LogOutIcon,
          run: () => void signOut(),
        },
      ],
    },
  ];
}

/** The palette without its dialog. */
export function CommandMenu({ onDone }: { readonly onDone: () => void }) {
  return (
    <Autocomplete.Root
      items={useCommandGroups()}
      filter={matchesCommand}
      itemToStringValue={(command: Command) => command.title}
      onValueChange={(_, details) => {
        // Otherwise the list narrows to what was picked while the dialog fades out.
        if (details.reason === "item-press") details.cancel();
      }}
      autoHighlight="always"
      keepHighlight
      inline
      open
    >
      <div className="flex h-12 shrink-0 items-center gap-2.5 px-4">
        <SearchIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
        <Autocomplete.Input
          // At once, where the dialog alone waits a frame and loses what is typed meanwhile.
          autoFocus
          aria-label="Search commands"
          placeholder="Search commands…"
          className="h-full min-w-0 flex-1 bg-transparent text-base outline-none placeholder:text-muted-foreground sm:text-sm"
        />
      </div>
      <Autocomplete.Empty className="text-center text-muted-foreground not-empty:px-4 not-empty:py-10">
        No command matches.
      </Autocomplete.Empty>
      <Autocomplete.List className="min-h-0 scroll-py-2 overflow-y-auto overscroll-contain not-empty:p-2 not-empty:pt-0">
        {(group: CommandGroup) => (
          <Autocomplete.Group key={group.label} items={group.items} className="not-first:mt-1.5">
            <Autocomplete.GroupLabel className="px-2 py-1.5 text-xs font-medium text-muted-foreground">
              {group.label}
            </Autocomplete.GroupLabel>
            <Autocomplete.Collection>
              {({ icon: Icon, ...command }: Command) => (
                <Autocomplete.Item
                  key={command.id}
                  value={command}
                  onClick={() => {
                    onDone();
                    command.run();
                  }}
                  className="flex min-h-9 cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-base outline-none select-none data-highlighted:bg-accent dark:data-highlighted:bg-foreground/8 sm:min-h-8 sm:text-sm forced-colors:data-highlighted:bg-[Highlight]"
                >
                  <Icon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
                  <span className="truncate">{command.title}</span>
                  {command.subtitle && (
                    <span className="truncate text-xs text-muted-foreground">
                      {command.subtitle}
                    </span>
                  )}
                  {command.current && (
                    <>
                      <span className="sr-only">(current)</span>
                      <CheckIcon aria-hidden className="ml-auto size-3.5 shrink-0" />
                    </>
                  )}
                </Autocomplete.Item>
              )}
            </Autocomplete.Collection>
          </Autocomplete.Group>
        )}
      </Autocomplete.List>
      <div className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-1.5 rounded-b-[calc(var(--radius-2xl)-1px)] border-t border-foreground/[0.07] bg-foreground/[0.025] px-4 py-2.5 text-xs font-medium text-muted-foreground">
        <KbdGroup>
          <Kbd>
            <ArrowUpIcon aria-label="Up" />
          </Kbd>
          <Kbd>
            <ArrowDownIcon aria-label="Down" />
          </Kbd>
          Navigate
        </KbdGroup>
        <KbdGroup>
          <Kbd>
            <CornerDownLeftIcon aria-label="Enter" />
          </Kbd>
          Select
        </KbdGroup>
        <KbdGroup>
          <Kbd>Esc</Kbd>
          Close
        </KbdGroup>
      </div>
    </Autocomplete.Root>
  );
}

export function CommandPalette({
  open,
  onOpenChange,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}) {
  const [wasOpen, setWasOpen] = useState(open);
  // Each opening starts over, even one that catches the last search still fading out. It keeps what
  // had the focus, because the input takes it before the dialog looks.
  const [opening, setOpening] = useState<{ id: number; from: Element | null }>({
    id: 0,
    from: null,
  });
  if (wasOpen !== open) {
    setWasOpen(open);
    if (open) setOpening({ id: opening.id + 1, from: document.activeElement });
  }
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!isPaletteShortcut(event)) return;
      event.preventDefault();
      // Whatever a button has opened keeps the keyboard: a form would lose what is typed in it.
      // The input is the palette's own, while it fades out.
      const isBlocked = !open && document.querySelector("[data-popup-open]:not(input)");
      if (!event.repeat && !isBlocked) onOpenChange(!open);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onOpenChange]);
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Backdrop className={DIALOG_BACKDROP} />
        <Dialog.Viewport className="pointer-events-none fixed inset-0 z-50 flex flex-col items-center px-4 py-[max(--spacing(4),4vh)] sm:pt-[max(min(25vh,calc(90vh-26.25rem)),10vh)] sm:pb-[10vh]">
          <Dialog.Popup
            aria-label="Command palette"
            initialFocus={false}
            finalFocus={() =>
              opening.from instanceof HTMLElement && opening.from.isConnected ? opening.from : true
            }
            className={cn(DIALOG_SURFACE, "pointer-events-auto max-h-105 max-w-xl")}
          >
            <CommandMenu key={opening.id} onDone={() => onOpenChange(false)} />
          </Dialog.Popup>
        </Dialog.Viewport>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
