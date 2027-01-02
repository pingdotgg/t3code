import { assert, it, layer } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import * as Component from "effect/ui/Component";
import * as Query from "effect/ui/Query";

import { SourceControlApi } from "../../services/SourceControlApi.ts";
import { PlayServers, sourceControlPlayApp } from "../../../testkit/PlayApp.ts";
import { LOCAL_ENVIRONMENT_ID } from "../../../testkit/fixtures/ViewModels.ts";
import { CheckPullRequestHead, PrefetchPullRequest, trimCommentBody } from "./pullRequestWrites.ts";

const reference = {
  environmentId: LOCAL_ENVIRONMENT_ID,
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
    Layer.provideMerge(Layer.mergeAll(sourceControlPlayApp(), Query.layer())),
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
      assert.deepStrictEqual((yield* PlayServers).primary.misses.splice(0), [
        "local: pull request #9999, which the host does not hold",
      ]);
    }),
  );
});

// apps/web's row prefetch: resting on a row reads its detail, never the larger activity.
it.effect("a row the pointer rests on reads its detail but not its activity", () => {
  const reads: Array<string> = [];
  const recorded = Layer.effect(
    SourceControlApi,
    Effect.map(Effect.service(SourceControlApi), (api) => ({
      ...api,
      pullRequestDetail: (ref: Parameters<typeof api.pullRequestDetail>[0]) => {
        reads.push("detail");
        return api.pullRequestDetail(ref);
      },
      pullRequestActivity: (ref: Parameters<typeof api.pullRequestActivity>[0]) => {
        reads.push("activity");
        return api.pullRequestActivity(ref);
      },
    })),
  ).pipe(Layer.provideMerge(sourceControlPlayApp()));
  return Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(PrefetchPullRequest.make({ reference }).effect);
    yield* TestClock.adjust("150 millis");
    yield* Fiber.join(fiber);
    assert.deepStrictEqual(reads, ["detail"]);
  }).pipe(
    Effect.provide(
      PrefetchPullRequest.layer.pipe(Layer.provideMerge(Layer.mergeAll(recorded, Query.layer()))),
    ),
  );
});

it("a comment that opens with indented code keeps its indentation, as apps/web (#53889)", () => {
  assert.strictEqual(
    trimCommentBody("\n    const name = user.name;\n    return name;\n\n"),
    "    const name = user.name;\n    return name;",
  );
});
