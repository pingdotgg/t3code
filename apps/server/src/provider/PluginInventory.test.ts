import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { PluginInventoryError, type PluginRecord } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";

import {
  codexPluginRecords,
  listClaudePlugins,
  makePluginListCache,
  makeUpdateLock,
  updatePluginEverywhere,
} from "./PluginInventory.ts";

it.layer(NodeServices.layer)("PluginInventory", (it) => {
  it.effect("lists Claude's installed plugins with versions, switches and hooks", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-plugin-inventory-" });
      const cache = path.join(home, "plugins", "cache");
      const superpowers = path.join(cache, "superpowers");
      const claudeMem = path.join(cache, "claude-mem");
      yield* fs.makeDirectory(path.join(superpowers, "skills", "brainstorming"), {
        recursive: true,
      });
      yield* fs.makeDirectory(path.join(claudeMem, "hooks"), { recursive: true });
      yield* fs.writeFileString(path.join(claudeMem, "hooks", "hooks.json"), "{}");
      yield* fs.writeFileString(
        path.join(home, "plugins", "installed_plugins.json"),
        JSON.stringify({
          version: 2,
          plugins: {
            "superpowers@official": [{ scope: "user", installPath: superpowers, version: "7.1.0" }],
            "claude-mem@thedotmack": [{ scope: "user", installPath: claudeMem, version: "17.7.0" }],
          },
        }),
      );
      yield* fs.writeFileString(
        path.join(home, "settings.json"),
        JSON.stringify({ enabledPlugins: { "superpowers@official": true } }),
      );

      const records = yield* listClaudePlugins({ homePath: home }, {}).pipe(
        Effect.provideService(HostProcess.Platform, "win32"),
      );
      assert.deepEqual(records, [
        {
          provider: "claude",
          id: "claude-mem@thedotmack",
          name: "claude-mem",
          version: "17.7.0",
          enabled: false,
          hasHooks: true,
          skills: [],
        },
        {
          provider: "claude",
          id: "superpowers@official",
          name: "superpowers",
          version: "7.1.0",
          enabled: true,
          hasHooks: false,
          skills: ["brainstorming"],
        },
      ]);
    }),
  );
});

it("reads Codex's installed plugins, preferring the published version", () => {
  const plugin = {
    authPolicy: "ON_USE",
    installPolicy: "AVAILABLE",
    source: { type: "local", path: "/p" },
    enabled: true,
    installed: true,
  } as const;
  assert.deepEqual(
    codexPluginRecords({
      marketplaces: [
        {
          name: "openai",
          plugins: [
            { ...plugin, id: "caveman@openai", name: "caveman", version: "2.0.0" },
            { ...plugin, id: "linear@openai", name: "linear", localVersion: "1.3.0" },
            { ...plugin, id: "figma@openai", name: "figma", installed: false },
          ],
        },
      ],
    } as never).map(({ name, version }) => ({ name, version })),
    [
      { name: "caveman", version: "2.0.0" },
      { name: "linear", version: "1.3.0" },
    ],
  );
});

it.effect("updates a plugin in every agent that has it, and refuses unknown names", () =>
  Effect.gen(function* () {
    const record = (provider: PluginRecord["provider"], id: string): PluginRecord => ({
      provider,
      id,
      name: "caveman",
      version: "1.0.0",
      enabled: true,
      hasHooks: false,
      skills: [],
    });
    const calls: string[] = [];
    const list = Effect.succeed([record("claude", "caveman@x"), record("codex", "caveman@openai")]);
    const run = (provider: string, args: ReadonlyArray<string>) =>
      Effect.sync(() => void calls.push([provider, ...args].join(" ")));
    yield* updatePluginEverywhere("caveman", list, run);
    assert.deepEqual(calls, [
      "claude plugin update caveman@x",
      "codex plugin marketplace upgrade",
      "codex plugin add caveman",
    ]);
    const unknown = yield* Effect.flip(updatePluginEverywhere("rm -rf", list, run));
    assert.instanceOf(unknown, PluginInventoryError);
    assert.lengthOf(calls, 3);
  }),
);

const pluginRecord = (provider: PluginRecord["provider"], name: string): PluginRecord => ({
  provider,
  id: `${name}@x`,
  name,
  version: "1.0.0",
  enabled: true,
  hasHooks: false,
  skills: [],
});

it.effect("lists only the asked agents and keeps each answer until an update or five minutes", () =>
  Effect.gen(function* () {
    const loads: string[] = [];
    const cache = yield* makePluginListCache((provider) =>
      Effect.sync(() => {
        loads.push(provider);
        return [pluginRecord(provider, provider)];
      }),
    );
    assert.deepEqual(
      (yield* cache.list(["claude"])).map((record) => record.provider),
      ["claude"],
    );
    yield* cache.list(["claude"]);
    assert.deepEqual(loads, ["claude"]);
    assert.lengthOf(yield* cache.list(undefined), 2);
    assert.deepEqual(loads, ["claude", "codex"]);
    yield* cache.invalidate;
    yield* cache.list(["claude"]);
    assert.deepEqual(loads, ["claude", "codex", "claude"]);
    yield* TestClock.adjust("5 minutes");
    yield* cache.list(["claude"]);
    assert.deepEqual(loads, ["claude", "codex", "claude", "claude"]);
  }),
);

it.effect("answers Claude while Codex hangs", () =>
  Effect.gen(function* () {
    const cache = yield* makePluginListCache((provider) =>
      provider === "codex" ? Effect.never : Effect.succeed([pluginRecord(provider, "a")]),
    );
    const claudeOnly = yield* cache.list(["claude"]);
    assert.lengthOf(claudeOnly, 1);
  }),
);

it.effect("runs updates of one plugin one at a time and different plugins together", () =>
  Effect.gen(function* () {
    const lock = yield* makeUpdateLock;
    const events: string[] = [];
    const release = yield* Deferred.make<void>();
    const started = yield* Deferred.make<void>();
    const slow = lock(
      "caveman",
      Effect.gen(function* () {
        events.push("first start");
        yield* Deferred.succeed(started, undefined);
        yield* Deferred.await(release);
        events.push("first end");
      }),
    );
    const first = yield* Effect.forkChild(slow);
    yield* Deferred.await(started);
    const second = yield* Effect.forkChild(
      lock(
        "caveman",
        Effect.sync(() => void events.push("second")),
      ),
    );
    yield* lock(
      "other",
      Effect.sync(() => void events.push("other")),
    );
    assert.deepEqual(events, ["first start", "other"]);
    yield* Deferred.succeed(release, undefined);
    yield* Fiber.joinAll([first, second]);
    assert.deepEqual(events, ["first start", "other", "first end", "second"]);
  }),
);
