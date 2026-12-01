import * as Schema from "effect/Schema";

import { SettingResetButton, SettingsRow } from "~/components/settings/settingsLayout";
import { useSearchableSetting } from "~/components/settings/settingsSearch";
import { Switch } from "~/components/ui/switch";
import { useLocalStorage } from "~/hooks/useLocalStorage";
import { useIssuesSupported, usePullRequestsSupported } from "~/state/environments";

import { SIDEBAR_LINKS_COPY as COPY } from "../forkCopy";
import { useBoardHostRole, useIsBoardHost } from "../whiteboard/role";

/** This browser's choice to show the sidebar Pull requests and Issues buttons on a board host. */
export const SIDEBAR_LINKS_SHOWN_STORAGE_KEY = "t3code:fork:sidebar-pull-requests-and-issues-shown";
export const SIDEBAR_LINKS_SHOWN_DEFAULT = false;

const useSidebarLinksShown = () =>
  useLocalStorage(SIDEBAR_LINKS_SHOWN_STORAGE_KEY, SIDEBAR_LINKS_SHOWN_DEFAULT, Schema.Boolean);

/**
 * Returns whether each link is supported and shown. Supported links show when role is "off".
 * On a board host or while "unknown" until server config loads, they follow this browser's switch.
 */
export function useSidebarUtilityLinks(): {
  readonly pullRequests: boolean;
  readonly issues: boolean;
} {
  const pullRequestsSupported = usePullRequestsSupported();
  const issuesSupported = useIssuesSupported();
  const role = useBoardHostRole();
  const [turnedOn] = useSidebarLinksShown();
  const shown = role === "off" || turnedOn;
  return { pullRequests: pullRequestsSupported && shown, issues: issuesSupported && shown };
}

/** Settings > General > Sidebar switch for Pull requests and Issues. Renders only on a board host. */
export function SidebarPullRequestsAndIssuesSetting() {
  const setting = useSearchableSetting();
  const boardHost = useIsBoardHost();
  const [turnedOn, setTurnedOn] = useSidebarLinksShown();
  if (!boardHost) return null;
  return (
    <SettingsRow
      {...setting("sidebar-pull-requests-issues")}
      description={COPY.description}
      resetAction={
        turnedOn !== SIDEBAR_LINKS_SHOWN_DEFAULT ? (
          <SettingResetButton
            ariaLabel={COPY.reset}
            onClick={() => setTurnedOn(SIDEBAR_LINKS_SHOWN_DEFAULT)}
          />
        ) : null
      }
      control={
        <Switch
          checked={turnedOn}
          onCheckedChange={(checked) => setTurnedOn(Boolean(checked))}
          aria-label={COPY.switchLabel}
        />
      }
    />
  );
}
