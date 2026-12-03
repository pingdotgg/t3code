import { assert, layer } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { Component, Query } from "effect/ui";

import * as SourceControlApiFixtures from "../../services/SourceControlApi.test-fixtures.ts";
import { memoryEnvironmentId } from "../../services/T3Server.test-fixtures.ts";
import { CheckPullRequestHead } from "./pullRequestWrites.ts";

const reference = {
  environmentId: memoryEnvironmentId,
  projectId: ProjectId.make("proj-1"),
  host: "github.com",
  repository: "pingdotgg/t3code",
  number: 142,
};
type Checked = Effect.Success<ReturnType<typeof CheckPullRequestHead.make>["effect"]>;
const headOf = (message: Checked) =>
  Component.isNoop(message) ? "noop" : message._tag === "CheckedPullRequestHead" ? message : null;

layer(
  CheckPullRequestHead.layer.pipe(
    Layer.provideMerge(Layer.mergeAll(SourceControlApiFixtures.layerMemory, Query.layer())),
  ),
)("CheckPullRequestHead", (it) => {
  // A background refresh never swaps the head under a reader: a moved head is only reported.
  it.effect("reports a head that moved under the reader", () =>
    Effect.gen(function* () {
      const result = headOf(
        yield* CheckPullRequestHead.make({ reference, shownHeadSha: "older" }).effect,
      );
      assert(result !== null && result !== "noop");
      assert.isTrue(result.headChanged);
      assert.strictEqual(result.read.detail.headSha, "deadbeef142");
    }),
  );

  it.effect("stores a read whose head is the shown one", () =>
    Effect.gen(function* () {
      const result = headOf(
        yield* CheckPullRequestHead.make({ reference, shownHeadSha: "deadbeef142" }).effect,
      );
      assert(result !== null && result !== "noop");
      assert.isFalse(result.headChanged);
    }),
  );

  it.effect("shows nothing for a failed background read", () =>
    Effect.gen(function* () {
      assert.strictEqual(
        headOf(
          yield* CheckPullRequestHead.make({
            reference: { ...reference, number: 9999 },
            shownHeadSha: "deadbeef142",
          }).effect,
        ),
        "noop",
      );
    }),
  );
});
