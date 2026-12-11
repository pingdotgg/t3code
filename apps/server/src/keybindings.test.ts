import { KeybindingRule, KeybindingsConfig } from "@t3tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { assertFailure } from "@effect/vitest/utils";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as ServerConfig from "./config.ts";
import * as Keybindings from "./keybindings.ts";
import * as SharedKeybindings from "@t3tools/shared/keybindings";
import { KeybindingsConfigError } from "@t3tools/contracts";

const KeybindingsConfigJson = Schema.fromJsonString(KeybindingsConfig);
const encodeKeybindingsConfigJson = Schema.encodeEffect(KeybindingsConfigJson);
const decodeKeybindingsConfigJson = Schema.decodeUnknownEffect(KeybindingsConfigJson);
const layerKeybindings = () => {
  return Keybindings.layer.pipe(
    Layer.provideMerge(
      Layer.fresh(
        ServerConfig.layerTest(process.cwd(), {
          prefix: "t3code-keybindings-test-",
        }),
      ),
    ),
  );
};

const toDetailResult = <A, R>(effect: Effect.Effect<A, KeybindingsConfigError, R>) =>
  effect.pipe(
    Effect.mapError((error) => error.detail),
    Effect.result,
  );

const writeKeybindingsConfig = (configPath: string, rules: readonly KeybindingRule[]) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const encoded = yield* encodeKeybindingsConfigJson(rules);
    yield* fileSystem.makeDirectory(path.dirname(configPath), { recursive: true });
    yield* fileSystem.writeFileString(configPath, encoded);
  });

const readKeybindingsConfig = (configPath: string) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const rawConfig = yield* fileSystem.readFileString(configPath);
    return yield* decodeKeybindingsConfigJson(rawConfig);
  });

<<<<<<< HEAD
const defaultChatNewRules = SharedKeybindings.DEFAULT_KEYBINDINGS.filter(
  (rule) => rule.command === "chat.new",
);
const legacyNotesCapture = {
  key: "mod+alt+k",
  command: "notes.capture",
  when: "!terminalFocus",
} as const;
const optionNotesCapture = {
  key: "alt+n",
  command: "notes.capture",
  when: "!terminalFocus",
} as const;

function scriptBindingsAtChatNewCutoff(hiddenChatNewBindings: 0 | 1) {
  const defaults = SharedKeybindings.DEFAULT_RESOLVED_KEYBINDINGS;
  const firstChatNew = defaults.findIndex((binding) => binding.command === "chat.new");
  assert.isAtLeast(firstChatNew, 0);
  const visibleDefaults = defaults.length - firstChatNew - hiddenChatNewBindings;
  return Array.from({ length: MAX_KEYBINDINGS_COUNT - visibleDefaults }, (_, index) => ({
    key: "mod+alt+f1",
    command: `script.filler-${index}.run` as const,
  }));
}

||||||| 163c174803
function scriptBindingsAtChatNewCutoff(hiddenChatNewBindings: 0 | 1) {
  const defaults = SharedKeybindings.DEFAULT_RESOLVED_KEYBINDINGS;
  const firstChatNew = defaults.findIndex((binding) => binding.command === "chat.new");
  assert.isAtLeast(firstChatNew, 0);
  const visibleDefaults = defaults.length - firstChatNew - hiddenChatNewBindings;
  return Array.from({ length: MAX_KEYBINDINGS_COUNT - visibleDefaults }, (_, index) => ({
    key: "mod+alt+f1",
    command: `script.filler-${index}.run` as const,
  }));
}

