import {
  decodeUsageHostChoice,
  type UsageHostChoice,
  type EnvironmentId,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import type { LimitPresentations } from "../../usageLimits.ts";

export function latestUsageHost(
  presentations: ReadonlyMap<
    EnvironmentId,
    {
      readonly connection?: { readonly phase: string };
      readonly serverConfig: { readonly mtalkUsageHost?: unknown } | null;
    }
  >,
): UsageHostChoice | null {
  let latest: UsageHostChoice | null = null;
  for (const presentation of presentations.values()) {
    const choice = Option.getOrNull(
      decodeUsageHostChoice(presentation.serverConfig?.mtalkUsageHost),
    );
    if (
      choice &&
      (!latest ||
        Date.parse(choice.savedAt) > Date.parse(latest.savedAt) ||
        (choice.savedAt === latest.savedAt && JSON.stringify(choice) > JSON.stringify(latest)))
    )
      latest = choice;
  }
  return latest;
}

export function selectUsageHost(
  presentations: LimitPresentations,
  manualEnvironmentOverride = false,
): {
  presentations: LimitPresentations;
  choice: UsageHostChoice | null;
  reason: "unreachable" | "unreadable" | null;
} {
  const choice = manualEnvironmentOverride ? null : latestUsageHost(presentations);
  if (!choice?.environmentId && !manualEnvironmentOverride)
    return { presentations, choice, reason: null };
  const host = choice?.environmentId ? presentations.get(choice.environmentId) : null;
  const nothingConnected = ![...presentations.values()].some(
    (presentation) => !presentation.connection || presentation.connection.phase === "connected",
  );
  const reachable =
    nothingConnected || (host && (!host.connection || host.connection.phase === "connected"));
  const readable =
    reachable &&
    host?.serverConfig?.usageLimitSources?.some(
      (source) =>
        source.kind === "cliproxy" &&
        source.accounts.some(
          (account) => !account.usageLimits.unavailable && account.usageLimits.windows?.length,
        ),
    );
  const reason = !choice?.environmentId
    ? null
    : !reachable
      ? ("unreachable" as const)
      : !readable
        ? ("unreadable" as const)
        : null;
  const selected = new Map(
    [...presentations].map(
      ([id, presentation]) =>
        [
          id,
          {
            ...presentation,
            serverConfig:
              presentation.serverConfig === null
                ? null
                : {
                    ...presentation.serverConfig,
                    // The returned view is already selected, including explicit environment overrides.
                    mtalkUsageHost: undefined,
                    usageLimitSources: presentation.serverConfig.usageLimitSources?.flatMap(
                      (source) => {
                        if (
                          source.kind === "http" ||
                          !choice?.environmentId ||
                          ((nothingConnected ||
                            !presentation.connection ||
                            presentation.connection.phase === "connected") &&
                            (reason !== null || id === choice.environmentId))
                        )
                          return [source];
                        // Keep the switch marker so private Antigravity readings stay hidden.
                        return source.kind === "agy"
                          ? [{ ...source, ownAgyUsage: undefined, error: undefined }]
                          : [];
                      },
                    ),
                  },
          },
        ] as const,
    ),
  );
  return { presentations: selected, choice, reason };
}
