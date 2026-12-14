// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { loadDefinitions } from "../workflows/WorkflowRuntime.ts";
import {
  bundledWorkflowsNear,
  installBundledWorkflows,
  installBundledWorkflowsHere,
  installLogLines,
} from "./bundledWorkflows.ts";

const BUNDLED = NodePath.resolve(import.meta.dirname, "../../../../fork/workflows");

const tempFolder = Effect.acquireRelease(
  Effect.sync(() =>
    NodeFS.realpathSync.native(
      NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "bundled-workflows-")),
    ),
  ),
  (dir) => Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
);

it.live("a fresh server's empty workflows folder gets the release's bots, and they register", () =>
  Effect.gen(function* () {
    const into = NodePath.join(yield* tempFolder, "workflows");
    const report = yield* installBundledWorkflows(BUNDLED, into);
    assert.include(report.installed, "bot.ts");
    assert.include(report.installed, "lib/bot.mjs");
    assert.deepStrictEqual(report.kept, []);
    assert.include(installLogLines(report), "bot.ts: installed");
    const names = (yield* loadDefinitions(NodePath.join(into, "bot.ts"))).map((one) => one.name);
    assert.deepStrictEqual([...names].sort(), ["bot", "room", "room-open"]);
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.live(
  "a release upgrades what the server installed, keeps what someone edited, and leaves a deleted file out",
  () =>
    Effect.gen(function* () {
      const root = yield* tempFolder;
      const release = NodePath.join(root, "release");
      NodeFS.mkdirSync(NodePath.join(release, "lib"), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(release, "bot.ts"), "// bot v1\n");
      NodeFS.writeFileSync(NodePath.join(release, "lib", "bot.mjs"), "// lib v1\n");
      NodeFS.writeFileSync(NodePath.join(release, "lib", "team.mjs"), "// team v1\n");
      const into = NodePath.join(root, "workflows");
      yield* installBundledWorkflows(release, into);

      // The owner edits the bot and deletes a helper; then the next release changes all three.
      NodeFS.writeFileSync(NodePath.join(into, "bot.ts"), "// my own bot\n");
      NodeFS.rmSync(NodePath.join(into, "lib", "team.mjs"));
      NodeFS.writeFileSync(NodePath.join(release, "bot.ts"), "// bot v2\n");
      NodeFS.writeFileSync(NodePath.join(release, "lib", "bot.mjs"), "// lib v2\n");
      NodeFS.writeFileSync(NodePath.join(release, "lib", "team.mjs"), "// team v2\n");
      const report = yield* installBundledWorkflows(release, into);

      assert.deepStrictEqual(report.upgraded, ["lib/bot.mjs"]);
      assert.deepStrictEqual(report.kept, ["bot.ts"]);
      assert.deepStrictEqual(report.installed, []);
      assert.deepStrictEqual(report.stillDeleted, ["lib/team.mjs"]);
      assert.deepStrictEqual(installLogLines(report), [
        "lib/bot.mjs: upgraded to this release's",
        "bot.ts: kept as edited, not upgraded",
        "lib/team.mjs: deleted, stays deleted",
      ]);
      assert.strictEqual(
        NodeFS.readFileSync(NodePath.join(into, "bot.ts"), "utf8"),
        "// my own bot\n",
      );
      assert.strictEqual(
        NodeFS.readFileSync(NodePath.join(into, "lib", "bot.mjs"), "utf8"),
        "// lib v2\n",
      );
      assert.isFalse(NodeFS.existsSync(NodePath.join(into, "lib", "team.mjs")));
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.live(
  "a copy put in by hand that matches the release is taken as the server's, so later releases upgrade it",
  () =>
    Effect.gen(function* () {
      const root = yield* tempFolder;
      const release = NodePath.join(root, "release");
      NodeFS.mkdirSync(NodePath.join(release, "lib"), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(release, "bot.ts"), "// bot v1\n");
      const into = NodePath.join(root, "workflows");
      NodeFS.mkdirSync(into, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(into, "bot.ts"), "// bot v1\n");
      const first = yield* installBundledWorkflows(release, into);
      assert.deepStrictEqual([first.installed, first.upgraded, first.kept], [[], [], []]);
      assert.deepStrictEqual(first.adopted, ["bot.ts"]);
      assert.deepStrictEqual(installLogLines(first), [
        "bot.ts: adopted (it matched this release's), upgraded from now on",
      ]);
      NodeFS.writeFileSync(NodePath.join(release, "bot.ts"), "// bot v2\n");
      const second = yield* installBundledWorkflows(release, into);
      assert.deepStrictEqual(second.upgraded, ["bot.ts"]);
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it("finds the release's fork/workflows above the running server, in its source or its build", () => {
  const found = bundledWorkflowsNear(NodePath.join(import.meta.dirname, "x.ts"));
  assert.strictEqual(Option.getOrUndefined(found), BUNDLED);
  assert.isTrue(Option.isNone(bundledWorkflowsNear(NodePath.join(NodeOS.tmpdir(), "a", "b.mjs"))));
});

it.live("a T3CODE_WORKFLOWS that names one file gets nothing put beside it", () =>
  Effect.gen(function* () {
    const root = yield* tempFolder;
    const single = NodePath.join(root, "release.ts");
    NodeFS.writeFileSync(single, "// one file\n");
    yield* installBundledWorkflowsHere(single);
    assert.deepStrictEqual(NodeFS.readdirSync(root), ["release.ts"]);
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);
