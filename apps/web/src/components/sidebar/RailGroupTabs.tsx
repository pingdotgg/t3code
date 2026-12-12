import {
  RAIL_PAGES,
  SIDEBAR_DESTINATIONS,
  type RailGroup,
  type RailGroupPage,
} from "@t3tools/shared/navigationDestinations";
import { useLocation, useNavigate } from "@tanstack/react-router";

import { CheckIcon, ChevronDownIcon, LayersIcon } from "lucide-react";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { cn } from "../../lib/utils";
import { readPullRequestListPreferences } from "../pullRequest/pullRequestListPreferences";
import { railGroupOfPath, railGroupPageOfPath, railGroupPages } from "./mainAppLocation";
import { useNavigationCapabilities } from "./useNavigationAvailability";

import { t } from "~/i18n";

/** The pages a group offers on this client. */
function useRailGroupPages(group: RailGroup) {
  return railGroupPages(group, useNavigationCapabilities());
}

export function useNavigateToRailPage() {
  const navigate = useNavigate();
  return (page: RailGroupPage) => {
    if (page === "pull-requests") {
      return navigate({ to: RAIL_PAGES[page].to, search: readPullRequestListPreferences() });
    }
    return navigate({ to: RAIL_PAGES[page].to });
  };
}

/**
 * Switches between the pages of the rail group the current page belongs to. Page headers render it;
 * it is empty on every other page. Clicks count under the nav rail so usage counters keep covering
 * these destinations.
 */
export function RailGroupTabs({ className }: { readonly className?: string }) {
  const group = useLocation({ select: (location) => railGroupOfPath(location.pathname) });
  const current = useLocation({
    select: (location) => {
      const owner = railGroupOfPath(location.pathname);
      return owner ? railGroupPageOfPath(owner, location.pathname) : null;
    },
  });
  const pages = useRailGroupPages(group ?? "work");
  const navigateToPage = useNavigateToRailPage();
  if (group === null || pages.length < 2) return null;
  const groupLabel = t(SIDEBAR_DESTINATIONS[group].label);
  const label = t("{group} pages", { group: groupLabel });
  const selectPage = (page: RailGroupPage) => {
    // Staying on the current page preserves route-specific search, including Extensions' tab.
    if (page !== current) void navigateToPage(page);
  };
  return (
    <nav
      aria-label={label}
      data-ui-usage-area="nav-rail"
      className={cn("ms-auto flex min-w-8 items-center [-webkit-app-region:no-drag]", className)}
    >
      <div
        className={
          group === "work" ? "@min-[70rem]/page-header:hidden" : "@min-[42rem]/page-header:hidden"
        }
      >
        <Menu>
          <MenuTrigger
            data-ui-usage={`${group}-pages`}
            render={<Button size="sm" variant="ghost" aria-label={label} />}
          >
            <LayersIcon aria-hidden />
            <span className="hidden @min-[32rem]/page-header:inline">{groupLabel}</span>
            <ChevronDownIcon aria-hidden className="hidden @min-[32rem]/page-header:inline" />
          </MenuTrigger>
          <MenuPopup align="end" data-ui-usage-area="nav-rail">
            {pages.map((page) => (
              <MenuItem
                key={page}
                data-ui-usage={page}
                aria-current={page === current ? "page" : undefined}
                onClick={() => selectPage(page)}
              >
                <span className="flex-1">{t(RAIL_PAGES[page].label)}</span>
                {page === current ? <CheckIcon aria-hidden /> : null}
              </MenuItem>
            ))}
          </MenuPopup>
        </Menu>
      </div>
      <div
        className={cn(
          "hidden min-w-0 items-center gap-1 overflow-x-auto",
          group === "work" ? "@min-[70rem]/page-header:flex" : "@min-[42rem]/page-header:flex",
        )}
      >
        {pages.map((page) => (
          <button
            key={page}
            type="button"
            data-ui-usage={page}
            aria-current={page === current ? "page" : undefined}
            onClick={() => selectPage(page)}
            className={cn(
              "shrink-0 rounded-md px-2 py-1 text-xs whitespace-nowrap outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
              page === current
                ? "bg-accent font-medium text-accent-foreground"
                : "text-muted-foreground hover:bg-accent/50 hover:text-foreground",
            )}
          >
            {t(RAIL_PAGES[page].label)}
          </button>
        ))}
      </div>
    </nav>
  );
}
