import type { AgentMoodSummary } from "@dume/client-runtime/state/agent-mood";
import { expect, it } from "vite-plus/test";

import { nextPlayKey } from "./sidebarMascot.logic";

const needsYou = (...needsYouKeys: string[]): AgentMoodSummary => ({
  mood: "needs-you",
  count: needsYouKeys.length,
  asleepReason: null,
  needsYouKeys,
});
const working: AgentMoodSummary = {
  mood: "working",
  count: 1,
  asleepReason: null,
  needsYouKeys: [],
};

it("chirps again only when another thread starts to need the user", () => {
  expect(nextPlayKey(3, needsYou("a"), needsYou("a", "b"))).toBe(4);
  // One was answered as another asked, so the count alone would miss it.
  expect(nextPlayKey(3, needsYou("a"), needsYou("b"))).toBe(4);
  expect(nextPlayKey(3, needsYou("a", "b"), needsYou("a"))).toBe(3);
  expect(nextPlayKey(3, needsYou("a"), needsYou("a"))).toBe(3);
  expect(nextPlayKey(3, working, needsYou("a"))).toBe(3);
  expect(nextPlayKey(3, needsYou("a"), working)).toBe(3);
});
