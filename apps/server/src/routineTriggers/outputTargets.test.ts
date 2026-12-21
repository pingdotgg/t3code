import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as TeamRelayBots from "../teamRelay/TeamRelayBots.ts";
import * as BotRuntime from "../botRuntime.ts";
import * as RoutineOutputs from "./RoutineOutputs.ts";

it.effect("routine outputs post PR comments through the forge and relay posts as the bot", () =>
  Effect.gen(function* () {
    const comments: Array<unknown> = [];
    const relayPosts: Array<unknown> = [];
    const targets = RoutineOutputs.makeOutputTargets();
    yield* Effect.void.pipe(
      Effect.provide(
        BotRuntime.layerRoutineOutputTargets.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(RoutineOutputs.RoutineOutputTargets, targets),
              Layer.mock(PullRequestService.PullRequestService)({
                comment: (input) => Effect.sync(() => void comments.push(input)),
                pollsChecks: () => false,
              }),
              Layer.mock(TeamRelayBots.TeamRelayBots)({
                channel: undefined as never,
                postToGroup: (input) => Effect.sync(() => void relayPosts.push(input)),
              }),
            ),
          ),
        ),
      ),
    );
    const fns = targets.get();
    yield* fns.prComment!({ projectId: "project-1", repo: "acme/app", pr: 7, text: "LGTM" });
    yield* fns.teamRelayPost!({
      botId: "bot-1",
      groupId: "g1",
      text: "Report",
      hops: 1,
      threadId: "thread-1",
    });
    assert.deepEqual(comments, [
      {
        projectId: "project-1",
        host: "github.com",
        repository: "acme/app",
        number: 7,
        body: "LGTM",
      },
    ]);
    assert.deepEqual(relayPosts, [{ botId: "bot-1", groupId: "g1", text: "Report", hops: 1 }]);
  }),
);