=======
>>>>>>> 48308f146c
it.layer(NodeServices.layer)("keybindings", (it) => {
  it.effect("parses shortcuts including plus key", () =>
    Effect.sync(() => {
      assert.deepEqual(SharedKeybindings.parseKeybindingShortcut("mod+j"), {
        key: "j",
        metaKey: false,
        ctrlKey: false,
        shiftKey: false,
        altKey: false,
        modKey: true,
      });
      assert.deepEqual(SharedKeybindings.parseKeybindingShortcut("mod++"), {
        key: "+",
        metaKey: false,
        ctrlKey: false,
        shiftKey: false,
        altKey: false,
        modKey: true,
      });
      assert.deepEqual(SharedKeybindings.parseKeybindingShortcut(" mod + shift + k "), {
        key: "k",
        metaKey: false,
        ctrlKey: false,
        shiftKey: true,
        altKey: false,
        modKey: true,
      });
      assert.strictEqual(SharedKeybindings.parseKeybindingShortcut("mod+space")?.key, " ");
    }),
  );

  it.effect("compiles valid rule with parsed when AST", () =>
    Effect.sync(() => {
      const compiled = SharedKeybindings.compileResolvedKeybindingRule({
        key: "mod+d",
        command: "terminal.split",
        when: "terminalOpen && !terminalFocus",
      });

      assert.deepEqual(compiled, {
        command: "terminal.split",
        shortcut: {
          key: "d",
          metaKey: false,
          ctrlKey: false,
          shiftKey: false,
          altKey: false,
          modKey: true,
        },
        whenAst: {
          type: "and",
          left: { type: "identifier", name: "terminalOpen" },
          right: {
            type: "not",
            node: { type: "identifier", name: "terminalFocus" },
          },
        },
      });
    }),
  );

<<<<<<< HEAD
  it.effect("rejects invalid rules", () =>
    Effect.sync(() => {
      assert.isNull(
        SharedKeybindings.compileResolvedKeybindingRule({
          key: "mod+shift+d+o",
          command: "terminal.new",
        }),
      );

      assert.isNull(
        SharedKeybindings.compileResolvedKeybindingRule({
          key: "mod+d",
          command: "terminal.split",
          when: "terminalFocus && (",
        }),
      );

      assert.isNull(
        SharedKeybindings.compileResolvedKeybindingRule({
          key: "mod+d",
          command: "terminal.split",
          when: `${"!".repeat(300)}terminalFocus`,
        }),
      );
    }),
  );

  it.effect.each(["missing", "empty"])("bootstraps defaults when the config is %s", (state) =>
||||||| 163c174803
  it.effect("rejects invalid rules", () =>
    Effect.sync(() => {
      assert.isNull(
        SharedKeybindings.compileResolvedKeybindingRule({
          key: "mod+shift+d+o",
          command: "terminal.new",
        }),
      );

      assert.isNull(
        SharedKeybindings.compileResolvedKeybindingRule({
          key: "mod+d",
          command: "terminal.split",
          when: "terminalFocus && (",
        }),
      );

      assert.isNull(
        SharedKeybindings.compileResolvedKeybindingRule({
          key: "mod+d",
          command: "terminal.split",
          when: `${"!".repeat(300)}terminalFocus`,
        }),
      );
    }),
  );

  it.effect("bootstraps default keybindings when config file is missing", () =>
=======
  it.effect("bootstraps default keybindings when config file is missing", () =>
>>>>>>> 48308f146c
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { keybindingsConfigPath } = yield* ServerConfig.ServerConfig;
      assert.isFalse(yield* fs.exists(keybindingsConfigPath));
      if (state === "empty") {
        yield* writeKeybindingsConfig(keybindingsConfigPath, []);
      }

      yield* Effect.gen(function* () {
        const keybindings = yield* Keybindings.Keybindings;
        yield* keybindings.syncDefaultKeybindingsOnStartup;
      });

      const persisted = yield* readKeybindingsConfig(keybindingsConfigPath);
      assert.deepEqual(persisted, SharedKeybindings.DEFAULT_KEYBINDINGS);
      assert.deepStrictEqual(
        persisted.filter((rule) => rule.command === "notes.capture" || rule.key === "alt+n"),
        [optionNotesCapture],
      );
    }).pipe(Effect.provide(layerKeybindings())),
  );

  it.effect("uses defaults in runtime when config is malformed without overriding file", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { keybindingsConfigPath } = yield* ServerConfig.ServerConfig;
      yield* fs.writeFileString(keybindingsConfigPath, "{ not-json");

      const configState = yield* Effect.gen(function* () {
        const keybindings = yield* Keybindings.Keybindings;
        return yield* keybindings.loadConfigState;
      });

      assert.deepEqual(
        configState.keybindings,
        SharedKeybindings.compileResolvedKeybindingsConfig(SharedKeybindings.DEFAULT_KEYBINDINGS),
      );
      assert.deepEqual(configState.issues, [
        {
          kind: "keybindings.malformed-config",
          message: configState.issues[0]?.message ?? "",
        },
      ]);
      assert.equal(yield* fs.readFileString(keybindingsConfigPath), "{ not-json");
    }).pipe(Effect.provide(layerKeybindings())),
  );

  it.effect("ignores invalid entries in runtime and reports them as issues", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { keybindingsConfigPath } = yield* ServerConfig.ServerConfig;
      yield* fs.writeFileString(
        keybindingsConfigPath,
        JSON.stringify([
          { key: "mod+j", command: "terminal.toggle" },
          { key: "mod+shift+d+o", command: "terminal.new" },
          { key: "mod+x", command: "invalid.command" },
          { key: "mod+", command: "sidebar.toggle" },
          { key: "mod+a+++", command: "sidebar.toggle" },
          { key: "mod+shift k", command: "commandPalette.toggle" },
        ]),
      );

      const configState = yield* Effect.gen(function* () {
        const keybindings = yield* Keybindings.Keybindings;
        return yield* keybindings.loadConfigState;
      });

      assert.isTrue(configState.keybindings.some((entry) => entry.command === "terminal.toggle"));
      assert.isFalse(
        configState.keybindings.some((entry) => String(entry.command) === "invalid.command"),
      );
      assert.deepEqual(configState.issues, [
        {
          kind: "keybindings.invalid-entry",
          index: 1,
          message: configState.issues[0]?.message ?? "",
        },
        {
          kind: "keybindings.invalid-entry",
          index: 2,
          message: configState.issues[1]?.message ?? "",
        },
        {
          kind: "keybindings.invalid-entry",
          index: 3,
          message: configState.issues[2]?.message ?? "",
        },
        {
          kind: "keybindings.invalid-entry",
          index: 4,
          message: configState.issues[3]?.message ?? "",
        },
        {
          kind: "keybindings.invalid-entry",
          index: 5,
          message: configState.issues[4]?.message ?? "",
        },
      ]);
      assert.deepEqual(
        configState.keybindings
          .filter((entry) => entry.command === "commandPalette.toggle")
          .map((entry) => entry.shortcut.key),
        ["k"],
      );
    }).pipe(Effect.provide(layerKeybindings())),
  );

  it.effect(
    "upserts missing default keybindings on startup without overriding existing command rules",
    () =>
      Effect.gen(function* () {
        const { keybindingsConfigPath } = yield* ServerConfig.ServerConfig;
        yield* writeKeybindingsConfig(keybindingsConfigPath, [
          { key: "mod+shift+y", command: "terminal.toggle" },
          { key: "mod+shift+r", command: "script.run-tests.run" },
          { key: "mod+shift+b", command: "script.custom-panel.run" },
          {
            key: "mod+shift+b",
            command: "script.custom-composer.run",
            when: "composerFocus",
          },
        ]);

        const keybindings = yield* Keybindings.Keybindings;
        yield* keybindings.syncDefaultKeybindingsOnStartup;

        const persisted = yield* readKeybindingsConfig(keybindingsConfigPath);
        const byCommand = new Map(persisted.map((entry) => [entry.command, entry]));

        const persistedToggle = byCommand.get("terminal.toggle");
        assert.isNotNull(persistedToggle);
        assert.equal(persistedToggle?.key, "mod+shift+y");
        assert.isFalse(
          persisted.some((entry) => entry.command === "terminal.toggle" && entry.key === "mod+j"),
        );

        for (const defaultRule of SharedKeybindings.DEFAULT_KEYBINDINGS) {
          assert.isTrue(byCommand.has(defaultRule.command), `expected ${defaultRule.command}`);
        }
        assert.isTrue(byCommand.has("script.run-tests.run"));

        const configState = yield* keybindings.loadConfigState;
        assert.deepEqual(
          configState.keybindings
            .filter((entry) => entry.shortcut.key === "b" && entry.shortcut.shiftKey)
            .map((entry) => entry.command),
          ["threadPanel.toggle", "script.custom-panel.run", "script.custom-composer.run"],
        );
      }).pipe(Effect.provide(layerKeybindings())),
  );

