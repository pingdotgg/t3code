import { createBotSupervisionUpdates } from "@t3tools/client-runtime/bot";
import { runAtomCommand, type AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ServerSettings } from "@t3tools/contracts";

import { appAtomRegistry } from "../../state/atom-registry";
import { environmentServerConfigsAtom, serverEnvironment } from "../../state/server";

export type MobileBotSupervisionUpdateResult = AtomCommandResult<ServerSettings, unknown>;

export interface MobileBotSupervisionUpdateDeps {
  readonly readSettings: (environmentId: EnvironmentId) => ServerSettings | null;
  readonly update: (
    environmentId: EnvironmentId,
    patch: Pick<ServerSettings, "botExcludedThreadIds" | "botWatchedThreadIds">,
  ) => Promise<MobileBotSupervisionUpdateResult>;
}

const defaultUpdates = createBotSupervisionUpdates({
  readSettings: (environmentId) =>
    appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId)?.settings ?? null,
  update: (environmentId, patch) =>
    runAtomCommand(
      appAtomRegistry,
      serverEnvironment.updateSettings,
      { environmentId, input: { patch } },
      { reportFailure: false, reportDefect: false },
    ),
});

export const updateMobileBotSupervision = defaultUpdates.update;
