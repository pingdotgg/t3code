import { ThreadId } from "@t3tools/contracts";
import { assert, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ThreadApiFixtures from "../services/ThreadApi.test-fixtures.ts";
import { RestoreThreadBranch, ThreadViewMessage } from "./ThreadView.ts";

const threadId = ThreadId.make("thread-1");

layer(
  RestoreThreadBranch.layer.pipe(
    Layer.provideMerge(ThreadApiFixtures.makeMemory({ switchRefFailure: "local changes" })),
  ),
)("RestoreThreadBranch", (it) => {
  it.effect("reports a refused checkout in the server's words, as apps/web's toast", () =>
    Effect.gen(function* () {
      const result = yield* RestoreThreadBranch.make({
        threadId,
        cwd: "/repo",
        branch: "feature",
      }).effect;
      assert.deepStrictEqual(
        result,
        ThreadViewMessage.FailedRestoreBranch({ stage: "checkout", description: "local changes" }),
      );
    }),
  );
});