<<<<<<< HEAD
  it.effect("adds board.open to an existing keybindings file exactly once", () =>
    Effect.gen(function* () {
      const { keybindingsConfigPath } = yield* ServerConfig.ServerConfig;
      const keybindings = yield* Keybindings.Keybindings;
      const boardRules = Effect.map(readKeybindingsConfig(keybindingsConfigPath), (rules) =>
        rules.filter((entry) => entry.command === "board.open"),
      );
      yield* writeKeybindingsConfig(keybindingsConfigPath, [
        { key: "mod+shift+y", command: "terminal.toggle" },
        { key: "mod+alt+s", command: "slack.open", when: "!terminalFocus" },
      ]);

      yield* keybindings.syncDefaultKeybindingsOnStartup;
      const expected = [
        { key: "mod+alt+g", command: "board.open", when: "!terminalFocus" } as const,
      ];
      assert.deepStrictEqual(yield* boardRules, expected);

      yield* keybindings.syncDefaultKeybindingsOnStartup;
      assert.deepStrictEqual(yield* boardRules, expected);
    }).pipe(Effect.provide(layerKeybindings())),
  );

  it.effect("leaves a customized board.open shortcut alone", () =>
    Effect.gen(function* () {
      const { keybindingsConfigPath } = yield* ServerConfig.ServerConfig;
      const keybindings = yield* Keybindings.Keybindings;
      const custom = { key: "alt+b", command: "board.open", when: "!terminalFocus" } as const;
      yield* writeKeybindingsConfig(keybindingsConfigPath, [custom]);

      yield* keybindings.syncDefaultKeybindingsOnStartup;
      const persisted = yield* readKeybindingsConfig(keybindingsConfigPath);
      assert.deepStrictEqual(
        persisted.filter((entry) => entry.command === "board.open"),
        [custom],
      );
    }).pipe(Effect.provide(layerKeybindings())),
  );

  it.effect("does not take mod+alt+g from a rule the user already bound there", () =>
    Effect.gen(function* () {
      const { keybindingsConfigPath } = yield* ServerConfig.ServerConfig;
      const keybindings = yield* Keybindings.Keybindings;
      const custom = { key: "mod+alt+g", command: "chat.new", when: "!terminalFocus" } as const;
      yield* writeKeybindingsConfig(keybindingsConfigPath, [custom]);

      yield* keybindings.syncDefaultKeybindingsOnStartup;
      const persisted = yield* readKeybindingsConfig(keybindingsConfigPath);
      assert.isFalse(persisted.some((entry) => entry.command === "board.open"));
    }).pipe(Effect.provide(layerKeybindings())),
  );

  it.effect.each([
    {
      existing: {
        key: "mod+alt+enter",
        command: "composer.sendBackground",
        when: "composerFocus && draftThreadRoute",
      },
      added: {
        key: "mod+enter",
        command: "composer.sendBackground",
        when: "composerFocus && draftThreadRoute",
      },
    },
    {
      existing: { key: "mod+n", command: "chat.new", when: "!terminalFocus" },
      added: { key: "c", command: "chat.new", when: "prefixActive" },
    },
    { existing: legacyNotesCapture, added: optionNotesCapture },
  ] as const)("adds a late default to $existing.command once", ({ existing, added }) =>
    Effect.gen(function* () {
      const { keybindingsConfigPath } = yield* ServerConfig.ServerConfig;
      const keybindings = yield* Keybindings.Keybindings;
      const commandRules = Effect.map(readKeybindingsConfig(keybindingsConfigPath), (rules) =>
        rules.filter((entry) => entry.command === existing.command),
      );
      yield* writeKeybindingsConfig(keybindingsConfigPath, [existing]);

      yield* keybindings.syncDefaultKeybindingsOnStartup;
      assert.deepStrictEqual(yield* commandRules, [added, existing]);

      yield* keybindings.syncDefaultKeybindingsOnStartup;
      assert.deepStrictEqual(yield* commandRules, [added, existing]);

      yield* writeKeybindingsConfig(keybindingsConfigPath, [existing]);
      yield* keybindings.syncDefaultKeybindingsOnStartup;
      assert.deepStrictEqual(yield* commandRules, [existing]);
    }).pipe(Effect.provide(layerKeybindings())),
  );

  it.effect.each([
    { key: "alt+n", command: "chat.new", when: "!terminalFocus" },
    { key: "mod+n", command: "chat.new", when: "composerFocus" },
    { key: "mod+n", command: "chat.new" },
  ] as const)("leaves customized New chat rule $key / $when alone", (custom) =>
    Effect.gen(function* () {
      const { keybindingsConfigPath } = yield* ServerConfig.ServerConfig;
      const keybindings = yield* Keybindings.Keybindings;
      yield* writeKeybindingsConfig(keybindingsConfigPath, [custom]);
      yield* keybindings.syncDefaultKeybindingsOnStartup;
      const persisted = yield* readKeybindingsConfig(keybindingsConfigPath);
      assert.deepStrictEqual(
        persisted.filter((entry) => entry.command === "chat.new"),
        [custom],
      );
    }).pipe(Effect.provide(layerKeybindings())),
  );

  it.effect.each([
    { key: "c", command: "chat.new", when: "prefixActive" },
    { key: "c", command: "chat.new", when: "false" },
    { key: "c", command: "script.custom.run", when: "prefixActive" },
  ] as const)("preserves an existing prefix action rule $command / $when", (action) =>
    Effect.gen(function* () {
      const { keybindingsConfigPath } = yield* ServerConfig.ServerConfig;
      const keybindings = yield* Keybindings.Keybindings;
      const stock = { key: "mod+n", command: "chat.new", when: "!terminalFocus" } as const;
      yield* writeKeybindingsConfig(keybindingsConfigPath, [stock, action]);
      yield* keybindings.syncDefaultKeybindingsOnStartup;
      const persisted = yield* readKeybindingsConfig(keybindingsConfigPath);
      assert.deepStrictEqual(
        persisted.filter(
          (entry) => entry.command === "chat.new" || entry.command === action.command,
        ),
        [stock, action],
      );
    }).pipe(Effect.provide(layerKeybindings())),
  );

  it.effect("leaves a customized command without the late default", () =>
    Effect.gen(function* () {
      const { keybindingsConfigPath } = yield* ServerConfig.ServerConfig;
      const keybindings = yield* Keybindings.Keybindings;
      const custom = {
        key: "alt+b",
        command: "composer.sendBackground",
        when: "composerFocus && draftThreadRoute",
      } as const;
      yield* writeKeybindingsConfig(keybindingsConfigPath, [custom]);

      yield* keybindings.syncDefaultKeybindingsOnStartup;
      const persisted = yield* readKeybindingsConfig(keybindingsConfigPath);
      assert.deepStrictEqual(
        persisted.filter((entry) => entry.command === "composer.sendBackground"),
        [custom],
      );
    }).pipe(Effect.provide(layerKeybindings())),
  );

  it.effect.each([
    { name: "customized key", notesRules: [{ ...legacyNotesCapture, key: "alt+b" }] },
    { name: "customized condition", notesRules: [{ ...legacyNotesCapture, when: "previewFocus" }] },
    { name: "missing condition", notesRules: [{ key: "mod+alt+k", command: "notes.capture" }] },
    { name: "new binding alone", notesRules: [optionNotesCapture] },
    { name: "both bindings", notesRules: [legacyNotesCapture, optionNotesCapture] },
    {
      name: "disabled new binding",
      notesRules: [legacyNotesCapture, { ...optionNotesCapture, when: "false" }],
    },
    {
      name: "conflicting shortcut without the legacy binding",
      notesRules: [{ ...optionNotesCapture, command: "script.capture-selection.run" }],
    },
    {
      name: "conflicting shortcut alongside the legacy binding",
      notesRules: [
        legacyNotesCapture,
        { ...optionNotesCapture, key: "option+n", command: "script.capture-selection.run" },
      ],
    },
  ] as const)("leaves the config unchanged with a $name", ({ notesRules }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { keybindingsConfigPath } = yield* ServerConfig.ServerConfig;
      const keybindings = yield* Keybindings.Keybindings;
      const rules = SharedKeybindings.DEFAULT_KEYBINDINGS.filter(
        (entry) => entry.command !== "notes.capture",
      );
      const original = JSON.stringify([...rules, ...notesRules]);
      yield* fs.writeFileString(keybindingsConfigPath, original);

      yield* keybindings.syncDefaultKeybindingsOnStartup;

      assert.strictEqual(yield* fs.readFileString(keybindingsConfigPath), original);
    }).pipe(Effect.provide(layerKeybindings())),
  );

  it.effect("adds the note capture binding once when startup syncs overlap", () =>
    Effect.gen(function* () {
      const { keybindingsConfigPath } = yield* ServerConfig.ServerConfig;
      const keybindings = yield* Keybindings.Keybindings;
      yield* writeKeybindingsConfig(keybindingsConfigPath, [legacyNotesCapture]);

      const sync = keybindings.syncDefaultKeybindingsOnStartup;
      yield* Effect.all([sync, sync], { concurrency: 2 });

      const persisted = yield* readKeybindingsConfig(keybindingsConfigPath);
      assert.deepStrictEqual(
        persisted.filter((entry) => entry.command === "notes.capture"),
        [optionNotesCapture, legacyNotesCapture],
      );
    }).pipe(Effect.provide(layerKeybindings())),
  );

  it.effect.each([
    { contents: "", name: "blank file" },
    { contents: `[${JSON.stringify(legacyNotesCapture)},`, name: "invalid JSON" },
    {
      contents: JSON.stringify([legacyNotesCapture, { command: "notes.capture" }]),
      name: "invalid rule",
    },
  ])("preserves a $name during note shortcut migration", ({ contents }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { keybindingsConfigPath } = yield* ServerConfig.ServerConfig;
      const keybindings = yield* Keybindings.Keybindings;
      yield* fs.writeFileString(keybindingsConfigPath, contents);

      yield* keybindings.syncDefaultKeybindingsOnStartup;

      assert.strictEqual(yield* fs.readFileString(keybindingsConfigPath), contents);
    }).pipe(Effect.provide(layerKeybindings())),
  );

  it.effect.each([
    { name: "one slot left", slots: 1, added: [optionNotesCapture] },
    { name: "the entry limit", slots: 0, added: [] },
    { name: "one entry over the limit", slots: -1, added: [] },
  ])("respects capacity for the late note shortcut with $name", ({ slots, added }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { keybindingsConfigPath } = yield* ServerConfig.ServerConfig;
      const keybindings = yield* Keybindings.Keybindings;
      const rules = SharedKeybindings.DEFAULT_KEYBINDINGS.filter(
        (entry) => entry.command !== "notes.capture",
      );
      const fillers = Array.from(
        { length: MAX_KEYBINDINGS_COUNT - rules.length - 1 - slots },
        (_, index) => ({ key: "mod+alt+f1", command: `script.filler-${index}.run` }),
      );
      const original = [...rules, legacyNotesCapture, ...fillers];
      yield* fs.writeFileString(keybindingsConfigPath, JSON.stringify(original));

      yield* keybindings.syncDefaultKeybindingsOnStartup;

      assert.deepStrictEqual(JSON.parse(yield* fs.readFileString(keybindingsConfigPath)), [
        ...added,
        ...original,
      ]);
    }).pipe(Effect.provide(layerKeybindings())),
  );

  it.effect.each([
    {
      existing: {
        key: "mod+alt+enter",
        command: "composer.sendBackground",
        when: "composerFocus && draftThreadRoute",
      },
      addedKey: "mod+enter",
    },
    {
      existing: { key: "mod+n", command: "chat.new", when: "!terminalFocus" },
      addedKey: "c",
    },
    { existing: legacyNotesCapture, addedKey: "alt+n" },
  ] as const)(
    "keeps the late default for $existing.command pending while full",
    ({ existing, addedKey }) =>
      Effect.gen(function* () {
        const { keybindingsConfigPath } = yield* ServerConfig.ServerConfig;
        const keybindings = yield* Keybindings.Keybindings;
        const fillers = Array.from({ length: MAX_KEYBINDINGS_COUNT - 1 }, (_, index) => ({
          key: "mod+alt+f1",
          command: `script.filler-${index}.run` as const,
        }));
        const hasLateDefault = Effect.map(readKeybindingsConfig(keybindingsConfigPath), (rules) =>
          rules.some((entry) => entry.command === existing.command && entry.key === addedKey),
        );

        yield* writeKeybindingsConfig(keybindingsConfigPath, [existing, ...fillers]);
        yield* keybindings.syncDefaultKeybindingsOnStartup;
        assert.isFalse(yield* hasLateDefault);

        yield* writeKeybindingsConfig(keybindingsConfigPath, [existing]);
        yield* keybindings.syncDefaultKeybindingsOnStartup;
        assert.isTrue(yield* hasLateDefault);
      }).pipe(Effect.provide(layerKeybindings())),
  );

