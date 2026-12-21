import { expect, it } from "vite-plus/test";

import { queuedEditDraftKey, threadOwnedDraftKeys } from "./queuedEditDraftKey.ts";

it("selects a thread's own, queued-edit and prefixed drafts, not a sibling's", () => {
  const owned = [
    "env:thread-1",
    queuedEditDraftKey("env:thread-1", "run-1"),
    `env:question-"thread-1"-request`,
  ];
  const others = [
    "env:thread-1-child",
    queuedEditDraftKey("env:thread-1-child", "run-1"),
    `env:question-"thread-1-child"-request`,
  ];

  expect(
    threadOwnedDraftKeys([...owned, ...others], "env:thread-1", [`env:question-"thread-1"-`]),
  ).toEqual(owned);
});
