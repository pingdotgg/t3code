import {
  withSeenRevision,
  withSpaceAgentReviewState,
  type SpaceAgentReviewMemory,
  type SpaceAgentReviewState,
  type SpaceAskTarget,
  type SpaceAskTargetMemory,
  type SpaceRowRunTargetMemory,
} from "@t2code/client-runtime/spaces";
import type { EnvironmentId } from "@t2code/contracts/baseSchemas";
import type { SpacePageId } from "@t2code/contracts/spaces";

import type { Preferences } from "../../persistence/mobile-preferences";

type AgentPreferenceKeys =
  | "spacesSeenRevisions"
  | "spacesAskTargets"
  | "spacesAgentReviews"
  | "spacesRowRunTargets";

export interface AgentPreferenceStore {
  readonly load: () => Promise<Pick<Preferences, AgentPreferenceKeys>>;
  readonly update: (
    transform: (
      current: Pick<Preferences, AgentPreferenceKeys>,
    ) => Pick<Preferences, AgentPreferenceKeys>,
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

/** What this device remembers about Spaces pages it showed and sessions it asked, agent runs it reviewed and where its row runs went. */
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
    readAgentReviews: async (): Promise<SpaceAgentReviewMemory | undefined> =>
      (await store.load()).spacesAgentReviews,
    recordAgentReview: (key: string, state: SpaceAgentReviewState) =>
      store.update((current) => ({
        spacesAgentReviews: withSpaceAgentReviewState(current.spacesAgentReviews ?? {}, key, state),
      })),
    readRowRunTargets: async (): Promise<SpaceRowRunTargetMemory | undefined> =>
      (await store.load()).spacesRowRunTargets,
    recordRowRunTarget: (environmentId: EnvironmentId, target: SpaceAskTarget) =>
      store.update((current) => ({
        spacesRowRunTargets: { ...current.spacesRowRunTargets, [environmentId]: target },
      })),
  };
}

export const agentPreferences = createAgentPreferences();
