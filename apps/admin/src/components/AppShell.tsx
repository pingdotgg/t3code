import { Link } from "@tanstack/react-router";
import {
  Building2Icon,
  CircleDotIcon,
  KeyRoundIcon,
  LayoutDashboardIcon,
  MenuIcon,
  MonitorIcon,
  MessagesSquareIcon,
  ScrollTextIcon,
  UsersIcon,
} from "lucide-react";
import { type ReactNode, useState } from "react";

import { useAdmin } from "../lib/admin";
import { cn } from "../lib/utils";
import { Attribution, BrandMark } from "./Brand";
import { OrgSelect } from "./OrgSelect";
import { SignOutButton } from "./SignOutButton";
import { ThemeToggle } from "./ThemeToggle";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";

const NAVIGATION = [
  { to: "/", label: "Overview", icon: LayoutDashboardIcon, superadminOnly: false },
  { to: "/organizations", label: "Organizations", icon: Building2Icon, superadminOnly: false },
  { to: "/environments", label: "Environments", icon: MonitorIcon, superadminOnly: false },
  {
    to: "/shared-threads",
    label: "Shared threads",
    icon: MessagesSquareIcon,
    superadminOnly: false,
  },
  { to: "/issues", label: "Issues", icon: CircleDotIcon, superadminOnly: false },
  { to: "/users", label: "Users", icon: UsersIcon, superadminOnly: true },
  { to: "/sso", label: "Single sign-on", icon: KeyRoundIcon, superadminOnly: true },
  { to: "/audit-logs", label: "Audit logs", icon: ScrollTextIcon, superadminOnly: false },
] as const;

export function AppShell({ children }: { readonly children: ReactNode }) {
  const { email, isSuperadmin } = useAdmin();
  const [menuOpen, setMenuOpen] = useState(false);
  return (
    <div className="min-h-dvh lg:grid lg:grid-cols-[14rem_minmax(0,1fr)]">
      <aside className="flex flex-col gap-4 border-b border-sidebar-border bg-sidebar p-3 lg:sticky lg:top-0 lg:h-dvh lg:border-r lg:border-b-0">
        <div className="flex h-8 items-center justify-between px-2.5">
          <BrandMark />
          <Button
            variant="ghost"
            size="icon"
            className="lg:hidden"
            aria-label="Navigation"
            aria-expanded={menuOpen}
            aria-controls="navigation"
            onClick={() => setMenuOpen(!menuOpen)}
          >
            <MenuIcon aria-hidden />
          </Button>
        </div>
        <nav
          id="navigation"
          aria-label="Main"
          className={cn("flex-col gap-0.5 lg:flex", menuOpen ? "flex" : "hidden")}
        >
          {NAVIGATION.filter((item) => isSuperadmin || !item.superadminOnly).map(
            ({ to, label, icon: Icon }) => (
              <Link
                key={to}
                to={to}
                onClick={() => setMenuOpen(false)}
                activeOptions={{ exact: to === "/", includeSearch: false }}
                className="flex h-10 items-center gap-2 rounded-lg border border-transparent bg-clip-padding px-[calc(--spacing(2.5)-1px)] font-medium text-muted-foreground transition-colors outline-none hover:bg-sidebar-row-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset aria-[current=page]:border-sidebar-border aria-[current=page]:bg-sidebar-row-active aria-[current=page]:text-foreground aria-[current=page]:shadow-xs/5 lg:h-8"
              >
                <Icon aria-hidden className="size-4" />
                {label}
              </Link>
            ),
          )}
        </nav>
        <div className="mt-auto hidden px-2.5 lg:block">
          <Attribution />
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
    </div>
  );
}
