import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as OriginCli from "./OriginCli.ts";
import * as OriginPullRequestProvider from "./OriginPullRequestProvider.ts";
import { checksState, originCheck, originFilesPatch, pullReference } from "./originPullRequests.ts";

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

describe("originFilesPatch", () => {
  const header = (file: Parameters<typeof originFilesPatch>[0][number]) =>
    originFilesPatch([file]).split("\n").slice(0, 4);

  it("keeps rename and copy metadata", () => {
    assert.deepStrictEqual(
      header({ filename: "b.ts", previousFilename: "a.ts", status: "renamed" }),
      ["diff --git a/a.ts b/b.ts", "similarity index 100%", "rename from a.ts", "rename to b.ts"],
    );
    // Origin leaves out the hunks of large files, which must not read as a pure rename.
    assert.strictEqual(
      header({ filename: "b.ts", previousFilename: "a.ts", status: "renamed", changes: 4 })[1],
      "similarity index 0%",
    );
    assert.deepStrictEqual(
      header({
        filename: "b.ts",
        previousFilename: "a.ts",
        status: "copied",
        patch: "@@ -1 +1 @@\n-a\n+b",
      }).slice(1),
      ["similarity index 0%", "copy from a.ts", "copy to b.ts"],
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

describe("OriginPullRequestProvider", () => {
  it.effect("reads a pull request from a workspace whose path contains a newline", () =>
    Effect.gen(function* () {
      const requests: Array<{ readonly cwd: string; readonly path: string }> = [];
      const provider = yield* OriginPullRequestProvider.make.pipe(
        Effect.provide(
          Layer.mock(OriginCli.OriginCli)({
            api: (input, schema) => {
              requests.push({ cwd: input.cwd, path: input.path });
              return input.path === "/v1/origin/repos/acme/widgets/pulls/42"
                ? Schema.decodeEffect(schema)({
                    number: 42,
                    state: "open",
                    title: "Widgets",
                    head: { ref: "feature", sha: "abc" },
                    base: { ref: "main", sha: "def" },
                    webUrl: "https://origin.cursor.com/acme/widgets/pull/42",
                  }).pipe(Effect.orDie)
                : Effect.die(`unexpected path ${input.path}`);
            },
          }),
        ),
      );

      for (const cwd of ["/tmp/project\nfolder", "/tmp/project-folder"]) {
        const summary = yield* provider.getChangeRequestSummary!({
          cwd,
          repository: "acme/widgets",
          host: "origin.cursor.com",
          number: 42,
        });
        assert.strictEqual(summary.number, 42);
        assert.deepStrictEqual(requests.pop(), {
          cwd,
          path: "/v1/origin/repos/acme/widgets/pulls/42",
        });
      }
    }).pipe(Effect.scoped),
  );
});
