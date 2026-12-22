import { assert, it } from "@effect/vitest";

import {
  mergeSubagentsKeys,
  proactiveOfferIn,
  subagentsKeyAlreadySeen,
  withProactiveOffer,
} from "./proactivePanels.ts";

it("records an offer in apps/web's right-panel store, keeping the thread's other fields (#52685)", () => {
  const store = {
    state: { byThreadKey: { "env:t1": { isOpen: false, surfaces: [] } } },
    version: 16,
  };
  const offered = withProactiveOffer(store, "env:t1", "proactivePullRequestsKey", "[1]");
  assert.strictEqual(proactiveOfferIn(offered, "env:t1", "proactivePullRequestsKey"), "[1]");
  assert.strictEqual(proactiveOfferIn(offered, "env:t1", "proactiveDiffTurnId"), null);
  assert.deepStrictEqual(offered.state, {
    byThreadKey: {
      "env:t1": { isOpen: false, surfaces: [], proactivePullRequestsKey: "[1]" },
    },
  });
});

it("counts a follow-up to an offered subagent as seen, so its closed tab stays closed, as apps/web (#52125)", () => {
  const spawned = "task-1|thread:child-1";
  const seen = mergeSubagentsKeys(null, spawned);
  assert.isTrue(subagentsKeyAlreadySeen(seen, "task-1|task-2|thread:child-1"));
  assert.isFalse(subagentsKeyAlreadySeen(seen, "task-1|thread:child-1,task-3|thread:child-2"));
  // A child dropping out of the key does not make it new again.
  assert.isTrue(
    subagentsKeyAlreadySeen(mergeSubagentsKeys(seen, "task-2|thread:child-1"), spawned),
  );
});
