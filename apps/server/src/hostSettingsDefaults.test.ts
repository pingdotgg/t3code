import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { parseHostSettingsDefaults, readHostSettingsDefaults } from "./hostSettingsDefaults.ts";
import * as ManagedSettings from "./policy/managedSettings.ts";

it("parses sparse host defaults including nested storageCleanup fields", () => {
  const parsed = parseHostSettingsDefaults(
    JSON.stringify({
      worktreesDirectory: "/bulk/t3-worktrees",
      fastWorktreeCheckout: true,
      storageCleanup: {
        worktreeSubagentSettledAfterHours: 2,
      },
    }),
  );
  assert.equal(parsed._tag, "Valid");
  if (parsed._tag !== "Valid") return;

  assert.deepEqual(parsed.paths, [
    "fastWorktreeCheckout",
    "storageCleanup.worktreeSubagentSettledAfterHours",
    "worktreesDirectory",
  ]);
  assert.equal(parsed.settings.defaults.worktreesDirectory, "/bulk/t3-worktrees");
  assert.equal(parsed.settings.defaults.fastWorktreeCheckout, true);
  assert.equal(parsed.settings.defaults.storageCleanup.worktreeSubagentSettledAfterHours, 2);
  assert.deepEqual(parsed.settings.lockedPaths, []);
});

it("treats empty objects and empty nested structs as empty valid defaults", () => {
  const parsed = parseHostSettingsDefaults(`{ "storageCleanup": {} }`);
  assert.equal(parsed._tag, "Valid");
  if (parsed._tag !== "Valid") return;
  assert.deepEqual(parsed.paths, []);
  assert.equal(parsed.settings, ManagedSettings.unmanagedSettings);
});

it("rejects non-object JSON, malformed JSON, unknown keys, dotted keys, credentials, and record additions", () => {
  for (const [label, raw] of [
    ["invalid json", "{ not json"],
    ["array root", "[]"],
    ["null root", "null"],
    ["unknown top-level key", `{ "nonExistentSetting": true }`],
    ["unknown nested key", `{ "storageCleanup": { "bogusHours": 2 } }`],
    ["wrong type", `{ "fastWorktreeCheckout": "yes" }`],
    ["dotted key spoof", `{ "storageCleanup.worktreeSubagentSettledAfterHours": 2 }`],
    ["prototype key", `{ "__proto__": { "fastWorktreeCheckout": true } }`],
    ["forbidden key", `{ "constructor": {} }`],
    ["observability env-overridden key", `{ "observability": { "otlpTracesUrl": "http://x" } }`],
    ["unmanageable project overrides", `{ "projectSettingsOverrides": {} }`],
    [
      "dynamic record entry addition",
      `{ "providerInstances": { "codex_extra": { "driver": "codex" } } }`,
    ],
    [
      "nullable record sentinel providerModelPreferences",
      `{ "providerModelPreferences": { "codex": { "hiddenModels": ["x"] } } }`,
    ],
    ["nullable migration sentinel favorites", `{ "favorites": [] }`],
    ["migration flag projectSettingsFolded", `{ "projectSettingsFolded": true }`],
    ["migration flag providerDisplayNamesMigrated", `{ "providerDisplayNamesMigrated": true }`],
    [
      "server-maintained previousWorktreesDirectories",
      `{ "previousWorktreesDirectories": ["/tmp"] }`,
    ],
    ["server-managed Home", `{ "home": { "watchAll": true } }`],
    ["omitted-on-null defaultThreadEnvMode", `{ "defaultThreadEnvMode": "worktree" }`],
    ["omitted optional usageModelFilter", `{ "usageModelFilter": { "providers": ["codex"] } }`],
    [
      "nested forbidden key inside atomic value",
      `{ "worktreeCleanup": { "mode": "off", "constructor": {} } }`,
    ],
  ] as const) {
    const parsed = parseHostSettingsDefaults(raw);
    assert.equal(parsed._tag, "Invalid", `expected Invalid for ${label}`);
  }
});

it("keeps atomic union settings whole when composing host defaults under managed policy", () => {
  const host = parseHostSettingsDefaults(
    JSON.stringify({
      worktreesDirectory: "/bulk/t3-worktrees",
      worktreeCleanup: {
        mode: "custom",
        rules: {
          worktreeKeepWhen: "uncommitted-changes",
          worktreeAfterDays: 7,
          worktreeSettledAfterDays: 1,
          worktreeOnMerge: true,
          worktreeOnDelete: true,
          worktreeUnchanged: true,
          worktreeSubagentSettledAfterHours: 2,
        },
      },
      storageCleanup: {
        worktreeAfterDays: 5,
        worktreeSubagentSettledAfterHours: 2,
      },
    }),
  );
  assert.equal(host._tag, "Valid");
  if (host._tag !== "Valid") return;

  const policy = ManagedSettings.makeManagedSettings({
    worktreeCleanup: { value: { mode: "off" }, locked: false },
    "storageCleanup.worktreeAfterDays": { value: 14, locked: false },
    fastWorktreeCheckout: { value: false, locked: true },
  });
  assert.equal(policy._tag, "Valid");
  if (policy._tag !== "Valid") return;

  const composed = ManagedSettings.composeManagedSettings(host.settings, policy.settings);

  // Policy default wins on overlapping leaf and atomic union; host fills non-overlapping fields.
  assert.deepEqual(composed.defaults.worktreeCleanup, { mode: "off" });
  assert.equal(composed.defaults.storageCleanup.worktreeAfterDays, 14);
  assert.equal(composed.defaults.storageCleanup.worktreeSubagentSettledAfterHours, 2);
  assert.equal(composed.defaults.worktreesDirectory, "/bulk/t3-worktrees");
  assert.deepEqual(composed.lockedPaths, ["fastWorktreeCheckout"]);

  // Persisted atomic union value stays whole instead of merging with host default keys.
  const merged = composed.withDefaults({ worktreeCleanup: { mode: "off" } }) as Record<
    string,
    unknown
  >;
  assert.deepEqual(merged.worktreeCleanup, { mode: "off" });
  assert.equal(merged.worktreesDirectory, "/bulk/t3-worktrees");
  assert.deepEqual(merged.storageCleanup, {
    worktreeAfterDays: 14,
    worktreeSubagentSettledAfterHours: 2,
  });
});

