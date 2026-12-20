import type { NativeSubagentPolicy, ProviderInstanceId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type * as ServerSettings from "../../../serverSettings.ts";

export interface ForkSubagentSettings {
  readonly delegationMode: "native" | "mcp";
  readonly policy: NativeSubagentPolicy | undefined;
}

const DEFAULT_FORK_SUBAGENT_SETTINGS: ForkSubagentSettings = {
  delegationMode: "native",
  policy: undefined,
};

export function readForkSubagentSettings(
  serverSettings: Option.Option<ServerSettings.ServerSettingsService["Service"]>,
  instanceId: ProviderInstanceId,
): Effect.Effect<ForkSubagentSettings> {
  if (Option.isNone(serverSettings)) return Effect.succeed(DEFAULT_FORK_SUBAGENT_SETTINGS);
  return serverSettings.value.getSettings.pipe(
    Effect.map((settings) => ({
      delegationMode: settings.subagentDelegationMode,
      policy: settings.nativeSubagentDefaults[instanceId],
    })),
    Effect.orElseSucceed(() => DEFAULT_FORK_SUBAGENT_SETTINGS),
  );
}
