import { resolveProviderSlashCommandsForCwd } from "@t3tools/client-runtime/providerSkills";
import type { ProviderDriverKind, ProviderInstanceId, RuntimeMode } from "@t3tools/contracts";
import { msg } from "gt-react";

import { getActiveLocale, m, type MessageResolver } from "../../i18n/messages";
import {
  resolveSelectableProviderInstanceEntry,
  type ProviderInstanceEntry,
} from "../../providerInstances";

export function hasAvailableCompactionProvider(input: {
  readonly providers: ReadonlyArray<ProviderInstanceEntry>;
  readonly driverKind: ProviderDriverKind;
  readonly instanceId: ProviderInstanceId | null;
  readonly lockedInstanceId: ProviderInstanceId | null;
  readonly runtimeMode?: RuntimeMode;
}): boolean {
  const driverProviders = input.providers.filter(
    (provider) => provider.driverKind === input.driverKind,
  );
  const lockedContinuationGroupKey = input.lockedInstanceId
    ? driverProviders.find((provider) => provider.instanceId === input.lockedInstanceId)
        ?.continuationGroupKey
    : undefined;
  const compatibleProviders = lockedContinuationGroupKey
    ? driverProviders.filter(
        (provider) => provider.continuationGroupKey === lockedContinuationGroupKey,
      )
    : driverProviders;

  const provider = resolveSelectableProviderInstanceEntry(
    compatibleProviders,
    input.instanceId ?? undefined,
  );
  return (
    provider != null &&
    resolveProviderSlashCommandsForCwd(provider.snapshot, null, input.runtimeMode).some(
      (command) => command.name === "compact",
    )
  );
}

export function formatContextWindowCompactionMessage(
  autoCompactThreshold?: number | null,
  resolve: MessageResolver = m,
  locale: string = getActiveLocale(),
): string {
  if (typeof autoCompactThreshold === "number" && autoCompactThreshold > 0) {
    return resolve(
      msg("Compacts automatically at about {tokens} tokens.", {
        tokens: autoCompactThreshold.toLocaleString(locale),
      }),
    );
  }
  return resolve(msg("Context compacts automatically when needed."));
}
