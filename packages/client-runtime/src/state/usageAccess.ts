import {
  AuthDiagnosticsReadScope,
  sessionGrantsScope,
  type SessionGrantInput,
} from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  type ProviderDriverKind,
  type ProviderInstanceConfig,
  type ProviderInstanceId,
  type ProviderUsageAccess,
  withProviderUsageAccess,
} from "@t3tools/contracts/providerInstance";
import type { ServerConfig, ServerProvider } from "@t3tools/contracts/server";
import type { UsageAccessRequest, UsageSummary } from "@t3tools/contracts/usage";

import type { EnvironmentConnectionPhase } from "../connection/presentation.ts";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";
import { resolveProviderInstanceDisplayName } from "./providerInstanceDisplay.ts";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "./runtime.ts";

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

/**
 * Whether an environment may still have an agent to ask about, from its settings alone. Only a usage
 * summary names them, which a page that shows none need not load otherwise.
 */
export const mayAskForUsageAccess = (
  config: Pick<ServerConfig, "settings" | "providers"> | null,
): boolean =>
  config?.providers.some(
    ({ driver, enabled, instanceId }) =>
      enabled &&
      usageAccessReadsSentence(driver) !== null &&
      config.settings.providerInstances[instanceId]?.usageAccess === undefined,
  ) ?? false;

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
      return resolve(msg("Account usage from Grok Build"));
    default:
      return resolve(msg("Session history"));
  }
}

/** What showing an agent in Usage does, for its settings. Null for an agent whose usage it can't read. */
export function usageAccessReadsSentence(driver: string, resolve: M = mSource): string | null {
  switch (driver) {
    case "claudeAgent":
    case "grok":
    case "antigravity":
      return resolve(msg("Counts its session history, and uses its sign-in to check limits."));
    case "opencode":
      return resolve(msg("Counts its usage history, and uses its Go key to check limits."));
    case "cursor":
      return resolve(msg("Gets your usage and limits from Grok Build."));
    case "codex":
    case "pi":
    case "muse":
    case "githubCopilot":
      return resolve(msg("Counts its session history on your Usage page."));
    default:
      return null;
  }
}

/** One agent, on one environment, that waits for an answer. */
export interface UsageAccessPrompt {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
}

export const usageAccessPromptKey = ({
  environmentId,
  instanceId,
}: Pick<UsageAccessPrompt, "environmentId" | "instanceId">): string =>
  `${environmentId}\0${instanceId}`;

/** One agent to ask about once, for every environment that waits for its answer. */
export interface UsageAccessAgent {
  readonly key: string;
  readonly driver: ProviderDriverKind;
  readonly name: string;
  readonly iconUrl: string | undefined;
  readonly prompts: readonly UsageAccessPrompt[];
}

export function usageAccessAgents(
  prompts: readonly UsageAccessPrompt[],
  providersByEnvironment: ReadonlyMap<EnvironmentId, readonly ServerProvider[]>,
): readonly UsageAccessAgent[] {
  const agents = new Map<string, UsageAccessAgent>();
  for (const prompt of prompts) {
    const { driver, environmentId, instanceId } = prompt;
    const provider = providersByEnvironment
      .get(environmentId)
      ?.find((candidate) => candidate.instanceId === instanceId);
    const name = resolveProviderInstanceDisplayName(provider ?? { driver, instanceId });
    const key = `${driver}\0${name}`;
    const agent = agents.get(key);
    agents.set(key, {
      key,
      driver,
      name,
      iconUrl: agent?.iconUrl ?? provider?.iconUrl,
      prompts: [...(agent?.prompts ?? []), prompt],
    });
  }
  return [...agents.values()];
}

/**
 * What a declined agent is remembered by. Its instances keep it declined through a rename, and its
 * row keeps it declined when an environment joins or leaves while the question is open.
 */
export const usageAccessAgentKeys = ({ key, prompts }: UsageAccessAgent): readonly string[] => [
  key,
  ...prompts.map(usageAccessPromptKey),
];

