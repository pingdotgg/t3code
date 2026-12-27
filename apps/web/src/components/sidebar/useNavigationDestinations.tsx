import { useAtomValue } from "@effect/atom-react";
import { useLocation, useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { ChartNoAxesColumnIcon, GiftIcon, SettingsIcon } from "lucide-react";
import type { ReactNode } from "react";

import { PullRequestGlyph } from "~/components/pullRequest/pullRequestIcons";
import { useHiddenNavigationEntries } from "../../hooks/useHiddenNavigationEntries";
import { useIssuesSupported, usePullRequestsSupported } from "../../state/environments";
import { hasMcpFailuresAtom } from "../../state/presentation";
import { useWrappedUnopened } from "../../state/wrappedNotice";
import { readIssueListPreferences } from "../issue/issueListPreferences";
import { IssueGlyph } from "../issue/issuePresentation";
import { readPullRequestListPreferences } from "../pullRequest/pullRequestListPreferences";
import { useSidebarMobile } from "../ui/sidebar";

export interface NavigationDestination {
  readonly path: string;
  readonly label: string;
  readonly icon: ReactNode;
  readonly isActive: boolean;
  readonly open: () => void;
}

/** The app's full pages, for the navigation rail and the sidebar's footer. */
export function useNavigationDestinations(): {
  readonly pages: ReadonlyArray<NavigationDestination>;
  readonly settings: NavigationDestination;
} {
  const navigate = useNavigate();
  const gt = useGT();
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const section = useLocation({ select: (location) => location.pathname.split("/")[1] ?? "" });
  const hasMcpFailures = useAtomValue(hasMcpFailuresAtom);
  const isWrappedUnopened = useWrappedUnopened();
  const pullRequestsSupported = usePullRequestsSupported();
  const issuesSupported = useIssuesSupported();
  const [hiddenEntries] = useHiddenNavigationEntries();

  const destination = (
    path: string,
    label: string,
    icon: ReactNode,
    go: () => Promise<void>,
  ): NavigationDestination => ({
    path,
    label,
    icon,
    isActive: section === path,
    open: () => {
      if (isMobile) setOpenMobile(false);
      void go();
    },
  });

  const pages: Array<NavigationDestination> = [];
  if (pullRequestsSupported && !hiddenEntries.includes("pullRequests")) {
    pages.push(
      destination("pull-requests", gt`Pull requests`, <PullRequestGlyph.pullRequest />, () =>
        navigate({ to: "/pull-requests", search: readPullRequestListPreferences() }),
      ),
    );
  }
  if (issuesSupported && !hiddenEntries.includes("issues")) {
    pages.push(
      destination(
        "issues",
        gt({ context: "sidebar link to the list of issues" })`Issues`,
        <IssueGlyph.issue />,
        () => navigate({ to: "/issues", search: readIssueListPreferences() }),
      ),
    );
  }
  if (!hiddenEntries.includes("usage")) {
    pages.push(
      destination("usage", gt`Usage`, <ChartNoAxesColumnIcon />, () => navigate({ to: "/usage" })),
    );
  }
  pages.push(
    destination(
      "wrapped",
      gt`Wrapped 2026`,
      <>
        <GiftIcon />
        {isWrappedUnopened ? (
          <span
            aria-hidden
            className="absolute right-1 top-1 size-1.5 rounded-full bg-foreground ring-2 ring-sidebar"
          />
        ) : null}
      </>,
      () => navigate({ to: "/wrapped" }),
    ),
  );

  return {
    pages,
    settings: destination(
      "settings",
      gt`Settings`,
      <>
        <SettingsIcon />
        {hasMcpFailures ? (
          <span
            aria-hidden
            className="absolute right-1 top-1 size-2 rounded-full bg-warning ring-2 ring-sidebar"
          />
        ) : null}
      </>,
      () => navigate({ to: "/settings" }),
    ),
  };
}