||||||| 163c174803
  it.effect("adds a late default to an existing command once", () =>
    Effect.gen(function* () {
      const { keybindingsConfigPath } = yield* ServerConfig.ServerConfig;
      const keybindings = yield* Keybindings.Keybindings;
      const when = "composerFocus && draftThreadRoute";
      const existing = { key: "mod+alt+enter", command: "composer.sendBackground", when } as const;
      const backgroundRules = Effect.map(readKeybindingsConfig(keybindingsConfigPath), (rules) =>
        rules.filter((entry) => entry.command === "composer.sendBackground"),
      );
      yield* writeKeybindingsConfig(keybindingsConfigPath, [existing]);

      yield* keybindings.syncDefaultKeybindingsOnStartup;
      assert.deepStrictEqual(yield* backgroundRules, [
        { key: "mod+enter", command: "composer.sendBackground", when },
        existing,
      ]);

      yield* writeKeybindingsConfig(keybindingsConfigPath, [existing]);
      yield* keybindings.syncDefaultKeybindingsOnStartup;
      assert.deepStrictEqual(yield* backgroundRules, [existing]);
    }).pipe(Effect.provide(layerKeybindings())),
  );

  it.effect("leaves a customized command without the late default", () =>
    Effect.gen(function* () {
      const { keybindingsConfigPath } = yield* ServerConfig.ServerConfig;
      const keybindings = yield* Keybindings.Keybindings;
      const custom = {
        key: "alt+b",
        command: "composer.sendBackground",
        when: "composerFocus && draftThreadRoute",
      } as const;
      yield* writeKeybindingsConfig(keybindingsConfigPath, [custom]);

      yield* keybindings.syncDefaultKeybindingsOnStartup;
      const persisted = yield* readKeybindingsConfig(keybindingsConfigPath);
      assert.deepStrictEqual(
        persisted.filter((entry) => entry.command === "composer.sendBackground"),
        [custom],
      );
    }).pipe(Effect.provide(layerKeybindings())),
  );

  it.effect("keeps a late default pending while the config is full", () =>
    Effect.gen(function* () {
      const { keybindingsConfigPath } = yield* ServerConfig.ServerConfig;
      const keybindings = yield* Keybindings.Keybindings;
      const when = "composerFocus && draftThreadRoute";
      const existing = { key: "mod+alt+enter", command: "composer.sendBackground", when } as const;
      const fillers = Array.from({ length: MAX_KEYBINDINGS_COUNT - 1 }, (_, index) => ({
        key: "mod+alt+f1",
        command: `script.filler-${index}.run` as const,
      }));
      const hasModEnter = Effect.map(readKeybindingsConfig(keybindingsConfigPath), (rules) =>
        rules.some(
          (entry) => entry.command === "composer.sendBackground" && entry.key === "mod+enter",
        ),
      );

      yield* writeKeybindingsConfig(keybindingsConfigPath, [existing, ...fillers]);
      yield* keybindings.syncDefaultKeybindingsOnStartup;
      assert.isFalse(yield* hasModEnter);

      yield* writeKeybindingsConfig(keybindingsConfigPath, [existing]);
      yield* keybindings.syncDefaultKeybindingsOnStartup;
      assert.isTrue(yield* hasModEnter);
    }).pipe(Effect.provide(layerKeybindings())),
  );

