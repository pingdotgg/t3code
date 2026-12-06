// @effect-diagnostics nodeBuiltinImport:off -- tests create isolated temporary workspaces with deterministic filesystem fixtures.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import type { BotId, BotStateKey } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as NodeFS from "node:fs";

import { layer as botCockpitLayer, BotCockpitService } from "./BotCockpitService.ts";

const botA = "bot-a" as BotId;
const botB = "bot-b" as BotId;

const testLayer = () =>
  botCockpitLayer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(NodeServices.layer, NodeSqliteClient.layer({ filename: ":memory:" })),
    ),
  );

const makeWorkspace = Effect.fnUntraced(function* (prefix: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem.makeTempDirectoryScoped({ prefix });
});

const writeAppFile = Effect.fnUntraced(function* (
  workspace: string,
  relativePath: string,
  contents: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const filePath = path.join(workspace, "app", relativePath);
  yield* fileSystem.makeDirectory(path.dirname(filePath), { recursive: true });
  yield* fileSystem.writeFileString(filePath, contents);
  return filePath;
});

describe("BotCockpitService", () => {
  it.effect("supports state CRUD with sorted listing, upserts, and delete reporting", () =>
    Effect.gen(function* () {
      const cockpit = yield* BotCockpitService;

      assert.strictEqual(
        yield* cockpit.deleteState({ botId: botA, key: "alpha" as BotStateKey }),
        false,
      );
      assert.deepStrictEqual(
        yield* cockpit.getState({ botId: botA, key: "alpha" as BotStateKey }),
        Option.none(),
      );

      const created = yield* cockpit.setState({
        botId: botA,
        key: "alpha",
        valueJson: JSON.stringify({ count: 1 }),
        updatedBy: "bot",
      });
      assert.strictEqual(created.key, "alpha");
      assert.strictEqual(created.updatedBy, "bot");
      assert.isString(created.updatedAt);

      yield* cockpit.setState({
        botId: botA,
        key: "beta",
        valueJson: JSON.stringify([1, 2]),
        updatedBy: "user",
      });
      const updated = yield* cockpit.setState({
        botId: botA,
        key: "alpha",
        valueJson: JSON.stringify({ count: 2 }),
        updatedBy: "system",
      });
      assert.strictEqual(updated.valueJson, JSON.stringify({ count: 2 }));

      const fetched = yield* cockpit.getState({ botId: botA, key: "alpha" as BotStateKey });
      assert.deepStrictEqual(fetched, Option.some(updated));

      const listed = yield* cockpit.listState({ botId: botA });
      assert.deepStrictEqual(
        listed.entries.map((entry) => entry.key),
        ["alpha", "beta"],
      );

      assert.strictEqual(
        yield* cockpit.deleteState({ botId: botA, key: "alpha" as BotStateKey }),
        true,
      );
      assert.deepStrictEqual(
        yield* cockpit.getState({ botId: botA, key: "alpha" as BotStateKey }),
        Option.none(),
      );
      assert.strictEqual(
        yield* cockpit.deleteState({ botId: botA, key: "alpha" as BotStateKey }),
        false,
      );
    }).pipe(Effect.provide(testLayer())),
  );

  it.effect("filters by exact key prefix and isolates state per bot", () =>
    Effect.gen(function* () {
      const cockpit = yield* BotCockpitService;
      yield* cockpit.setState({
        botId: botA,
        key: "metrics/dau",
        valueJson: "10",
        updatedBy: "bot",
      });
      yield* cockpit.setState({
        botId: botA,
        key: "metrics/mau",
        valueJson: "40",
        updatedBy: "bot",
      });
      yield* cockpit.setState({
        botId: botA,
        key: "notes/todo",
        valueJson: '"x"',
        updatedBy: "bot",
      });
      yield* cockpit.setState({
        botId: botB,
        key: "metrics/dau",
        valueJson: "99",
        updatedBy: "bot",
      });

      const filtered = yield* cockpit.listState({ botId: botA, prefix: "metrics/" });
      assert.deepStrictEqual(
        filtered.entries.map((entry) => entry.key),
        ["metrics/dau", "metrics/mau"],
      );

      const otherBot = yield* cockpit.listState({ botId: botB });
      assert.strictEqual(otherBot.entries.length, 1);
      assert.strictEqual(otherBot.entries[0]?.valueJson, "99");
      const deletedOther = yield* cockpit.deleteState({
        botId: botB,
        key: "metrics/dau" as BotStateKey,
      });
      assert.isTrue(deletedOther);
      const stillThere = yield* cockpit.getState({
        botId: botA,
        key: "metrics/dau" as BotStateKey,
      });
      assert.isTrue(Option.isSome(stillThere));
    }).pipe(Effect.provide(testLayer())),
  );

  it.effect("rejects malformed keys, invalid JSON, and oversized values", () =>
    Effect.gen(function* () {
      const cockpit = yield* BotCockpitService;

      const badKey = yield* Effect.flip(
        cockpit.setState({ botId: botA, key: ".hidden/key", valueJson: "1", updatedBy: "bot" }),
      );
      assert.strictEqual(badKey._tag, "BotCockpitValidationError");
      if (badKey._tag === "BotCockpitValidationError") assert.strictEqual(badKey.field, "key");
      const spacedKey = yield* Effect.flip(
        cockpit.setState({ botId: botA, key: "has space", valueJson: "1", updatedBy: "bot" }),
      );
      assert.strictEqual(spacedKey._tag, "BotCockpitValidationError");

      const badJson = yield* Effect.flip(
        cockpit.setState({ botId: botA, key: "alpha", valueJson: "{not json", updatedBy: "bot" }),
      );
      assert.strictEqual(badJson._tag, "BotCockpitValidationError");
      if (badJson._tag === "BotCockpitValidationError")
        assert.strictEqual(badJson.field, "valueJson");

      const oversized = yield* Effect.flip(
        cockpit.setState({
          botId: botA,
          key: "alpha",
          valueJson: JSON.stringify({ blob: "x".repeat(64 * 1024) }),
          updatedBy: "bot",
        }),
      );
      assert.strictEqual(oversized._tag, "BotCockpitValidationError");
      if (oversized._tag === "BotCockpitValidationError")
        assert.strictEqual(oversized.field, "valueJson");

      const maxSized = yield* cockpit.setState({
        botId: botA,
        key: "alpha",
        valueJson: `"${"x".repeat(64 * 1024 - 2)}"`,
        updatedBy: "bot",
      });
      assert.strictEqual(maxSized.key, "alpha");
    }).pipe(Effect.provide(testLayer())),
  );

  it.effect("reports hasApp false with state when the workspace has no app bundle", () =>
    Effect.gen(function* () {
      const cockpit = yield* BotCockpitService;
      const workspace = yield* makeWorkspace("t3-bot-cockpit-empty-");
      yield* cockpit.setState({ botId: botA, key: "alpha", valueJson: "1", updatedBy: "bot" });

      const missing = yield* cockpit.readAppSnapshot({ botId: botA, workspacePath: workspace });
      assert.isFalse(missing.hasApp);
      assert.isNull(missing.entryHtml);
      assert.isNull(missing.versionHash);
      assert.isNull(missing.updatedAt);
      assert.deepStrictEqual(missing.assets, []);
      assert.strictEqual(missing.state.length, 1);

      const path = yield* Path.Path;
      yield* (yield* FileSystem.FileSystem).makeDirectory(path.join(workspace, "app"), {
        recursive: true,
      });
      const noEntry = yield* cockpit.readAppSnapshot({ botId: botA, workspacePath: workspace });
      assert.isFalse(noEntry.hasApp);
      assert.deepStrictEqual(noEntry.assets, []);
    }).pipe(Effect.provide(testLayer())),
  );

  it.effect("reads app bundles with assets, mime types, and a deterministic version hash", () =>
    Effect.gen(function* () {
      const cockpit = yield* BotCockpitService;
      const workspace = yield* makeWorkspace("t3-bot-cockpit-app-");
      yield* writeAppFile(workspace, "index.html", "<html><body>v1</body></html>");
      yield* writeAppFile(workspace, "styles.css", "body { color: red; }");
      yield* writeAppFile(workspace, "lib/util.js", "export const x = 1;");
      yield* writeAppFile(workspace, ".hidden.js", "export const y = 1;");
      yield* cockpit.setState({
        botId: botA,
        key: "metrics/dau",
        valueJson: "10",
        updatedBy: "bot",
      });

      const snapshot = yield* cockpit.readAppSnapshot({ botId: botA, workspacePath: workspace });
      assert.isTrue(snapshot.hasApp);
      assert.strictEqual(snapshot.entryHtml, "<html><body>v1</body></html>");
      assert.isTrue(snapshot.versionHash?.startsWith("sha256:") ?? false);
      assert.isString(snapshot.updatedAt);
      assert.deepStrictEqual(
        snapshot.assets.map((asset) => [asset.path, asset.mimeType]),
        [
          ["index.html", "text/html"],
          ["lib/util.js", "text/javascript"],
          ["styles.css", "text/css"],
        ],
      );
      assert.strictEqual(snapshot.state.length, 1);
      assert.strictEqual(snapshot.state[0]?.key, "metrics/dau");

      const reread = yield* cockpit.readAppSnapshot({ botId: botA, workspacePath: workspace });
      assert.strictEqual(reread.versionHash, snapshot.versionHash);

      yield* writeAppFile(workspace, "index.html", "<html><body>v2</body></html>");
      const changed = yield* cockpit.readAppSnapshot({ botId: botA, workspacePath: workspace });
      assert.notStrictEqual(changed.versionHash, snapshot.versionHash);
      assert.strictEqual(changed.entryHtml, "<html><body>v2</body></html>");
    }).pipe(Effect.provide(testLayer())),
  );

  it.effect("rejects oversized entry html", () =>
    Effect.gen(function* () {
      const cockpit = yield* BotCockpitService;
      const workspace = yield* makeWorkspace("t3-bot-cockpit-big-");
      yield* writeAppFile(workspace, "index.html", `<html>${"x".repeat(512 * 1024)}</html>`);

      const failure = yield* Effect.flip(
        cockpit.readAppSnapshot({ botId: botA, workspacePath: workspace }),
      );
      assert.strictEqual(failure._tag, "BotCockpitValidationError");
      if (failure._tag === "BotCockpitValidationError")
        assert.strictEqual(failure.field, "entryHtml");
    }).pipe(Effect.provide(testLayer())),
  );

  it.effect("skips escaping symlinked assets and rejects an escaping symlinked entry", () =>
    Effect.gen(function* () {
      const cockpit = yield* BotCockpitService;
      const workspace = yield* makeWorkspace("t3-bot-cockpit-links-");
      const outside = yield* makeWorkspace("t3-bot-cockpit-outside-");
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const outsideSecret = path.join(outside, "secret.txt");
      yield* fileSystem.writeFileString(outsideSecret, "top secret");
      yield* writeAppFile(workspace, "index.html", "<html><body>app</body></html>");
      NodeFS.symlinkSync(outsideSecret, path.join(workspace, "app", "leaked.txt"));

      const snapshot = yield* cockpit.readAppSnapshot({ botId: botA, workspacePath: workspace });
      assert.isTrue(snapshot.hasApp);
      assert.deepStrictEqual(
        snapshot.assets.map((asset) => asset.path),
        ["index.html"],
      );

      NodeFS.rmSync(path.join(workspace, "app", "index.html"));
      NodeFS.symlinkSync(
        path.join(outside, "secret.txt"),
        path.join(workspace, "app", "index.html"),
      );
      const failure = yield* Effect.flip(
        cockpit.readAppSnapshot({ botId: botA, workspacePath: workspace }),
      );
      assert.strictEqual(failure._tag, "BotCockpitPathError");
    }).pipe(Effect.provide(testLayer())),
  );
});
