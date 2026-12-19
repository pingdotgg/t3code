import { ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { appThread } from "@t3tools/provider-testing/adapterHarness";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { titleAtTurnStart } from "./sessionTitle.ts";

const thread = (title: string, titleRenamed?: boolean) => ({
  ...appThread({
    threadId: ThreadId.make("thread:session-title"),
    modelSelection: { instanceId: ProviderInstanceId.make("opencode"), model: "a/b" },
    now: DateTime.makeUnsafe(0),
    title,
  }),
  ...(titleRenamed === undefined ? {} : { titleRenamed }),
});

describe("titleAtTurnStart", () => {
  it("adopts a rename made in OpenCode while T3 was not listening", () => {
    expect(
      titleAtTurnStart({ native: "Renamed", synced: "Old", appThread: thread("Old") }),
    ).toEqual({ adopt: "Renamed" });
    // It wins over a T3 rename that was never written.
    expect(
      titleAtTurnStart({ native: "Renamed", synced: "Old", appThread: thread("Mine", true) }),
    ).toEqual({ adopt: "Renamed" });
  });

  it("writes a T3 rename the session has not received", () => {
    expect(
      titleAtTurnStart({ native: "Old", synced: "Old", appThread: thread("Mine", true) }),
    ).toEqual({ write: "Mine" });
    // A thread renamed before T3 recorded what the session holds has nothing to compare against.
    expect(
      titleAtTurnStart({ native: "Old", synced: undefined, appThread: thread("Mine", true) }),
    ).toEqual({ write: "Mine" });
  });

  it("leaves a seed or generated title to OpenCode", () => {
    expect(
      titleAtTurnStart({ native: "New session", synced: undefined, appThread: thread("Seed") }),
    ).toBeUndefined();
    expect(
      titleAtTurnStart({ native: "Same", synced: "Old", appThread: thread("Same") }),
    ).toBeUndefined();
  });
});
