import type {
  CodexSettings,
  NativeSubagentPolicy,
  OrchestrationV2ProviderThread,
  ProviderDriverKind,
  ProviderInstanceId,
} from "@t3tools/contracts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { codexConnectionMode } from "@t3tools/shared/codexByok";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type * as ServerSettings from "../../../serverSettings.ts";

export function makeCodexForkSubagentPolicy(input: {
  readonly serverSettings: Option.Option<ServerSettings.ServerSettingsService["Service"]>;
  readonly instanceId: ProviderInstanceId;
}) {
  const subagentDelegationMode = Option.isSome(input.serverSettings)
    ? input.serverSettings.value.getSettings.pipe(
        Effect.map((settings) => settings.subagentDelegationMode),
        Effect.orElseSucceed(() => "native" as const),
      )
    : Effect.succeed("native" as const);

  const nativeSubagentPolicy = (hasT3Mcp: boolean) =>
    Option.isSome(input.serverSettings)
      ? input.serverSettings.value.getSettings.pipe(
          Effect.map((settings): NativeSubagentPolicy | undefined =>
            settings.subagentDelegationMode === "mcp" && hasT3Mcp
              ? { mode: "inherit", enabled: false }
              : settings.nativeSubagentDefaults[input.instanceId],
          ),
          Effect.orElseSucceed(() => undefined),
        )
      : Effect.undefined;

  return { subagentDelegationMode, nativeSubagentPolicy };
}

export function validateCodexForkConnection(input: {
  readonly driver: ProviderDriverKind;
  readonly thread: OrchestrationV2ProviderThread;
  readonly settings: CodexSettings;
  readonly connectionKey: string | undefined;
}): Effect.Effect<void, ProviderAdapter.ProviderAdapterConnectionMismatchError> {
  const saved = input.thread.nativeMetadata?.codexConnectionKey;
  const current = input.connectionKey;
  return current &&
    ((saved && saved !== current) || (!saved && codexConnectionMode(input.settings) === "byok"))
    ? Effect.fail(
        new ProviderAdapter.ProviderAdapterConnectionMismatchError({
          driver: input.driver,
          providerThreadId: input.thread.id,
          detail:
            "This thread belongs to a different Codex connection. Switch back to its original connection or start a new thread.",
        }),
      )
    : Effect.void;
}
