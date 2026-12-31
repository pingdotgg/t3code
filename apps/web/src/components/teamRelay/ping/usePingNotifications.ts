import { useAtomValue } from "@effect/atom-react";
import { isPingFeatureOn } from "@t3tools/client-runtime/ping-features";
import {
  notificationPrefsChange,
  readPingNotificationPrefs,
  type PingNotificationPrefs,
} from "@t3tools/client-runtime/state/ping-notify";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { teamRelayFailure } from "@t3tools/client-runtime/state/team-relay";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PingStateEntries } from "@t3tools/contracts/pingState";
import * as Atom from "effect/reactivity/Atom";
import { useGT } from "gt-react";

import { toastManager } from "../../ui/toast";
import { useServerConfigs } from "~/state/entities";
import { teamRelayEnvironment } from "~/state/teamRelay";
import { useAtomCommand } from "~/state/use-atom-command";

const NOTHING = Atom.make((): PingStateEntries<"notifications"> | null => null);

export interface PingNotifications {
  readonly prefs: PingNotificationPrefs;
  /** Changes what is given; `undefined` takes a schedule or a pause away. */
  readonly update: (patch: Parameters<typeof notificationPrefsChange>[0]) => void;
}

/**
 * The pause, schedule and keywords that follow the person between their computers. Null while the
 * `notifications` flag is off, and until the document is here.
 */
export function usePingNotifications(environmentId: EnvironmentId): PingNotifications | null {
  const gt = useGT();
  const on = isPingFeatureOn(useServerConfigs().get(environmentId), "notifications");
  const entries = useAtomValue(
    on ? teamRelayEnvironment.pingDocument(environmentId, "notifications") : NOTHING,
  );
  const save = useAtomCommand(teamRelayEnvironment.updatePingState, {
    label: "Ping notifications",
    reportFailure: false,
  });
  if (!entries) return null;
  return {
    prefs: readPingNotificationPrefs(entries),
    update: (patch) => {
      const changes = notificationPrefsChange(patch);
      void save({ environmentId, input: { doc: "notifications", changes } }).then((result) => {
        if (result._tag !== "Success")
          toastManager.add({
            type: "error",
            title: gt`Couldn't save your notification settings`,
            description: teamRelayFailure(squashAtomCommandFailure(result)) ?? undefined,
          });
      });
    },
  };
}
