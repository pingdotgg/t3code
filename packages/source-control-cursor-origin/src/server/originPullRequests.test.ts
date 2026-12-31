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

describe("getChangeRequestBody", () => {
  it.effect("reads the description from Origin again, not from the last second's read", () =>
    Effect.gen(function* () {
      let body = "Intro";
      const provider = yield* OriginPullRequestProvider.make.pipe(
        Effect.provideService(OriginCli.OriginCli, {
          api: (_input, schema) =>
            Schema.decodeEffect(schema)({
              number: 1,
              title: "One",
              body,
              head: { ref: "feature", sha: "a" },
              base: { ref: "main", sha: "b" },
              webUrl: "https://cursor.com/codebase/acme/web/pull/1",
            }).pipe(Effect.orDie),
          execute: () => Effect.succeed(""),
          viewer: () => Effect.succeed("octocat"),
          personalNamespace: () => Effect.succeed("acme"),
          resolveRepository: () => Effect.succeed("acme/web"),
        }),
      );
      const read = provider.getChangeRequestBody!({
        cwd: "/repo",
        repository: "acme/web",
        host: "origin.cursor.com",
        number: 1,
      });
      assert.strictEqual(yield* read, "Intro");
      body = "Intro\n\nSummary by a bot";
      assert.strictEqual(yield* read, body);
    }),
  );
});
