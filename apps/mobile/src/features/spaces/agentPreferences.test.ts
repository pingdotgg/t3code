import { EnvironmentId, ProjectId, ThreadId } from "@t2code/contracts/baseSchemas";
import { SpacePageId } from "@t2code/contracts/spaces";
import { spaceAgentReviewKey } from "@t2code/client-runtime/spaces";
import { expect, it } from "vite-plus/test";

import type { Preferences } from "../../persistence/mobile-preferences";
import {
  activityBase,
  createAgentPreferences,
  spacesSeenKey,
  type AgentPreferenceStore,
} from "./agentPreferences";

const environmentId = EnvironmentId.make("env-a");
const pageId = SpacePageId.make("page-a");

function fakeStore(initial: Preferences = {}) {
  let held: Preferences = initial;
  const store: AgentPreferenceStore = {
    load: async () => held,
    update: async (transform) => {
      held = { ...held, ...transform(held) };
      return held;
    },
  };
  return { store, held: () => held };
}

it("lights up nothing on a first visit and counts from the last seen revision after", async () => {
  const { store } = fakeStore();
  const preferences = createAgentPreferences(store);
  const key = spacesSeenKey(environmentId, pageId);
  expect(activityBase(await preferences.readSeenRevision(key), 7)).toBe(7);
  await preferences.recordSeenRevision(key, 7);
  expect(activityBase(await preferences.readSeenRevision(key), 9)).toBe(7);
  expect(activityBase(null, null)).toBeNull();
});

it("keeps the 200 most recently seen pages", async () => {
  const { store, held } = fakeStore();
  const preferences = createAgentPreferences(store);
  for (let index = 0; index < 205; index++)
    await preferences.recordSeenRevision(`k${index}`, index);
  await preferences.recordSeenRevision("k3", 99);
  const seen = held().spacesSeenRevisions ?? {};
  expect(Object.keys(seen)).toHaveLength(200);
  expect(seen["k3"]).toBe(99);
  expect(seen["k4"]).toBeUndefined();
  expect(seen["k204"]).toBe(204);
});

it("remembers the session each environment's asks went to", async () => {
  const { store } = fakeStore();
  const preferences = createAgentPreferences(store);
  const other = EnvironmentId.make("env-b");
  await preferences.recordAskTarget(environmentId, {
    kind: "thread",
    threadId: ThreadId.make("t1"),
  });
  await preferences.recordAskTarget(other, { kind: "new", projectId: ProjectId.make("p1") });
  await preferences.recordAskTarget(environmentId, {
    kind: "thread",
    threadId: ThreadId.make("t2"),
  });
  expect(await preferences.readAskTargets()).toEqual({
    [environmentId]: { kind: "thread", threadId: "t2" },
    [other]: { kind: "new", projectId: "p1" },
  });
});

it("keeps each page's review decisions and the session row runs went to apart from asks", async () => {
  const { store, held } = fakeStore();
  const preferences = createAgentPreferences(store);
  const key = spaceAgentReviewKey(environmentId, pageId);
  await preferences.recordAgentReview(key, { run: "t:2:3", kept: [], rejected: [], done: true });
  await preferences.recordRowRunTarget(environmentId, {
    kind: "new",
    projectId: ProjectId.make("p1"),
  });
  await preferences.recordAskTarget(environmentId, {
    kind: "thread",
    threadId: ThreadId.make("t1"),
  });
  expect((await preferences.readAgentReviews())?.[key]?.done).toBe(true);
  expect(await preferences.readRowRunTargets()).toEqual({
    [environmentId]: { kind: "new", projectId: "p1" },
  });
  expect(held().spacesAskTargets).toEqual({ [environmentId]: { kind: "thread", threadId: "t1" } });
});

it("keeps the 200 most recently reviewed pages", async () => {
  const { store, held } = fakeStore();
  const preferences = createAgentPreferences(store);
  for (let index = 0; index < 205; index++)
    await preferences.recordAgentReview(`k${index}`, {
      run: "r",
      kept: [],
      rejected: [],
      done: false,
    });
  const reviews = held().spacesAgentReviews ?? {};
  expect(Object.keys(reviews)).toHaveLength(200);
  expect(reviews["k4"]).toBeUndefined();
  expect(reviews["k204"]).toBeDefined();
});
