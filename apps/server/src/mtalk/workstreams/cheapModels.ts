import {
  WORKSTREAM_MODELS,
  isProviderAvailable,
  isProviderTextGenerationCapable,
  resolveProjectProviderInstanceEnabled,
  type ServerProvider,
  type ServerSettings,
  type WorkstreamStatus,
  type SourceControlProviderAuth,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { exhaustedUsageWindow } from "@t3tools/shared/usageLimits";

export const CHEAP_MODELS = WORKSTREAM_MODELS;
export function cheapModelStatus(
  providers: readonly ServerProvider[],
  settings: ServerSettings,
  now: number,
): Omit<WorkstreamStatus, "placements" | "accounts"> {
  let paused: Omit<WorkstreamStatus, "placements" | "accounts"> | undefined;
  for (const choice of CHEAP_MODELS) {
    for (const p of providers) {
      if (
        p.driver !== choice.driver ||
        !p.enabled ||
        !resolveProjectProviderInstanceEnabled(settings, null, p.instanceId) ||
        !p.installed ||
        p.auth.status === "unauthenticated" ||
        !isProviderTextGenerationCapable(p) ||
        !p.models.some((m) => m.slug === choice.model && m.supportsTextGeneration !== false)
      )
        continue;
      const window = exhaustedUsageWindow(p, now, choice.model);
      const selected = {
        selection: { instanceId: p.instanceId, model: choice.model },
        model: choice.label,
        unavailableUntil: window?.resetsAt ?? null,
      };
      if (p.status !== "error" && isProviderAvailable(p) && !window)
        return { state: "ready", ...selected };
      paused ??= { state: "paused", ...selected };
    }
  }
  return paused ?? { state: "unconfigured", selection: null, model: null, unavailableUntil: null };
}

export function signedInAccounts(auths: readonly SourceControlProviderAuth[]) {
  return [
    ...new Set(
      auths
        .flatMap((auth) => [
          ...(auth.accounts?.filter((a) => a.authenticated).map((a) => `${a.host}/${a.account}`) ??
            []),
          ...(auth.status === "authenticated" &&
          Option.isSome(auth.host) &&
          Option.isSome(auth.account)
            ? [`${auth.host.value}/${auth.account.value}`]
            : []),
        ])
        .map((account) => account.toLowerCase()),
    ),
  ];
}
