import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { PluginInventoryError, type PluginRecord } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  codexPluginRecords,
  listClaudePlugins,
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