=======
>>>>>>> 48308f146c
  it.effect("skips conflicting default keybindings on startup and logs a detailed warning", () => {
    const messages: string[] = [];
    const logger = Logger.make(({ message }) => {
      messages.push(String(message));
    });

    return Effect.gen(function* () {
      const { keybindingsConfigPath } = yield* ServerConfig.ServerConfig;
      yield* writeKeybindingsConfig(keybindingsConfigPath, [
        { key: "mod+j", command: "script.custom-action.run" },
      ]);

      yield* Effect.gen(function* () {
        const keybindings = yield* Keybindings.Keybindings;
        yield* keybindings.syncDefaultKeybindingsOnStartup;
      });

      const persisted = yield* readKeybindingsConfig(keybindingsConfigPath);
      assert.isFalse(persisted.some((entry) => entry.command === "terminal.toggle"));
      assert.isTrue(persisted.some((entry) => entry.command === "script.custom-action.run"));

      assert.isTrue(
        messages.some((message) =>
          message.includes("skipping default keybinding due to shortcut conflict"),
        ),
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(layerKeybindings(), Logger.layer([logger], { mergeWithExisting: false })),
      ),
    );
  });

  it.effect("appends additional custom keybindings for the same command", () =>
    Effect.gen(function* () {
      const { keybindingsConfigPath } = yield* ServerConfig.ServerConfig;
      yield* writeKeybindingsConfig(keybindingsConfigPath, [
        { key: "mod+r", command: "script.run-tests.run" },
      ]);
      yield* Effect.gen(function* () {
        const keybindings = yield* Keybindings.Keybindings;
        return yield* keybindings.upsertKeybindingRule({
          key: "mod+shift+r",
          command: "script.run-tests.run",
        });
      });

      const persisted = yield* readKeybindingsConfig(keybindingsConfigPath);
      const persistedView = persisted.map(({ key, command }) => ({ key, command }));
      assert.deepEqual(persistedView, [
        { key: "mod+r", command: "script.run-tests.run" },
        { key: "mod+shift+r", command: "script.run-tests.run" },
      ]);
    }).pipe(Effect.provide(layerKeybindings())),
  );

  it.effect("replaces only the targeted custom keybinding", () =>
    Effect.gen(function* () {
      const { keybindingsConfigPath } = yield* ServerConfig.ServerConfig;
      yield* writeKeybindingsConfig(keybindingsConfigPath, [
        { key: "mod+r", command: "script.run-tests.run" },
        { key: "mod+shift+r", command: "script.run-tests.run" },
      ]);
      yield* Effect.gen(function* () {
        const keybindings = yield* Keybindings.Keybindings;
        return yield* keybindings.upsertKeybindingRule({
          key: "mod+alt+r",
          command: "script.run-tests.run",
          replace: { key: "mod+r", command: "script.run-tests.run" },
        });
      });

      const persisted = yield* readKeybindingsConfig(keybindingsConfigPath);
      const persistedView = persisted.map(({ key, command }) => ({ key, command }));
      assert.deepEqual(persistedView, [
        { key: "mod+shift+r", command: "script.run-tests.run" },
        { key: "mod+alt+r", command: "script.run-tests.run" },
      ]);
    }).pipe(Effect.provide(layerKeybindings())),
  );

  it.effect("removes only the targeted custom keybinding", () =>
    Effect.gen(function* () {
      const { keybindingsConfigPath } = yield* ServerConfig.ServerConfig;
      yield* writeKeybindingsConfig(keybindingsConfigPath, [
        { key: "mod+r", command: "script.run-tests.run" },
        { key: "mod+shift+r", command: "script.run-tests.run" },
      ]);
      yield* Effect.gen(function* () {
        const keybindings = yield* Keybindings.Keybindings;
        return yield* keybindings.removeKeybindingRule({
          key: "mod+r",
          command: "script.run-tests.run",
        });
      });

      const persisted = yield* readKeybindingsConfig(keybindingsConfigPath);
      const persistedView = persisted.map(({ key, command }) => ({ key, command }));
      assert.deepEqual(persistedView, [{ key: "mod+shift+r", command: "script.run-tests.run" }]);
    }).pipe(Effect.provide(layerKeybindings())),
  );

  it.effect("preserves sibling shortcuts when editing an inherited shortcut", () =>
    Effect.gen(function* () {
      const { keybindingsConfigPath } = yield* ServerConfig.ServerConfig;
      const keybindings = yield* Keybindings.Keybindings;
      const target = { key: "mod+shift+o", command: "chat.new", when: "!terminalFocus" } as const;
      const siblings = defaultChatNewRules.filter((rule) => rule.key !== target.key);
      const unrelated = { ...target, key: "mod+n", command: "threadPanel.toggle" } as const;
      yield* writeKeybindingsConfig(keybindingsConfigPath, [unrelated]);

      const replacement = { ...target, key: "f8" };
      const saved = yield* keybindings.upsertKeybindingRule({
        ...replacement,
        replace: { ...target, key: "Shift+Mod+O", when: "!(terminalFocus)" },
      });
      const relevant = (rule: (typeof saved.keybindings)[number]) =>
        rule.command === target.command || rule.command === unrelated.command;
      const expected = SharedKeybindings.compileResolvedKeybindingsConfig([
        ...siblings,
        unrelated,
        replacement,
      ]);
      assert.deepEqual(saved.keybindings.filter(relevant), expected);

      yield* keybindings.syncDefaultKeybindingsOnStartup;
      const snapshot = yield* keybindings.getSnapshot;
      assert.deepEqual(snapshot.keybindings.filter(relevant), expected);
    }).pipe(Effect.provide(layerKeybindings())),
  );

  it.effect("preserves sibling shortcuts when replacing a shortcut this config lacks", () =>
    Effect.gen(function* () {
      const { keybindingsConfigPath } = yield* ServerConfig.ServerConfig;
      const keybindings = yield* Keybindings.Keybindings;
      const reset = { key: "mod+shift+o", command: "chat.new", when: "!terminalFocus" } as const;
      const sibling = { ...reset, key: "mod+n" };
      yield* writeKeybindingsConfig(keybindingsConfigPath, []);

      const saved = yield* keybindings.upsertKeybindingRule({
        ...reset,
        replace: { ...reset, key: "f8" },
      });
      assert.deepEqual(
        saved.keybindings.filter((rule) => rule.command === reset.command),
        SharedKeybindings.compileResolvedKeybindingsConfig([sibling, reset]),
      );
    }).pipe(Effect.provide(layerKeybindings())),
  );

  it.effect("preserves sibling shortcuts when adding to an inherited command", () =>
    Effect.gen(function* () {
      const { keybindingsConfigPath } = yield* ServerConfig.ServerConfig;
      const keybindings = yield* Keybindings.Keybindings;
      yield* writeKeybindingsConfig(keybindingsConfigPath, []);

      const added = { key: "f9", command: "chat.new" } as const;
      const saved = yield* keybindings.upsertKeybindingRule(added);
      assert.deepEqual(
        saved.keybindings.filter((rule) => rule.command === added.command),
        SharedKeybindings.compileResolvedKeybindingsConfig([...defaultChatNewRules, added]),
      );
    }).pipe(Effect.provide(layerKeybindings())),
  );

<<<<<<< HEAD
  it.effect("preserves sibling shortcuts by rejecting an edit that would evict saved rules", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { keybindingsConfigPath } = yield* ServerConfig.ServerConfig;
      const keybindings = yield* Keybindings.Keybindings;
      const original = JSON.stringify([
        { key: "f7", command: "terminal.new" },
        ...Array.from({ length: MAX_KEYBINDINGS_COUNT - 2 }, (_, index) => ({
          key: "f1",
          command: `future.command-${index}`,
        })),
      ]);
      yield* fs.writeFileString(keybindingsConfigPath, original);

      const target = { key: "mod+n", command: "chat.new", when: "!terminalFocus" } as const;
      const result = yield* toDetailResult(
        keybindings.upsertKeybindingRule({ ...target, key: "f8", replace: target }),
      );
      assertFailure(result, "Not enough room to save this shortcut and its inherited shortcuts.");
      assert.equal(yield* fs.readFileString(keybindingsConfigPath), original);
    }).pipe(Effect.provide(layerKeybindings())),
  );

  it.effect("preserves sibling shortcuts only if visible within the binding limit", () =>
    Effect.gen(function* () {
      const { keybindingsConfigPath } = yield* ServerConfig.ServerConfig;
      const keybindings = yield* Keybindings.Keybindings;
      yield* writeKeybindingsConfig(keybindingsConfigPath, scriptBindingsAtChatNewCutoff(1));

      const visibleChatNewRules = defaultChatNewRules.slice(1);
      const target = visibleChatNewRules[0]!;
      const local = "chat.newLocal";
      const relevant = (rule: { readonly command: KeybindingCommand }) =>
        rule.command === target.command || rule.command === local;
      const before = yield* keybindings.getSnapshot;
      assert.deepEqual(
        before.keybindings.filter(relevant),
        SharedKeybindings.compileResolvedKeybindingsConfig(
          SharedKeybindings.DEFAULT_KEYBINDINGS.filter(relevant).slice(1),
        ),
      );

      const replacement = { ...target, key: "f8" };
      const saved = yield* keybindings.upsertKeybindingRule({ ...replacement, replace: target });
      assert.deepEqual(
        saved.keybindings.filter(relevant),
        SharedKeybindings.compileResolvedKeybindingsConfig([
          ...SharedKeybindings.DEFAULT_KEYBINDINGS.filter((rule) => rule.command === local),
          ...visibleChatNewRules.slice(1),
          replacement,
        ]),
      );
    }).pipe(Effect.provide(layerKeybindings())),
  );

  it.effect(
    "preserves sibling shortcuts when an inherited edit target has since become hidden",
    () =>
      Effect.gen(function* () {
        const { keybindingsConfigPath } = yield* ServerConfig.ServerConfig;
        const keybindings = yield* Keybindings.Keybindings;
        yield* writeKeybindingsConfig(keybindingsConfigPath, scriptBindingsAtChatNewCutoff(0));

        const [target, ...siblings] = defaultChatNewRules;
        if (target === undefined) throw new Error("Missing default chat.new shortcut");
        const isChatNew = (binding: { readonly command: KeybindingCommand }) =>
          binding.command === target.command;
        const before = yield* keybindings.getSnapshot;
        assert.deepEqual(
          before.keybindings.filter(isChatNew),
          SharedKeybindings.compileResolvedKeybindingsConfig(defaultChatNewRules),
        );

        const afterUnrelatedSave = yield* keybindings.upsertKeybindingRule({
          key: "mod+alt+f1",
          command: "script.extra.run",
        });
        assert.deepEqual(
          afterUnrelatedSave.keybindings.filter(isChatNew),
          SharedKeybindings.compileResolvedKeybindingsConfig(siblings),
        );

        const replacement = { ...target, key: "f8" };
        const saved = yield* keybindings.upsertKeybindingRule({ ...replacement, replace: target });
        assert.deepEqual(
          saved.keybindings.filter(isChatNew),
          SharedKeybindings.compileResolvedKeybindingsConfig([...siblings, replacement]),
        );
      }).pipe(Effect.provide(layerKeybindings())),
  );

