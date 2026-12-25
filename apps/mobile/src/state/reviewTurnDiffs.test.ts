import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { buildReviewParsedDiff, reviewTurnDiffsBySectionId } from "../features/review/reviewModel";
import { reviewTurnDiffText } from "@t3tools/client-runtime/state/thread-repositories";
import { lastReviewTurnDiffsAtom, recordReviewTurnDiffAnswer } from "./reviewTurnDiffs";

const environmentId = EnvironmentId.make("env-1");
const threadId = ThreadId.make("thread-1");

const answer = (
  registry: AtomRegistry.AtomRegistry,
  range: { fromTurnCount: number; toTurnCount: number; diff: string },
  ignoreWhitespace = false,
) =>
  recordReviewTurnDiffAnswer(
    { environmentId, input: { ignoreWhitespace } },
    { threadId, ...range },
    registry,
  );

const modified = (path: string, line: string) =>
  [
    `diff --git a/${path} b/${path}`,
    "index 1111111..2222222 100644",
    `--- a/${path}`,
    `+++ b/${path}`,
    "@@ -1 +1,2 @@",
    " const before = 1;",
    `+${line}`,
    "",
  ].join("\n");

describe("reviewTurnDiffText", () => {
  it("names each repository's files from the thread's folder", () => {
    const text = reviewTurnDiffText({
      diff: "",
      repositories: [
        {
          name: "api",
          repositoryPath: "/work/api",
          relativePath: "api",
          diff: [
            modified("src/index.ts", "--- a/not-a-header"),
            "diff --git a/added.ts b/added.ts",
            "new file mode 100644",
            "index 0000000..2222222",
            "--- /dev/null",
            "+++ b/added.ts",
            "@@ -0,0 +1 @@",
            "+export {};",
            "diff --git a/old name.ts b/new name.ts",
            "similarity index 100%",
            "rename from old name.ts",
            "rename to new name.ts",
            "",
          ].join("\n"),
        },
        {
          name: "web",
          repositoryPath: "/elsewhere/web",
          relativePath: "../elsewhere/web",
          diff: `${modified("src/index.ts", "const web = 1;")}\n[truncated]`,
        },
      ],
    });

    expect(text).toContain("+--- a/not-a-header\n");
    expect(text).toContain("rename from api/old name.ts\nrename to api/new name.ts\n");
    expect(text.endsWith("\n\n[truncated]")).toBe(true);
    const complete = buildReviewParsedDiff(text.replace("[truncated]", ""), "unit-repositories");
    expect(complete.kind === "files" && complete.files.map((file) => file.path)).toEqual([
      "api/src/index.ts",
      "api/added.ts",
      "api/new name.ts",
      "../elsewhere/web/src/index.ts",
    ]);
    expect(
      complete.kind === "files" && complete.files[1]?.completePatchSource?.().newContents,
    ).toBe("export {};\n");
    expect(buildReviewParsedDiff(text, "unit-repositories-truncated")).toMatchObject({
      kind: "files",
      fileCount: 4,
      notice: expect.stringContaining("server size cap"),
    });
  });
});

describe("recordReviewTurnDiffAnswer", () => {
  it.effect("keeps loaded turn diffs for review after their queries are gone", () =>
    Effect.gen(function* () {
      const registry = AtomRegistry.make();
      yield* answer(registry, { fromTurnCount: 0, toTurnCount: 1, diff: "turn one" });
      yield* answer(registry, { fromTurnCount: 1, toTurnCount: 2, diff: "turn two" });

      // A disconnected sheet mounts no turn query; every loaded turn still has its diff.
      const cached = registry.get(lastReviewTurnDiffsAtom(environmentId, threadId));
      expect(
        reviewTurnDiffsBySectionId(
          [{ checkpointTurnCount: 1 }, { checkpointTurnCount: 2 }, { checkpointTurnCount: 3 }],
          cached,
        ),
      ).toEqual({ "turn:1": "turn one", "turn:2": "turn two", "turn:3": undefined });
      registry.dispose();
    }),
  );

  it.effect("lets go of the threads answered longest ago once their diffs grow too large", () =>
    Effect.gen(function* () {
      const registry = AtomRegistry.make();
      const record = (thread: string, chars: number) =>
        recordReviewTurnDiffAnswer(
          { environmentId, input: {} },
          {
            threadId: ThreadId.make(thread),
            fromTurnCount: 0,
            toTurnCount: 1,
            diff: "x".repeat(chars),
          },
          registry,
        );
      const kept = () =>
        ["a", "b", "c", "huge"].filter(
          (thread) =>
            1 in registry.get(lastReviewTurnDiffsAtom(environmentId, ThreadId.make(thread))),
        );
      yield* record("a", 3_000_000);
      yield* record("b", 3_000_000);
      // Answering again makes a thread the newest, even with the same diff.
      yield* record("a", 3_000_000);
      yield* record("c", 3_000_000);
      expect(kept()).toEqual(["a", "c"]);
      yield* record("huge", 10_000_000);
      expect(kept()).toEqual(["huge"]);
      registry.dispose();
    }),
  );
});
