import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { useEffect, useRef } from "react";
import { useTeamStatesByEnvironment } from "~/state/team";
import { toastManager } from "../ui/toast";

export function TeamGitHubReconnectNotice() {
  const states = useTeamStatesByEnvironment();
  const gt = useGT();
  const navigate = useNavigate();
  const shown = useRef(new Map<string, string>());

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- delivers persisted reconnect status to the toast manager when the member next connects
  useEffect(() => {
    for (const [environmentId, state] of states) {
      const { team, currentMember, myGitHubIdentity: identity } = state;
      if (!team || !currentMember || !identity) continue;
      const key = `${team.id}:${currentMember.id}`;
      if (identity.needsReconnect !== true) {
        shown.current.delete(key);
        continue;
      }
      if (shown.current.get(key) === identity.updatedAt) continue;
      shown.current.set(key, identity.updatedAt);
      toastManager.add({
        type: "warning",
        title: gt("Reconnect with GitHub"),
        description: identity.reconnectReason
          ? `${team.name} · ${identity.reconnectReason}`
          : team.name,
        actionProps: {
          children: gt("Reconnect"),
          onClick: () =>
            void navigate({
              to: "/settings/teams",
              search: { environmentId },
              hash: "teams-github",
            }),
        },
      });
    }
  }, [gt, navigate, states]);

  return null;
}