||||||| 163c174803
  it.effect("preserves sibling shortcuts by rejecting an edit that would evict saved rules", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { keybindingsConfigPath } = yield* ServerConfig.ServerConfig;
      const keybindings = yield* Keybindings.Keybindings;
      const original = JSON.stringify([
        { key: "f7", command: "terminal.new" },
        ...Array.from({ length: MAX_KEYBINDINGS_COUNT - 2 }, (_, index) => ({
          key: "f1",
          command: `future.command-${index}`,
        })),
      ]);
      yield* fs.writeFileString(keybindingsConfigPath, original);

      const target = { key: "mod+n", command: "chat.new", when: "!terminalFocus" } as const;
      const result = yield* toDetailResult(
        keybindings.upsertKeybindingRule({ ...target, key: "f8", replace: target }),
      );
      assertFailure(result, "Not enough room to save this shortcut and its inherited shortcuts.");
      assert.equal(yield* fs.readFileString(keybindingsConfigPath), original);
    }).pipe(Effect.provide(layerKeybindings())),
  );

  it.effect("preserves sibling shortcuts only if visible within the binding limit", () =>
    Effect.gen(function* () {
      const { keybindingsConfigPath } = yield* ServerConfig.ServerConfig;
      const keybindings = yield* Keybindings.Keybindings;
      yield* writeKeybindingsConfig(keybindingsConfigPath, scriptBindingsAtChatNewCutoff(1));

      const target = { key: "mod+shift+o", command: "chat.new", when: "!terminalFocus" } as const;
      const local = { ...target, key: "mod+shift+n", command: "chat.newLocal" } as const;
      const relevant = (rule: { readonly command: KeybindingCommand }) =>
        rule.command === target.command || rule.command === local.command;
      const before = yield* keybindings.getSnapshot;
      assert.deepEqual(
        before.keybindings.filter(relevant),
        SharedKeybindings.compileResolvedKeybindingsConfig([target, local]),
      );

      const replacement = { ...target, key: "f8" };
      const saved = yield* keybindings.upsertKeybindingRule({ ...replacement, replace: target });
      assert.deepEqual(
        saved.keybindings.filter(relevant),
        SharedKeybindings.compileResolvedKeybindingsConfig([local, replacement]),
      );
    }).pipe(Effect.provide(layerKeybindings())),
  );

  it.effect(
    "preserves sibling shortcuts when an inherited edit target has since become hidden",
    () =>
      Effect.gen(function* () {
        const { keybindingsConfigPath } = yield* ServerConfig.ServerConfig;
        const keybindings = yield* Keybindings.Keybindings;
        yield* writeKeybindingsConfig(keybindingsConfigPath, scriptBindingsAtChatNewCutoff(0));

        const target = { key: "mod+n", command: "chat.new", when: "!terminalFocus" } as const;
        const sibling = { ...target, key: "mod+shift+o" };
        const isChatNew = (binding: { readonly command: KeybindingCommand }) =>
          binding.command === target.command;
        const before = yield* keybindings.getSnapshot;
        assert.deepEqual(
          before.keybindings.filter(isChatNew),
          SharedKeybindings.compileResolvedKeybindingsConfig([target, sibling]),
        );

        const afterUnrelatedSave = yield* keybindings.upsertKeybindingRule({
          key: "mod+alt+f1",
          command: "script.extra.run",
        });
        assert.deepEqual(
          afterUnrelatedSave.keybindings.filter(isChatNew),
          SharedKeybindings.compileResolvedKeybindingsConfig([sibling]),
        );

        const replacement = { ...target, key: "f8" };
        const saved = yield* keybindings.upsertKeybindingRule({ ...replacement, replace: target });
        assert.deepEqual(
          saved.keybindings.filter(isChatNew),
          SharedKeybindings.compileResolvedKeybindingsConfig([sibling, replacement]),
        );
      }).pipe(Effect.provide(layerKeybindings())),
  );

