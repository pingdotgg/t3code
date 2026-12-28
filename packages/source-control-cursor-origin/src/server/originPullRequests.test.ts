import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as OriginCli from "./OriginCli.ts";
import * as OriginPullRequestProvider from "./OriginPullRequestProvider.ts";
import { checksState, originCheck, pullReference } from "./originPullRequests.ts";

const run = (status: string, conclusion?: string) =>
  originCheck({ name: `${status}-${conclusion ?? ""}`, status, conclusion });

describe("checksState", () => {
  it("rolls up Origin check runs", () => {
    assert.strictEqual(checksState([]), null);
    assert.strictEqual(
      checksState([run("completed", "success"), run("completed", "skipped")]),
      "passing",
    );
    assert.strictEqual(checksState([run("completed", "success"), run("in_progress")]), "pending");
    assert.strictEqual(
      checksState([run("completed", "success"), run("completed", "cancelled")]),
      "failing",
    );
    assert.strictEqual(
      checksState([run("in_progress"), run("completed", "action_required")]),
      "failing",
    );
  });
});

describe("originCheck", () => {
  it("tells a run updated in place from the attempt it replaced", () => {
    const attempt = (updatedAt?: string, checksTruncated = false) =>
      originCheck(
        {
          id: "run-1",
          name: "ci",
          status: "completed",
          conclusion: "success",
          updatedAt,
        },
        checksTruncated,
      ).attemptFingerprint;
    const first = attempt("2026-10-08T04:06:10Z");
    assert.isDefined(first);
    assert.notStrictEqual(attempt("2026-10-08T04:08:10Z"), first);
    assert.isUndefined(attempt());
    assert.isUndefined(attempt("2026-10-08T04:06:10Z", true));
  });
});

it.effect("reports a dismissal that precedes a bot edit while the watch reads comments", () =>
  Effect.gen(function* () {
    const createdAt = "2026-10-08T04:06:10Z";
    const updatedAt = "2026-10-08T04:08:10Z";
    let dismissed = false;
    const api: OriginCli.OriginCli["Service"]["api"] = (input, schema) =>
      Effect.gen(function* () {
        const decode = (data: unknown) => Schema.decodeEffect(schema)(data).pipe(Effect.orDie);
        if (input.operation === "listComments") {
          yield* Effect.yieldNow;
          dismissed = true;
          return yield* decode({
            comments: [
              {
                id: "bot",
                author: { app: { displayName: "bot" } },
                body: "Done",
                createdAt,
                updatedAt,
              },
            ],
          });
        }
        if (input.operation === "listReviews") {
          const dismissal = dismissed ? { dismissedAt: "2026-10-08T04:07:10Z" } : null;
          return yield* decode({
            reviews: [{ id: "review", verdict: "approve", submittedAt: createdAt, dismissal }],
          });
        }
        if (input.operation === "listCommits") return yield* decode({ commits: [] });
        return yield* decode({
          number: 7,
          title: "PR",
          webUrl: "https://cursor.com/codebase/acme/web/pull/7",
          head: { ref: "topic" },
          base: { ref: "main" },
        });
      });
    const provider = yield* OriginPullRequestProvider.make.pipe(
      Effect.provideService(OriginCli.OriginCli, {
        api,
        execute: () => Effect.succeed("{}"),
        viewer: () => Effect.succeed("agent"),
        personalNamespace: () => Effect.succeed("acme"),
        resolveRepository: () => Effect.succeed("acme/web"),
      }),
    );
    const { comments } = yield* provider.getChangeRequestActivity(
      { cwd: "/repo", repository: "acme/web", host: "origin.cursor.com", number: 7 },
      "conversation",
    );
    assert.strictEqual(comments.find((c) => c.id === "bot")?.editedAt, updatedAt);
    assert.strictEqual(comments.find((c) => c.id === "review")?.reviewState, "DISMISSED");
  }),
);

describe("pullReference", () => {
  it("separates pull request numbers, Origin links, and branches", () => {
    assert.deepStrictEqual(pullReference("42"), { repository: null, number: 42 });
    assert.deepStrictEqual(pullReference(" #42 "), { repository: null, number: 42 });
    assert.deepStrictEqual(pullReference("https://cursor.com/codebase/Acme/Web/pull/7"), {
      repository: "acme/web",
      number: 7,
    });
    for (const branch of ["123/fix", "feature/pull/42", "https://github.com/acme/web/pull/7"])
      assert.deepStrictEqual(pullReference(branch), { repository: null, number: null });
  });
});
