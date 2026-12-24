import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { CommandId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { expect } from "e2e";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";

import { T3_HOME } from "../e2e.config.ts";
import { rpcClient, runPromise, test, WEB } from "./t3.ts";

const archive = Effect.fn("scenario.archive")(
  function* (origin: string, threadId: string) {
    const client = yield* rpcClient(T3_HOME, origin);
    const random = yield* SecureRandom.SecureRandom;
    yield* client["orchestration.dispatchCommand"]({
      type: "thread.archive",
      commandId: CommandId.make(yield* random.uuidV4()),
      threadId: ThreadId.make(threadId),
    });
  },
  Effect.scoped,
  Effect.provide(NodeCrypto.layer),
);

test("A link to an archived thread opens its conversation", WEB, async ({ t3, app, screen }) => {
  const project = await t3.project("demo");
  const thread = await t3.thread({
    project,
    title: "Archived conversation",
    messages: ["what did we decide"],
  });
  await runPromise(archive(app.baseUrl ?? "", thread.threadId));

  await t3.open(thread);

  await expect(screen.getByText("what did we decide")).toBeVisible();
  await app.screenshot("archived-thread-link");
});
