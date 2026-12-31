import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as OriginCli from "./OriginCli.ts";
import * as OriginPullRequestProvider from "./OriginPullRequestProvider.ts";

it.effect("reads the host before a write, and shares one request when a pull request opens", () => {
  let body = "Loaded";
  let pullReads = 0;
  const cli = Layer.succeed(
    OriginCli.OriginCli,
    OriginCli.OriginCli.of({
      api: (input, schema) =>
        Effect.suspend(() => {
          if (input.operation !== "getPullRequest")
            return Schema.decodeEffect(schema)({ name: "web" });
          pullReads += 1;
          return Schema.decodeEffect(schema)({
            number: 1,
            title: "Title",
            body,
            head: { ref: "feature", sha: "head" },
            base: { ref: "main", sha: "base" },
            webUrl: "https://cursor.com/codebase/acme/web/pull/1",
          });
        }).pipe(Effect.orDie),
      execute: () => Effect.succeed("{}"),
      viewer: () => Effect.succeed("maria"),
      personalNamespace: () => Effect.succeed("maria"),
      resolveRepository: () => Effect.succeed("acme/web"),
    }),
  );
  return Effect.gen(function* () {
    const provider = yield* OriginPullRequestProvider.make;
    const ref = { cwd: "/w", host: "cursor.com", repository: "acme/web", number: 1 };
    const scope = { repository: ref.repository, number: ref.number };

    yield* provider.getChangeRequestChecks!(ref);
    yield* provider.forgetChangeRequestReads!(scope);
    yield* provider.getChangeRequest(ref);
    assert.strictEqual(pullReads, 1);

    body = "Teammate edit";
    yield* provider.forgetChangeRequestReads!({ ...scope, beforeWrite: true });
    assert.strictEqual((yield* provider.getChangeRequest(ref)).body, "Teammate edit");
  }).pipe(Effect.scoped, Effect.provide(cli));
});
