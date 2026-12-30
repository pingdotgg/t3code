import { sharedThreadRows } from "@t3tools/client-runtime/state/team-relay-shared-threads";
import { useLocation } from "@tanstack/react-router";
import { useMessages } from "gt-react";

import { useEnvironmentQuery } from "~/state/query";
import { teamRelayEnvironment } from "~/state/teamRelay";
import { useTeamRelayChatEnvironmentId } from "../teamRelay/teamRelayAvailability";

const SHARED_PATH = /^\/shared\/([^/]+)/;

/** The Shared threads section's rows, and which one is open. Empty until Team Relay connects. */
export function useSharedThreadRows() {
  const messages = useMessages();
  const environmentId = useTeamRelayChatEnvironmentId();
  const openGroupId = useLocation({
    select: ({ pathname }) => {
      const match = SHARED_PATH.exec(pathname);
      return match ? decodeURIComponent(match[1]!) : null;
    },
  });
  const status = useEnvironmentQuery(
    environmentId === null ? null : teamRelayEnvironment.status({ environmentId, input: {} }),
    messages,
  );
  const connected = environmentId !== null && status.data?.state === "connected";
  const overview = useEnvironmentQuery(
    connected ? teamRelayEnvironment.chatOverview({ environmentId, input: {} }) : null,
    messages,
  );
  const live = useEnvironmentQuery(
    connected
      ? teamRelayEnvironment.chatLive({ environmentId, input: { conversation: null } })
      : null,
  );
  return {
    environmentId,
    openGroupId,
    rows:
      overview.data === null
        ? []
        : sharedThreadRows(overview.data, live.data?.pings ?? {}, openGroupId),
  };
}
