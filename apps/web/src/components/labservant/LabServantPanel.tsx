import type { ScopedThreadRef } from "@t3tools/contracts";
import { T, useGT } from "gt-react";

import { useServerConfigs } from "../../state/entities";
import { LabServantEnvironmentSections } from "./environment";
import { LabServantMessage } from "./environment/LabServantMessage";
import { LabServantThreadContext } from "./environment/labservantThreadContext";
import { useLabServantSnapshot } from "./labservantState";
import { labservantTargetFor } from "./labservantState.logic";

/** The thread's LabServant tab: the sections for the environment its project folder is. */
export function LabServantPanel(props: {
  readonly threadRef: ScopedThreadRef;
  readonly workspaceRoot: string | null;
  readonly visible: boolean;
  readonly onOpenTerminal: (() => void) | null;
}) {
  const gt = useGT();
  const { threadRef } = props;
  const enabled =
    useServerConfigs().get(threadRef.environmentId)?.settings.labservant.enabled === true;
  const live = useLabServantSnapshot(threadRef.environmentId);
  const target = labservantTargetFor(live.data, props.workspaceRoot);
  if (target === null) {
    if (enabled && live.data === null) {
      return live.error === null ? (
        <LabServantMessage title={gt("Loading LabServant…")} />
      ) : (
        <LabServantMessage title={gt("LabServant unavailable")}>{live.error}</LabServantMessage>
      );
    }
    return enabled && live.data?.enabled === true ? (
      <LabServantMessage title={gt("Not a LabServant environment")}>
        <T>This thread's project folder isn't a LabServant environment or the source checkout.</T>
      </LabServantMessage>
    ) : (
      <LabServantMessage title={gt("LabServant is turned off")}>
        <T>Turn it on for this server in Settings → Labs.</T>
      </LabServantMessage>
    );
  }
  return (
    <LabServantThreadContext
      value={{ threadRef, visible: props.visible, openTerminal: props.onOpenTerminal }}
    >
      <LabServantEnvironmentSections
        environmentId={threadRef.environmentId}
        target={target}
        surface="panel"
      />
    </LabServantThreadContext>
  );
}
