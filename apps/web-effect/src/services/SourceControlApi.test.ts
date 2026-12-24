import {
  appendPullRequestRefreshLog,
  EMPTY_PULL_REQUEST_REFRESH_LOG,
  type PullRequestRefreshLog,
} from "@t3tools/client-runtime/state/pull-requests";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { type PullRequestRefreshEvent } from "@t3tools/contracts/pullRequest";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { refreshesConcerning } from "./SourceControlApi.ts";

const reference = { projectId: ProjectId.make("app"), repository: "acme/app", number: 7 };

it.effect("a pull request's panel hears only the refreshes that can concern it", () =>
  Effect.gen(function* () {
    const events: ReadonlyArray<PullRequestRefreshEvent> = [
      { revision: 1 },
      { revision: 2, scope: { reference: { ...reference, number: 8 } } },
      { revision: 3, scope: { reference } },
      { revision: 4, scope: { reference: { ...reference, repository: "acme/other" } } },
    ];
    const logs: Array<PullRequestRefreshLog> = [];
    let log = EMPTY_PULL_REQUEST_REFRESH_LOG;
    for (const event of events) {
      log = appendPullRequestRefreshLog(log, event);
      logs.push(log);
    }
    const heard = yield* Stream.runCollect(
      refreshesConcerning(Stream.fromIterable(logs), reference),
    );
    assert.deepStrictEqual(heard, [3]);
  }),
);