=======
>>>>>>> 48308f146c
  it.effect("unassigns a shortcut without restoring it on startup and can reassign it", () =>
    Effect.gen(function* () {
      const { keybindingsConfigPath } = yield* ServerConfig.ServerConfig;
      yield* writeKeybindingsConfig(keybindingsConfigPath, []);
      const keybindings = yield* Keybindings.Keybindings;
      const target = SharedKeybindings.DEFAULT_KEYBINDINGS.find(
        (rule) => rule.command === "composer.sendBackground",
      )!;
      const siblings = SharedKeybindings.DEFAULT_KEYBINDINGS.filter(
        (rule) => rule.command === target.command && rule !== target,
      );
      const removed = yield* keybindings.upsertKeybindingRule({
        ...target,
        when: "false",
        replace: target,
      });
      const expected = SharedKeybindings.compileResolvedKeybindingsConfig([
        ...siblings,
        { ...target, when: "false" },
      ]);
      assert.deepEqual(
        removed.keybindings.filter((rule) => rule.command === target.command),
        expected,
      );
      yield* keybindings.syncDefaultKeybindingsOnStartup;
      const snapshot = yield* keybindings.getSnapshot;
      assert.deepEqual(
        snapshot.keybindings.filter((rule) => rule.command === target.command),
        expected,
      );
      const restored = yield* keybindings.upsertKeybindingRule({
        ...target,
        replace: { ...target, when: "false" },
      });
      assert.deepEqual(
        restored.keybindings.filter((rule) => rule.command === target.command),
        SharedKeybindings.compileResolvedKeybindingsConfig([...siblings, target]),
      );
    }).pipe(Effect.provide(layerKeybindings())),
  );

  it.effect("keeps entries it cannot decode when editing other keybindings", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { keybindingsConfigPath } = yield* ServerConfig.ServerConfig;
      const futureCommand = { key: "mod+shift+k", command: "command.from-a-newer-build" };
      const badShortcut = { key: "mod+shift+d+o", command: "terminal.new" };
      yield* fs.writeFileString(
        keybindingsConfigPath,
        JSON.stringify([
          { key: "mod+r", command: "script.run-tests.run" },
          futureCommand,
          badShortcut,
        ]),
      );
      const keybindings = yield* Keybindings.Keybindings;
      const persisted = Effect.map(fs.readFileString(keybindingsConfigPath), JSON.parse);

      const saved = yield* keybindings.upsertKeybindingRule({
        key: "mod+shift+r",
        command: "script.run-tests.run",
      });
      assert.equal(saved.issues.length, 2);
      assert.deepEqual(yield* persisted, [
        { key: "mod+r", command: "script.run-tests.run" },
        futureCommand,
        badShortcut,
        { key: "mod+shift+r", command: "script.run-tests.run" },
      ]);

      const removed = yield* keybindings.removeKeybindingRule({
        key: "mod+r",
        command: "script.run-tests.run",
      });
      assert.deepEqual(yield* persisted, [
        futureCommand,
        badShortcut,
        { key: "mod+shift+r", command: "script.run-tests.run" },
      ]);
      const { issues } = yield* keybindings.loadConfigState;
      assert.deepEqual(removed.issues, issues);
      assert.deepEqual(
        issues.map((issue) => issue.kind === "keybindings.invalid-entry" && issue.index),
        [0, 1],
      );
    }).pipe(Effect.provide(layerKeybindings())),
  );

  it.effect("refuses to overwrite malformed keybindings config", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { keybindingsConfigPath } = yield* ServerConfig.ServerConfig;
      yield* fs.writeFileString(keybindingsConfigPath, "{ not-json");

      const result = yield* Effect.gen(function* () {
        const keybindings = yield* Keybindings.Keybindings;
        return yield* keybindings.upsertKeybindingRule({
          key: "mod+shift+r",
          command: "script.run-tests.run",
        });
      }).pipe(toDetailResult);
      assertFailure(result, "expected JSON array");

      const persistedRaw = yield* fs.readFileString(keybindingsConfigPath);
      assert.equal(persistedRaw, "{ not-json");
    }).pipe(Effect.provide(layerKeybindings())),
  );
});
