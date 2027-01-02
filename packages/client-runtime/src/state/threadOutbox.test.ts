import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { expect, it } from "vite-plus/test";

import { nextQueuedMessages } from "./threadOutbox.ts";

it("sends one message per thread at a time, in the order they were written", () => {
  const message = (environmentId: string, threadId: string, text: string) => ({
    environmentId: EnvironmentId.make(environmentId),
    threadId: ThreadId.make(threadId),
    text,
  });
  const queued = [
    message("laptop", "a", "first"),
    message("laptop", "a", "second"),
    message("laptop", "b", "other thread"),
    message("server", "a", "other machine"),
  ];
  expect(nextQueuedMessages(queued).map(({ text }) => text)).toEqual([
    "first",
    "other thread",
    "other machine",
  ]);
});