it("preserves partial policy defaults on nested structs alongside unrelated host defaults", () => {
  const host = parseHostSettingsDefaults(
    JSON.stringify({
      worktreesDirectory: "/bulk/t3-worktrees",
      fastWorktreeCheckout: true,
    }),
  );
  assert.equal(host._tag, "Valid");
  if (host._tag !== "Valid") return;

  const policy = ManagedSettings.makeManagedSettings({
    "backgroundActivity.profile": { value: "performance", locked: false },
    "textGenerationModelSelection.model": { value: "gpt-6.2-sol", locked: false },
  });
  assert.equal(policy._tag, "Valid");
  if (policy._tag !== "Valid") return;

  const composed = ManagedSettings.composeManagedSettings(host.settings, policy.settings);

  // Both partial policy defaults and unrelated host defaults survive composition.
  assert.equal(composed.defaults.worktreesDirectory, "/bulk/t3-worktrees");
  assert.equal(composed.defaults.fastWorktreeCheckout, true);
  assert.equal(composed.defaults.backgroundActivity.profile, "performance");
  assert.equal(composed.defaults.textGenerationModelSelection.model, "gpt-6.2-sol");

  // Stored empty backgroundActivity object still receives policy's profile default.
  const merged = composed.withDefaults({ backgroundActivity: {} }) as {
    readonly backgroundActivity: { readonly profile?: string };
  };
  assert.equal(merged.backgroundActivity.profile, "performance");
});

it("agrees between missing and empty {} settings files when policy replaces a whole model selection", () => {
  const host = parseHostSettingsDefaults(
    JSON.stringify({
      textGenerationModelSelection: {
        options: [{ id: "reasoningEffort", value: "high" }],
      },
    }),
  );
  assert.equal(host._tag, "Valid");
  if (host._tag !== "Valid") return;

  const policy = ManagedSettings.makeManagedSettings({
    textGenerationModelSelection: {
      value: { instanceId: "codex", model: "gpt-6.2-sol", options: [] },
      locked: false,
    },
  });
  assert.equal(policy._tag, "Valid");
  if (policy._tag !== "Valid") return;

  const composed = ManagedSettings.composeManagedSettings(host.settings, policy.settings);
  assert.deepEqual(composed.defaults.textGenerationModelSelection.options, []);
  const fromEmpty = composed.withDefaults({}) as {
    readonly textGenerationModelSelection: {
      readonly instanceId: string;
      readonly model: string;
      readonly options: ReadonlyArray<unknown>;
    };
  };
  assert.deepEqual(fromEmpty.textGenerationModelSelection, {
    instanceId: "codex",
    model: "gpt-6.2-sol",
    options: [],
  });
});

it.effect("reads host defaults from disk and degrades gracefully when missing or invalid", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-host-defaults-" });
    const defaultsPath = path.join(dir, "settings-defaults.json");

    // Missing file returns empty defaults quietly.
    const missing = yield* readHostSettingsDefaults(defaultsPath);
    assert.deepEqual(missing.paths, []);
    assert.equal(missing.settings, ManagedSettings.unmanagedSettings);

    // Valid file loads defaults.
    yield* fs.writeFileString(
      defaultsPath,
      JSON.stringify({ fastWorktreeCheckout: true, worktreesDirectory: "/bulk/t3-worktrees" }),
    );
    const loaded = yield* readHostSettingsDefaults(defaultsPath);
    assert.deepEqual(loaded.paths, ["fastWorktreeCheckout", "worktreesDirectory"]);
    assert.equal(loaded.settings.defaults.fastWorktreeCheckout, true);
    assert.equal(loaded.settings.defaults.worktreesDirectory, "/bulk/t3-worktrees");

    // Invalid file logs warning and falls back to empty defaults instead of failing.
    yield* fs.writeFileString(defaultsPath, "{ broken");
    const broken = yield* readHostSettingsDefaults(defaultsPath);
    assert.deepEqual(broken.paths, []);
    assert.equal(broken.settings, ManagedSettings.unmanagedSettings);

    // Directory at target path falls back cleanly too.
    const asDir = path.join(dir, "dir-not-file");
    yield* fs.makeDirectory(asDir);
    const unreadable = yield* readHostSettingsDefaults(asDir);
    assert.deepEqual(unreadable.paths, []);
    assert.equal(unreadable.settings, ManagedSettings.unmanagedSettings);
  }).pipe(Effect.provide(NodeServices.layer)),
);
