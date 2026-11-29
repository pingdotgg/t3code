import { DEFAULT_HOME_ID, EnvironmentId, type Home, HomeId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { threadGroupChoices } from "./homeGroups";

const environmentId = EnvironmentId.make("studio");
const home = (id: string, threadId: string | null, watching: ReadonlyArray<string> = []): Home => ({
  id: HomeId.make(id),
  name: id.toUpperCase(),
  threadId: threadId === null ? null : ThreadId.make(threadId),
  watchAll: false,
  watches: watching.map((watched) => ({
    environmentId,
    threadId: ThreadId.make(watched),
    reason: "requested" as const,
  })),
});
const thread = (threadId: string) => ({ environmentId, threadId: ThreadId.make(threadId) });

describe("threadGroupChoices", () => {
  const homes = [
    home(DEFAULT_HOME_ID, "home:main", ["a"]),
    home("on-free", "home:one"),
    home("on-watching", "home:two", ["a"]),
    home("off-watching", null, ["a"]),
    home("off-free", null),
  ];

  it("offers only groups that are on and not already watching, never the default Home", () => {
    expect(threadGroupChoices(homes, thread("a")).addTo).toEqual([
      { id: "on-free", name: "ON-FREE" },
    ]);
  });

  it("offers removal from every group watching the thread, on or off", () => {
    expect(threadGroupChoices(homes, thread("a")).removeFrom.map((group) => group.id)).toEqual([
      "on-watching",
      "off-watching",
    ]);
  });

  it("offers nothing for a Home's own thread", () => {
    expect(threadGroupChoices(homes, thread("home:one"))).toEqual({ addTo: [], removeFrom: [] });
  });
});
