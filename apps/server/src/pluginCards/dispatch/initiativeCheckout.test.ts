import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { resolveInitiativeCheckout } from "./initiativeCheckout.ts";
import type { DispatchLiveInitiative } from "./liveRegistry.ts";

const liveEntry = (overrides: Partial<DispatchLiveInitiative> = {}): DispatchLiveInitiative => ({
  slug: "alpha",
  closed: false,
  totalWave: 1,
  totalRunning: 0,
  totalSettled: 0,
  totalCostUsd: 0,
  reportedCostUsd: 0,
  started: "2026-11-21T09:00:00Z",
  touched: "2026-11-21T09:00:00Z",
  liveUntil: "2026-11-21T11:00:00Z",
  ...overrides,
});

const withRoot = <A, E, R>(body: (root: string) => Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-initiative-checkout-" });
    return yield* body(root);
  });

const writePairRecord = (root: string, slug: string, contents: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* fs.makeDirectory(path.join(root, ".pairs", slug), { recursive: true });
    yield* fs.writeFileString(path.join(root, ".pairs", slug, "record.json"), contents);
  });

it.layer(NodeServices.layer)("initiative checkout", (it) => {
  it.effect("prefers the live entry's orchestrator directory over its repos and the pair", () =>
    withRoot((root) =>
      Effect.gen(function* () {
        yield* writePairRecord(root, "alpha", JSON.stringify({ dir: "/work/pair" }));
        const live = liveEntry({
          orchestratorCwd: "/work/orchestrator",
          repos: [{ root: "/work/repo", worktrees: ["/work/repo-wt"] }],
        });
        assert.strictEqual(
          yield* resolveInitiativeCheckout(root, "alpha", live),
          "/work/orchestrator",
        );
      }),
    ),
  );

  it.effect("falls back to the live entry's first repo root", () =>
    withRoot((root) =>
      Effect.gen(function* () {
        yield* writePairRecord(root, "alpha", JSON.stringify({ dir: "/work/pair" }));
        const live = liveEntry({
          repos: [
            { root: "/work/first", worktrees: [] },
            { root: "/work/second", worktrees: [] },
          ],
        });
        assert.strictEqual(yield* resolveInitiativeCheckout(root, "alpha", live), "/work/first");
      }),
    ),
  );

  it.effect("treats an empty orchestrator directory as absent", () =>
    withRoot((root) =>
      Effect.gen(function* () {
        const live = liveEntry({
          orchestratorCwd: "",
          repos: [{ root: "/work/repo", worktrees: [] }],
        });
        assert.strictEqual(yield* resolveInitiativeCheckout(root, "alpha", live), "/work/repo");
      }),
    ),
  );

  it.effect("reads the pair record's dir when there is no live entry", () =>
    withRoot((root) =>
      Effect.gen(function* () {
        yield* writePairRecord(
          root,
          "alpha",
          JSON.stringify({ dir: "/work/pair", state: "running" }),
        );
        yield* writePairRecord(root, "beta", JSON.stringify({ dir: "/work/other" }));
        assert.strictEqual(yield* resolveInitiativeCheckout(root, "alpha", null), "/work/pair");
      }),
    ),
  );

  it.effect("reads the pair record when the live entry names neither directory nor repo", () =>
    withRoot((root) =>
      Effect.gen(function* () {
        yield* writePairRecord(root, "alpha", JSON.stringify({ dir: "/work/pair" }));
        assert.strictEqual(
          yield* resolveInitiativeCheckout(root, "alpha", liveEntry({ repos: [] })),
          "/work/pair",
        );
      }),
    ),
  );

  it.effect.each([
    { name: "no pair record", contents: null },
    { name: "an unparseable pair record", contents: "{" },
    { name: "a pair record without a dir", contents: JSON.stringify({ state: "closed" }) },
    { name: "a pair record with an empty dir", contents: JSON.stringify({ dir: "" }) },
    { name: "a pair record whose dir is not text", contents: JSON.stringify({ dir: 7 }) },
  ])("resolves nothing from $name", ({ contents }) =>
    withRoot((root) =>
      Effect.gen(function* () {
        if (contents !== null) yield* writePairRecord(root, "alpha", contents);
        assert.isNull(yield* resolveInitiativeCheckout(root, "alpha", null));
      }),
    ),
  );

  it.effect.each(["../x", "alpha/../../x", ".hidden", ""])(
    "refuses to read a pair record for the slug %j",
    (slug) =>
      withRoot((root) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const planted = JSON.stringify({ dir: "/work/escaped" });
          // Where each slug's path lands without a guard.
          for (const dir of [path.join(root, "x"), path.join(root, ".pairs", ".hidden")]) {
            yield* fs.makeDirectory(dir, { recursive: true });
            yield* fs.writeFileString(path.join(dir, "record.json"), planted);
          }
          yield* fs.writeFileString(path.join(root, ".pairs", "record.json"), planted);
          assert.isNull(yield* resolveInitiativeCheckout(root, slug, null));
        }),
      ),
  );
});
