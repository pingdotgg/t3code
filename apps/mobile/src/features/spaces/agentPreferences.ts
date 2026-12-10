import {
  withSeenRevision,
  type SpaceAskTarget,
  type SpaceAskTargetMemory,
} from "@t2code/client-runtime/spaces";
import type { EnvironmentId } from "@t2code/contracts";
import type { SpacePageId } from "@t2code/contracts/spaces";

import type { Preferences } from "../../persistence/mobile-preferences";

export interface AgentPreferenceStore {
  readonly load: () => Promise<Pick<Preferences, "spacesSeenRevisions" | "spacesAskTargets">>;
  readonly update: (
    transform: (
      current: Pick<Preferences, "spacesSeenRevisions" | "spacesAskTargets">,
    ) => Pick<Preferences, "spacesSeenRevisions" | "spacesAskTargets">,
  ) => Promise<unknown>;
}

const preferenceStore: AgentPreferenceStore = {
  load: async () => (await import("../../persistence/imperative")).loadPreferences(),
  update: async (transform) =>
    (await import("../../persistence/imperative")).updatePreferences(transform),
};

export const spacesSeenKey = (environmentId: EnvironmentId, pageId: SpacePageId) =>
  `${environmentId}:${pageId}`;

/** The revision a page's highlights count from: the one last seen, else now (a first visit lights up nothing). */
export function activityBase(
  stored: number | null | undefined,
  current: number | null,
): number | null {
  return stored ?? current;
}

/** What this device remembers about Spaces pages it showed and sessions it asked. */
export function createAgentPreferences(store: AgentPreferenceStore = preferenceStore) {
  return {
    readSeenRevision: async (key: string): Promise<number | null> =>
      (await store.load()).spacesSeenRevisions?.[key] ?? null,
    recordSeenRevision: (key: string, revision: number) =>
      store.update((current) => ({
        spacesSeenRevisions: withSeenRevision(current.spacesSeenRevisions ?? {}, key, revision),
      })),
    readAskTargets: async (): Promise<SpaceAskTargetMemory | undefined> =>
      (await store.load()).spacesAskTargets,
    recordAskTarget: (environmentId: EnvironmentId, target: SpaceAskTarget) =>
      store.update((current) => ({
        spacesAskTargets: { ...current.spacesAskTargets, [environmentId]: target },
      })),
  };
}

export const agentPreferences = createAgentPreferences();
