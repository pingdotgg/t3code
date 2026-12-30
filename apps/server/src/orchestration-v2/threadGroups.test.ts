import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { assert, it } from "vite-plus/test";
import { newGroupFor } from "./threadGroups.ts";

it("keeps a Myanmar vowel sign with its letter when the name is cut", () => {
  const group = newGroupFor({
    id: ThreadId.make("thread-1"),
    title: `${"a".repeat(79)}ပါ`,
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: ThreadId.make("thread-1"),
    },
  });
  assert.equal(group?.name, "a".repeat(79));
});
