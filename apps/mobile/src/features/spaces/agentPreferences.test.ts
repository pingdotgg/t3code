import { EnvironmentId, ProjectId, ThreadId } from "@t2code/contracts";
import { SpacePageId } from "@t2code/contracts/spaces";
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
