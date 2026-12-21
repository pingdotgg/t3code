import {
  AuthDiagnosticsReadScope,
  sessionGrantsScope,
  withProviderUsageAccess,
  type EnvironmentId,
  type ProviderInstanceMutation,
  type ServerConfig,
  type SessionGrantInput,
  type UsageAccessRequest,
  type UsageSummary,
} from "@t3tools/contracts";

import type { AtomCommandResult } from "./runtime.ts";
import type { EnvironmentConnectionPhase } from "../connection/presentation.ts";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";

export function resolveUsageAccess(
  input: {
    readonly connectionPhase: EnvironmentConnectionPhase;
    readonly session: SessionGrantInput | null;
    readonly hasSessionError: boolean;
  },
  resolve: M = mSource,
) {
  if (input.hasSessionError) {
    return {
      canReadDiagnostics: false,
      isPending: false,
      error: resolve(msg("Could not check this connection's access to diagnostics and usage.")),
    };
  }
  if (input.session === null) {
    // An unprepared offline connection cannot finish its session check. Keep
    // it out of pending totals until the connection starts another attempt.
    const isPending =
      input.connectionPhase === "connected" ||
      input.connectionPhase === "connecting" ||
      input.connectionPhase === "reconnecting";
    return {
      canReadDiagnostics: false,
      isPending,
      error: isPending ? null : resolve(msg("This environment is not connected.")),
    };
  }
  const canReadDiagnostics = sessionGrantsScope(input.session, AuthDiagnosticsReadScope);
  return {
    canReadDiagnostics,
    isPending: false,
    error: canReadDiagnostics
      ? null
      : resolve(msg("This connection does not have access to diagnostics and usage.")),
  };
}

/**
 * The agents a session can still answer for. A summary lists who was unanswered when its scan
 * began, and a first scan can run long, so it is checked against the live settings.
 */
export function unansweredUsageAccessRequests(input: {
  readonly canAnswer: boolean;
  readonly summary: Pick<UsageSummary, "accessRequests"> | null;
  /** Null until the environment's settings and provider list have loaded. */
  readonly config: Pick<ServerConfig, "settings" | "providers"> | null;
}): readonly UsageAccessRequest[] {
  const { config } = input;
  // An answer is saved by rewriting the instance from live settings, so nothing is asked before they load.
  if (!input.canAnswer || config === null) return [];
  return (input.summary?.accessRequests ?? []).filter(
    (request) =>
      config.settings.providerInstances[request.instanceId]?.usageAccess === undefined &&
      // An agent removed or turned off since the scan must not be saved back into settings.
      config.providers.some(
        (provider) => provider.instanceId === request.instanceId && provider.enabled,
      ),
  );
}

/** What usage access lets T3 Code read for an agent, as the short note beside its switch. */
export function usageAccessReadsLabel(driver: string, resolve: M = mSource): string {
  switch (driver) {
    case "claudeAgent":
    case "grok":
    case "antigravity":
      return resolve(msg("Session history and sign-in"));
    case "opencode":
      return resolve(msg("Usage database and Go key"));
    case "cursor":
      return resolve(msg("Account usage from Cursor"));
    default:
      return resolve(msg("Session history"));
  }
}

export interface UsageAccessPrompt extends Pick<UsageAccessRequest, "instanceId" | "driver"> {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
}

export type ContinueWithUsage = (grants: ReadonlySet<EnvironmentId>) => Promise<void>;

export const usagePromptKey = (prompt: UsageAccessPrompt) =>
  `${prompt.environmentId}\0${prompt.instanceId}`;

export async function saveUsageAccess(options: {
  readonly prompts: readonly UsageAccessPrompt[];
  readonly declined: ReadonlySet<string>;
  readonly allowSelected: boolean;
  readonly onlyUnanswered: boolean;
  readonly configFor: (environmentId: EnvironmentId) => ServerConfig | null;
  readonly mutate: (target: {
    environmentId: EnvironmentId;
    input: { patch: {}; providerInstanceMutation: ProviderInstanceMutation };
  }) => Promise<AtomCommandResult<unknown, unknown>>;
}) {
  const grants = new Set<EnvironmentId>();
  const configs = options.prompts.map(({ environmentId }) => options.configFor(environmentId));
  if (configs.some((config) => config === null)) return { grants, failure: null };
  const results = await Promise.all(
    options.prompts.map(async (prompt, index) => {
      const { environmentId, instanceId, driver } = prompt;
      const config = configs[index]!;
      const instance = config.settings.providerInstances[instanceId];
      // Wrapped freezes the question before playback. Another client can answer in the meantime.
      if (options.onlyUnanswered && instance?.usageAccess === "allowed") grants.add(environmentId);
      if (
        options.onlyUnanswered &&
        (instance?.usageAccess !== undefined ||
          !config.providers.some(
            (provider) =>
              provider.instanceId === instanceId && provider.driver === driver && provider.enabled,
          ))
      ) {
        return;
      }
      const allowed = options.allowSelected && !options.declined.has(usagePromptKey(prompt));
      const result = await options.mutate({
        environmentId,
        input: {
          patch: {},
          providerInstanceMutation: {
            operation: "upsert",
            instanceId,
            instance: withProviderUsageAccess(instance, driver, allowed ? "allowed" : "denied"),
          },
        },
      });
      if (allowed && result._tag === "Success") grants.add(environmentId);
      return result;
    }),
  );
  return { grants, failure: results.find((result) => result?._tag === "Failure") };
}
