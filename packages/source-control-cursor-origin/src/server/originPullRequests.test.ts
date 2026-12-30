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

it.effect("answers a pinned write with the head pushed a moment after the page's read", () =>
  Effect.gen(function* () {
    let sha = "seen";
    const provider = yield* OriginPullRequestProvider.make.pipe(
      Effect.provideService(OriginCli.OriginCli, {
        execute: () => Effect.succeed("[]"),
        viewer: () => Effect.succeed("mo"),
        personalNamespace: () => Effect.succeed("mo"),
        resolveRepository: () => Effect.succeed("acme/web"),
        api: (_input, schema) =>
          Schema.decodeEffect(Schema.fromJsonString(schema))(
            `{"number":7,"title":"Checkout","webUrl":"https://cursor.com/codebase/acme/web/pull/7","head":{"ref":"feature","sha":"${sha}"},"base":{"ref":"main"}}`,
          ).pipe(Effect.orDie),
      }),
    );
    const input = { cwd: "/repo", repository: "acme/web", host: "origin.cursor.com", number: 7 };
    yield* provider.getChangeRequestSummary!(input);
    sha = "pushed";
    const pinned = yield* provider.getViewerPermissions({ ...input, includeHead: true });
    assert.strictEqual(pinned.headSha, "pushed");
  }).pipe(Effect.scoped),
);
