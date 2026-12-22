import type { ScopedThreadRef } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { NetworkIcon } from "lucide-react";

import { rightPanelHostRef, useRightPanelStore } from "../../rightPanelStore";
import { useThreadSwarm } from "../../state/swarmAgents";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import {
  THREAD_DETAILS_PANEL_ICON_CLASS,
  THREAD_DETAILS_PANEL_LABEL_CLASS,
} from "./threadDetailsPanelStyles";

/** Opens the swarm this thread coordinates. Hidden while it coordinates none. */
export function ThreadDetailsSwarm({ threadRef }: { threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const swarm = useThreadSwarm(threadRef);
  if (!swarm.available) return null;
  const status =
    swarm.status === "approval"
      ? gt`Needs your approval`
      : swarm.status === "user_input"
        ? gt`Needs your answer`
        : swarm.status === "running"
          ? gt({ context: "agent status" })`Working`
          : swarm.activeSwarmId === null
            ? gt({ context: "swarm status" })`Ended`
            : gt({ context: "agent status" })`Idle`;
  return (
    <ThreadDetailsSection
      headingId="thread-details-swarm-heading"
      title={gt`Swarm`}
      showHeading={false}
    >
      <ThreadDetailsControl
        size="xs"
        variant="ghost"
        onClick={() => useRightPanelStore.getState().open(rightPanelHostRef(threadRef), "swarm")}
      >
        <NetworkIcon className={THREAD_DETAILS_PANEL_ICON_CLASS} aria-hidden />
        <span className={THREAD_DETAILS_PANEL_LABEL_CLASS}>
          <T>Swarm</T>
        </span>
        <span className="ms-auto text-xs font-normal text-muted-foreground">{status}</span>
      </ThreadDetailsControl>
    </ThreadDetailsSection>
  );
}
