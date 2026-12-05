import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { retainPendingComposerMenuItems } from "./composerMenuResults";
import { describe, expect, it } from "vite-plus/test";

import {
  groupComposerCommandItems,
  composerSuggestionOptionId,
  type ComposerCommandItem,
} from "./ComposerCommandMenu";

describe("groupComposerCommandItems", () => {
  it("keeps mention groups in the same order when match ranking changes", () => {
    const path = {
      id: "path:src",
      type: "path",
      label: "src",
      description: "",
      path: "src",
      pathKind: "directory",
      searchTarget: { environmentId: null, cwd: null, query: "src" },
    } satisfies ComposerCommandItem;
    const thread = {
      id: "thread:src",
      type: "thread",
      label: "src",
      description: "",
      thread: { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("thread") },
    } satisfies ComposerCommandItem;
    expect(groupComposerCommandItems([path, thread], "path").map((group) => group.key)).toEqual([
      "threads",
      "paths",
    ]);
    expect(groupComposerCommandItems([thread, path], "path").map((group) => group.key)).toEqual([
      "threads",
      "paths",
    ]);
  });
});

it("retains the settled mention list until search completes, scoped to the open menu", () => {
  const previous = { scope: "env:/repo:thread:0", items: [{ id: "file" }, { id: "thread" }] };
  const partial = [{ id: "thread" }];
  expect(retainPendingComposerMenuItems(previous, previous.scope, partial, true)).toBe(
    previous.items,
  );
  expect(retainPendingComposerMenuItems(previous, previous.scope, partial, false)).toBe(partial);
  expect(retainPendingComposerMenuItems(previous, "other-repo", [], true)).toEqual([]);
});
