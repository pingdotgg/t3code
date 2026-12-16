import { useAtomValue } from "@effect/atom-react";
import { resolveBotPendingDecisionCount } from "@t3tools/client-runtime/bot-inbox";
import {
  DEFAULT_BOT_ICON,
  DEFAULT_BOT_NAME,
  effectiveBotName,
  type BotIconId,
  type BotRouterOverviewSnapshot,
  type EnvironmentId,
  type ServerConfig,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";

import type { ActiveBotTarget, BotEnvironmentSnapshot } from "../features/bot/bot.logic";
import { appAtomRegistry } from "./atom-registry";
import { mobilePreferencesAtom } from "./preferences";
import { environmentServerConfigsAtom, serverEnvironment } from "./server";
import { workspaceConnections } from "./workspace";

export type { ActiveBotTarget, BotEnvironmentSnapshot };

const TRANSIENT_RECONNECT_STATES = new Set(["connecting", "reconnecting"]);

/**
 * The environment the Bot page and its header entry last targeted. Shared so opening the Bot from
 * a thread lands on that thread's environment instead of whichever one happens to come first.
 */
export const preferredBotEnvironmentIdAtom = Atom.make<EnvironmentId | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:preferred-bot-environment-id"),
);

export function setPreferredBotEnvironmentId(environmentId: EnvironmentId | null): void {
  appAtomRegistry.set(preferredBotEnvironmentIdAtom, environmentId);
}

/**
 * The live Home filter target for the Bot tab; `undefined` means fall back to the persisted
 * `mobilePreferencesAtom` filter. Once set, it stays authoritative so a stale preference write
 * cannot pin the tab to the previous environment.
 */
export const workspaceBotEnvironmentIdAtom = Atom.make<EnvironmentId | null | undefined>(
  undefined,
).pipe(Atom.keepAlive, Atom.withLabel("mobile:workspace-bot-environment-id"));

/** Mirrors a Home environment-filter change into the Bot tab and clears an explicit override. */
export function syncWorkspaceBotEnvironmentId(environmentId: EnvironmentId | null): void {
  Atom.batch(() => {
    appAtomRegistry.set(workspaceBotEnvironmentIdAtom, environmentId);
    appAtomRegistry.set(preferredBotEnvironmentIdAtom, null);
  });
}

/**
 * Picks the Bot tab's target: explicit override, Home filter, then any connected environment, each
 * tolerating transient reconnects for live hosts. Configured offline environments still yield a
 * target as a last resort so a dropped connection keeps the Bot tab instead of removing it.
 */
export function resolveActiveBotTarget(input: {
  readonly environments: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly connectionState: string;
  }>;
  readonly serverConfigs: ReadonlyMap<
    EnvironmentId,
    Pick<ServerConfig, "environment" | "settings">
  >;
  readonly preferredEnvironmentId: EnvironmentId | null;
  readonly workspaceEnvironmentId: EnvironmentId | null;
}): ActiveBotTarget | null {
  const { environments, serverConfigs, preferredEnvironmentId, workspaceEnvironmentId } = input;
  const connectionStateById = new Map<EnvironmentId, string>();
  for (const environment of environments) {
    connectionStateById.set(environment.environmentId, environment.connectionState);
  }
  const targetFor = (
    environmentId: EnvironmentId | null,
    states: "connected" | "live" | "any",
  ): ActiveBotTarget | null => {
    if (environmentId === null) return null;
    const connectionState = connectionStateById.get(environmentId);
    if (connectionState === undefined) return null;
    if (states === "connected" && connectionState !== "connected") return null;
    if (
      states === "live" &&
      connectionState !== "connected" &&
      !TRANSIENT_RECONNECT_STATES.has(connectionState)
    ) {
      return null;
    }
    const config = serverConfigs.get(environmentId);
    if (config === undefined || config.settings.botEnabled !== true) return null;
    return {
      environmentId,
      label: config.environment.label,
      settings: config.settings,
    };
  };
  return (
    targetFor(preferredEnvironmentId, "live") ??
    targetFor(workspaceEnvironmentId, "live") ??
    environments
      .map((environment) => targetFor(environment.environmentId, "connected"))
      .find((target): target is ActiveBotTarget => target !== null) ??
    environments
      .map((environment) => targetFor(environment.environmentId, "live"))
      .find((target): target is ActiveBotTarget => target !== null) ??
    targetFor(preferredEnvironmentId, "any") ??
    targetFor(workspaceEnvironmentId, "any") ??
    environments
      .map((environment) => targetFor(environment.environmentId, "any"))
      .find((target): target is ActiveBotTarget => target !== null) ??
    null
  );
}

/** Every connected environment with Bot enabled, in listing order. */
export const activeBotTargetsAtom = Atom.make((get): ReadonlyArray<ActiveBotTarget> => {
  const environments = get(workspaceConnections.environmentsAtom);
  const configs = get(environmentServerConfigsAtom);
  const targets: ActiveBotTarget[] = [];
  for (const environment of environments) {
    if (environment.connectionState !== "connected") continue;
    const config = configs.get(environment.environmentId);
    if (config?.settings.botEnabled === true) {
      targets.push({
        environmentId: environment.environmentId,
        label: config.environment.label,
        settings: config.settings,
      });
    }
  }
  return targets;
}).pipe(Atom.withLabel("mobile:active-bot-targets"));

