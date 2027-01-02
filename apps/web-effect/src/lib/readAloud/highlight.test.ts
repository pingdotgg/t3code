import { assert, it } from "@effect/vitest";

import { createRevealers } from "./highlight.ts";

it("Jump to current reaches the spoken reply's timeline with a side chat open, as apps/web (#50168)", () => {
  const revealers = createRevealers();
  const revealed: Array<string> = [];
  const timeline = (threadKey: string) => (id: string) => {
    if (!id.startsWith(`${threadKey}:`)) return false;
    revealed.push(id);
    return true;
  };
  revealers.add(timeline("env:main"));
  // The side chat's timeline mounts after the main one.
  const closeSideChat = revealers.add(timeline("env:side"));

  assert.isTrue(revealers.reveal("env:main:reply-1"));
  assert.isTrue(revealers.reveal("env:side:reply-2"));
  closeSideChat();
  assert.isFalse(revealers.reveal("env:side:reply-2"));
  assert.deepStrictEqual(revealed, ["env:main:reply-1", "env:side:reply-2"]);
});