/** Saves the answer for every agent asked about. Null once all are saved. */
export async function saveUsageAccess(
  prompts: readonly UsageAccessPrompt[],
  isAllowed: (prompt: UsageAccessPrompt) => boolean,
  readConfig: (environmentId: EnvironmentId) => Pick<ServerConfig, "settings"> | null,
  mutate: (target: {
    readonly environmentId: EnvironmentId;
    readonly input: {
      readonly patch: Record<string, never>;
      readonly providerInstanceMutation: {
        readonly operation: "upsert";
        readonly instanceId: ProviderInstanceId;
        readonly instance: ProviderInstanceConfig;
      };
    };
  }) => Promise<AtomCommandResult<unknown, unknown>>,
): Promise<{ readonly cause: unknown } | null> {
  const answers = prompts.map((prompt) => ({ prompt, config: readConfig(prompt.environmentId) }));
  // A save rewrites the instance from its saved settings, so it waits until they have loaded.
  if (answers.some(({ config }) => config === null)) return { cause: null };
  const results = await Promise.all(
    answers.map(({ prompt, config }) =>
      mutate({
        environmentId: prompt.environmentId,
        input: {
          patch: {},
          providerInstanceMutation: {
            operation: "upsert",
            instanceId: prompt.instanceId,
            instance: withProviderUsageAccess(
              config?.settings.providerInstances[prompt.instanceId],
              prompt.driver,
              isAllowed(prompt) ? "allowed" : "denied",
            ),
          },
        },
      }),
    ),
  );
  for (const result of results) {
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      return { cause: squashAtomCommandFailure(result) };
    }
  }
  return null;
}

export function recordUsageAccessDefaults(
  current: Readonly<Record<string, ProviderUsageAccess>> | undefined,
  answers: ReadonlyArray<{
    readonly driver: ProviderDriverKind;
    readonly access: ProviderUsageAccess;
  }>,
): Record<ProviderDriverKind, ProviderUsageAccess> | undefined {
  const byDriver = new Map<ProviderDriverKind, Set<ProviderUsageAccess>>();
  for (const answer of answers) {
    const existing = byDriver.get(answer.driver);
    if (existing) existing.add(answer.access);
    else byDriver.set(answer.driver, new Set([answer.access]));
  }
  const next: Record<string, ProviderUsageAccess> = { ...current };
  for (const [driver, choices] of byDriver) {
    if (choices.size !== 1) continue;
    next[driver] = choices.values().next().value!;
  }
  return Object.keys(next).length > 0
    ? (next as Record<ProviderDriverKind, ProviderUsageAccess>)
    : undefined;
}

export function resolveEffectiveUsageAccessDefaults(
  storedDefaults: Readonly<Record<string, ProviderUsageAccess>> | undefined,
  configs: Iterable<Pick<ServerConfig, "settings"> | null | undefined>,
): Readonly<Record<string, ProviderUsageAccess>> {
  const resolved: Record<string, ProviderUsageAccess> = { ...storedDefaults };
  const observed = new Map<string, Set<ProviderUsageAccess>>();
  for (const config of configs) {
    if (!config) continue;
    for (const instance of Object.values(config.settings.providerInstances)) {
      if (instance.usageAccess !== "allowed" && instance.usageAccess !== "denied") continue;
      const existing = observed.get(instance.driver);
      if (existing) existing.add(instance.usageAccess);
      else observed.set(instance.driver, new Set([instance.usageAccess]));
    }
  }
  for (const [driver, choices] of observed) {
    if (Object.hasOwn(resolved, driver) || choices.size !== 1) continue;
    resolved[driver] = choices.values().next().value!;
  }
  return resolved;
}

export function partitionUsageAccessPrompts<
  T extends {
    readonly environmentId: EnvironmentId;
    readonly instanceId: ProviderInstanceId;
    readonly driver: ProviderDriverKind;
  },
>(
  prompts: readonly T[],
  defaults: Readonly<Record<string, ProviderUsageAccess>>,
  skippedKeys: ReadonlySet<string>,
): {
  readonly autoApply: ReadonlyArray<T & { readonly access: ProviderUsageAccess }>;
  readonly manual: ReadonlyArray<T>;
} {
  const autoApply: Array<T & { readonly access: ProviderUsageAccess }> = [];
  const manual: T[] = [];
  for (const prompt of prompts) {
    const key = usageAccessPromptKey(prompt);
    if (skippedKeys.has(key)) continue;
    const defaultAccess = defaults[prompt.driver];
    if (defaultAccess !== undefined) {
      autoApply.push({ ...prompt, access: defaultAccess });
    } else {
      manual.push(prompt);
    }
  }
  return { autoApply, manual };
}
