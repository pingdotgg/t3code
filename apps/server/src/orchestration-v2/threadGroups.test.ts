import { ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { assert, it } from "vite-plus/test";
import { joinedGroupPinKey, newGroupFor } from "./threadGroups.ts";

it("keeps a Myanmar vowel sign with its letter when the name is cut", () => {
  const group = newGroupFor({
    title: `${"a".repeat(79)}ပါ`,
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: ThreadId.make("thread-1"),
    },
  });
  assert.equal(group?.name, "a".repeat(79));
});

it("pins a thread joining a pinned or settled group at the group's place", () => {
  const lineage = {
    parentThreadId: null,
    relationshipToParent: null,
    rootThreadId: ThreadId.make("thread-1"),
  };
  const member = (
    pinOrderKey: string | null,
    state: "pinned" | "settled" | "active" | "archived",
  ) => ({
    lineage,
    pinOrderKey,
    pinnedAt: state === "pinned" || state === "archived" ? DateTime.makeUnsafe(0) : null,
    settledOverride: state === "settled" ? ("settled" as const) : null,
    archivedAt: state === "archived" ? DateTime.makeUnsafe(0) : null,
  });
  // Clients list a group at its first key, so a settled group comes back above "o", not below it.
  const restored = joinedGroupPinKey([member("m", "settled"), member("q", "settled")], ["o", "t"]);
  assert.isTrue(restored! > "m" && restored! < "o", String(restored));
  // Archiving keeps a pin, but an archived thread (a fork's source) no longer lists the group.
  assert.isUndefined(joinedGroupPinKey([member("m", "archived")], []));
  // Clients list an older keyless member at "mn", so a keyed newcomer ("mi") would sort above it.
  assert.isNull(joinedGroupPinKey([member("m", "pinned"), member(null, "active")], ["m", "mp"]));
  assert.isString(joinedGroupPinKey([member("m", "pinned"), member(null, "settled")], ["m"]));
});
