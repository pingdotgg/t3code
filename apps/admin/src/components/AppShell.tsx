import { Link } from "@tanstack/react-router";
import { ExternalLinkIcon, MenuIcon, SearchIcon } from "lucide-react";
import { type ReactNode, useState } from "react";

import { useAdmin } from "../lib/admin";
import { useOrgTheming } from "../lib/orgTheme";
import { IS_MAC } from "../lib/shortcuts";
import { cn } from "../lib/utils";
import { Attribution, BrandMark } from "./Brand";
import { CommandPalette } from "./CommandPalette";
import { usePages } from "./navigation";
import { OrgSelect } from "./OrgSelect";
import { SignOutButton } from "./SignOutButton";
import { ThemeToggle } from "./ThemeToggle";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import { Kbd, KbdGroup } from "./ui/kbd";

const SIDEBAR_ROW =
  "flex h-10 w-full items-center gap-2 rounded-lg border border-transparent bg-clip-padding px-[calc(--spacing(2.5)-1px)] font-medium text-muted-foreground transition-colors outline-none hover:bg-sidebar-row-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset active:bg-sidebar-row-active lg:h-8";

export function AppShell({ children }: { readonly children: ReactNode }) {
  const { email, isSuperadmin } = useAdmin();
  const pages = usePages();
  useOrgTheming();
  const [menuOpen, setMenuOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const webUrl = import.meta.env.VITE_CABRICODE_WEB_URL;
  return (
    <div className="min-h-dvh lg:grid lg:grid-cols-[14rem_minmax(0,1fr)]">
      <aside className="flex flex-col gap-4 border-b border-sidebar-border bg-sidebar p-3 lg:sticky lg:top-0 lg:h-dvh lg:border-r lg:border-b-0">
        <div className="flex h-8 items-center justify-between px-2.5">
          <BrandMark />
          <div className="flex gap-1 lg:hidden">
            <Button
              variant="ghost"
              size="icon"
              aria-label="Search"
              aria-haspopup="dialog"
              onClick={() => setPaletteOpen(true)}
            >
              <SearchIcon aria-hidden />
            </Button>
            <Button
              variant="ghost"
              size="icon"
              aria-label="Navigation"
              aria-expanded={menuOpen}
              aria-controls="navigation"
              onClick={() => setMenuOpen(!menuOpen)}
            >
              <MenuIcon aria-hidden />
            </Button>
          </div>
        </div>
        <button
          type="button"
          aria-haspopup="dialog"
          aria-keyshortcuts={IS_MAC ? "Meta+K" : "Control+K"}
          className={cn(SIDEBAR_ROW, "cursor-pointer border-sidebar-border max-lg:hidden")}
          onClick={() => setPaletteOpen(true)}
        >
          <SearchIcon aria-hidden className="size-4" />
          Search…
          <KbdGroup aria-hidden className="ml-auto">
            <Kbd>{IS_MAC ? "⌘" : "Ctrl"}</Kbd>
            <Kbd>K</Kbd>
          </KbdGroup>
        </button>
        <nav
          id="navigation"
          aria-label="Main"
          className={cn("flex-col gap-0.5 lg:flex", menuOpen ? "flex" : "hidden")}
        >
          {pages.map(({ to, label, icon: Icon }) => (
            <Link
              key={to}
              to={to}
              onClick={() => setMenuOpen(false)}
              activeOptions={{ exact: to === "/", includeSearch: false }}
              className={cn(
                SIDEBAR_ROW,
                "aria-[current=page]:border-sidebar-border aria-[current=page]:bg-sidebar-row-selected aria-[current=page]:text-foreground aria-[current=page]:shadow-xs/5",
              )}
            >
              <Icon aria-hidden className="size-4" />
              {label}
            </Link>
          ))}
        </nav>
        <div className="mt-auto hidden flex-col gap-3 lg:flex">
          {webUrl && (
            <a href={webUrl} target="_blank" rel="noreferrer" className={SIDEBAR_ROW}>
              <ExternalLinkIcon aria-hidden className="size-4" />
              Open CabriCode
            </a>
          )}
          <div className="px-2.5">
            <Attribution />
          </div>
        </div>
      </aside>
      <div className="min-w-0">
        <header className="flex min-h-13 flex-wrap items-center gap-x-3 gap-y-2 border-b px-4 py-2 lg:px-6">
          <div className="flex flex-1 items-center justify-between gap-3">
            <OrgSelect hideLabel />
            <ThemeToggle />
          </div>
          <div className="flex min-w-0 items-center gap-3 max-sm:w-full">
            <span className="min-w-0 truncate text-muted-foreground max-sm:flex-1">{email}</span>
            <Badge tone={isSuperadmin ? "warning" : "neutral"}>
              {isSuperadmin ? "Superadmin" : "Org Admin"}
            </Badge>
            <SignOutButton />
          </div>
        </header>
        <main className="mx-auto max-w-7xl p-4 lg:p-6">{children}</main>
      </div>
      <CommandPalette open={paletteOpen} onOpenChange={setPaletteOpen} />
    </div>
  );
}