/**
 * The Bot tab's workspace target: the live Home filter once set, otherwise the persisted one,
 * and `undefined` while preferences are still loading so the Bot screen can release its fallback.
 */
export const effectiveWorkspaceBotEnvironmentIdAtom = Atom.make(
  (get): EnvironmentId | null | undefined => {
    const liveWorkspaceEnvironmentId = get(workspaceBotEnvironmentIdAtom);
    if (liveWorkspaceEnvironmentId !== undefined) return liveWorkspaceEnvironmentId;
    const preferences = get(mobilePreferencesAtom);
    return AsyncResult.isSuccess(preferences)
      ? (preferences.value.threadListFilters?.environmentId ?? null)
      : undefined;
  },
).pipe(Atom.withLabel("mobile:effective-workspace-bot-environment-id"));

/** The single environment the Bot tab renders, falling back as described in the resolver. */
export const activeBotTargetAtom = Atom.make((get): ActiveBotTarget | null => {
  const environments = get(workspaceConnections.environmentsAtom);
  const serverConfigs = get(environmentServerConfigsAtom);
  const preferredEnvironmentId = get(preferredBotEnvironmentIdAtom);
  const workspaceEnvironmentId = get(effectiveWorkspaceBotEnvironmentIdAtom) ?? null;
  return resolveActiveBotTarget({
    environments,
    serverConfigs,
    preferredEnvironmentId,
    workspaceEnvironmentId,
  });
}).pipe(Atom.withLabel("mobile:active-bot-target"));

export const activeBotEnabledAtom = Atom.make((get): boolean => {
  return get(activeBotTargetAtom) !== null;
}).pipe(Atom.withLabel("mobile:active-bot-enabled"));

export const activeBotNameAtom = Atom.make((get): string => {
  const target = get(activeBotTargetAtom);
  return target !== null ? effectiveBotName(target.settings.botName) : DEFAULT_BOT_NAME;
}).pipe(Atom.withLabel("mobile:active-bot-name"));

export const activeBotIconAtom = Atom.make((get): BotIconId => {
  return get(activeBotTargetAtom)?.settings.botIcon ?? DEFAULT_BOT_ICON;
}).pipe(Atom.withLabel("mobile:active-bot-icon"));

export function useActiveBotTargets(): ReadonlyArray<ActiveBotTarget> {
  return useAtomValue(activeBotTargetsAtom);
}

export function useActiveBotTarget(): ActiveBotTarget | null {
  return useAtomValue(activeBotTargetAtom);
}

export function useActiveBotEnabled(): boolean {
  return useAtomValue(activeBotEnabledAtom);
}

export function useActiveBotName(): string {
  return useAtomValue(activeBotNameAtom);
}

export function useActiveBotIcon(): BotIconId {
  return useAtomValue(activeBotIconAtom);
}

export function usePreferredBotEnvironmentId(): EnvironmentId | null {
  return useAtomValue(preferredBotEnvironmentIdAtom);
}

export function useWorkspaceBotEnvironmentId(): EnvironmentId | null | undefined {
  return useAtomValue(effectiveWorkspaceBotEnvironmentIdAtom);
}

const EMPTY_BOT_ROUTER_OVERVIEW_ATOM = Atom.make(
  AsyncResult.success<BotRouterOverviewSnapshot | null>(null),
).pipe(Atom.withLabel("mobile:bot-router-overview:empty"));

export function activeBotPendingDecisionCount(
  overview: BotRouterOverviewSnapshot | null | undefined,
): number {
  return resolveBotPendingDecisionCount(overview);
}

export function useActiveBotPendingCount(environmentId?: EnvironmentId | null): number {
  const target = useActiveBotTarget();
  const targetEnvironmentId =
    environmentId !== undefined ? environmentId : (target?.environmentId ?? null);
  const environments = useAtomValue(workspaceConnections.environmentsAtom);
  const connected =
    targetEnvironmentId !== null &&
    environments.some(
      (environment) =>
        environment.environmentId === targetEnvironmentId &&
        environment.connectionState === "connected",
    );
  const queryAtom =
    connected && targetEnvironmentId !== null
      ? serverEnvironment.botRouterOverview({ environmentId: targetEnvironmentId, input: {} })
      : EMPTY_BOT_ROUTER_OVERVIEW_ATOM;
  const result = useAtomValue(
    queryAtom as Atom.Atom<AsyncResult.AsyncResult<BotRouterOverviewSnapshot | null, unknown>>,
  );
  return activeBotPendingDecisionCount(AsyncResult.isSuccess(result) ? result.value : null);
}

export function useBotEnvironmentSnapshot(
  environmentId: EnvironmentId | null,
): BotEnvironmentSnapshot | null {
  const environments = useAtomValue(workspaceConnections.environmentsAtom);
  const serverConfigs = useAtomValue(environmentServerConfigsAtom);
  if (environmentId === null) return null;
  const environment = environments.find((candidate) => candidate.environmentId === environmentId);
  return {
    present: environment !== undefined,
    connectionState: environment?.connectionState ?? null,
    config: serverConfigs.get(environmentId),
  };
}
