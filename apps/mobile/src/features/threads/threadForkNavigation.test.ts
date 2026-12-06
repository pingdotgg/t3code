import { expect, it, vi } from "vite-plus/test";

import { watchShownPage } from "./threadForkNavigation";

type Route = { key: string; name: string; params?: object };

const navigation = vi.hoisted(() => ({ route: undefined as Route | undefined }));

vi.mock("../../lib/rootNavigation", () => ({
  rootNavigationRef: {
    isReady: () => navigation.route !== undefined,
    getCurrentRoute: () => navigation.route,
  },
}));
vi.mock("../../state/atom-registry", () => ({ appAtomRegistry: {} }));
vi.mock("../../state/threads", () => ({ environmentThreadShells: {} }));

const thread = (key: string, threadId: string): Route => ({
  key,
  name: "Thread",
  params: { environmentId: "env", threadId },
});

it.each([
  ["stays on the source chat", thread("detail", "source"), true],
  ["opens another chat in a new card", thread("pushed", "other"), false],
  ["picks another chat in the split-view sidebar", thread("detail", "next"), false],
  [
    "opens the inspector beside the chat",
    {
      ...thread("detail", "source"),
      params: { environmentId: "env", threadId: "source", inspector: "files" },
    },
    false,
  ],
])("a response fork opens only while the user %s", (_, after, stillShown) => {
  navigation.route = thread("detail", "source");
  const stillOnSourcePage = watchShownPage();
  navigation.route = after;
  expect(stillOnSourcePage()).toBe(stillShown);
});
