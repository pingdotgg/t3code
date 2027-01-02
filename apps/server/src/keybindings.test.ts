import {
  KeybindingRule,
  KeybindingsConfig,
  KeybindingsConfigError,
} from "@t3tools/contracts/keybindings";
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

  it.effect("bootstraps default keybindings when config file is missing", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { keybindingsConfigPath } = yield* ServerConfig.ServerConfig;
      assert.isFalse(yield* fs.exists(keybindingsConfigPath));

      const keybindings = yield* Keybindings.Keybindings;
      yield* keybindings.syncDefaultKeybindingsOnStartup;

      const persisted = yield* readKeybindingsConfig(keybindingsConfigPath);
      assert.deepEqual(persisted, SharedKeybindings.DEFAULT_KEYBINDINGS);
    }).pipe(Effect.provide(layerKeybindings())),
  );

  it.effect("uses defaults in runtime when config is malformed without overriding file", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { keybindingsConfigPath } = yield* ServerConfig.ServerConfig;
      yield* fs.writeFileString(keybindingsConfigPath, "{ not-json");

      const keybindings = yield* Keybindings.Keybindings;
      const configState = yield* keybindings.loadConfigState;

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
          { key: "mod+a+++", command: "sidebar.toggle", when: "isMac" },
          { key: "mod+shift k", command: "commandPalette.toggle" },
          { key: "mod+y", command: "terminal.new", when: "isMac &&" },
          { key: 5, command: "terminal.new" },
        ]),
      );

      const keybindings = yield* Keybindings.Keybindings;
      const configState = yield* keybindings.loadConfigState;

      assert.isTrue(configState.keybindings.some((entry) => entry.command === "terminal.toggle"));
      assert.isFalse(
        configState.keybindings.some((entry) => String(entry.command) === "invalid.command"),
      );
      assert.deepEqual(configState.issues, [
        {
          kind: "keybindings.invalid-entry",
          index: 1,
          entry: { key: "mod+shift+d+o", command: "terminal.new" },
          invalidField: "key",
          message: 'Invalid key "mod+shift+d+o" for terminal.new.',
        },
        {
          kind: "keybindings.invalid-entry",
          index: 2,
          entry: { key: "mod+x", command: "invalid.command" },
          invalidField: "command",
          message: 'Unknown command "invalid.command".',
        },
        {
          kind: "keybindings.invalid-entry",
          index: 3,
          entry: { key: "mod+", command: "sidebar.toggle" },
          invalidField: "key",
          message: 'Invalid key "mod+" for sidebar.toggle.',
        },
        {
          kind: "keybindings.invalid-entry",
          index: 4,
          entry: { key: "mod+a+++", command: "sidebar.toggle", when: "isMac" },
          invalidField: "key",
          message: 'Invalid key "mod+a+++" for sidebar.toggle.',
        },
        {
          kind: "keybindings.invalid-entry",
          index: 5,
          entry: { key: "mod+shift k", command: "commandPalette.toggle" },
          invalidField: "key",
          message: 'Invalid key "mod+shift k" for commandPalette.toggle.',
        },
        {
          kind: "keybindings.invalid-entry",
          index: 6,
          entry: { key: "mod+y", command: "terminal.new", when: "isMac &&" },
          invalidField: "when",
          message: 'Invalid "when" condition for terminal.new.',
        },
        {
          kind: "keybindings.invalid-entry",
          index: 7,
          entry: { command: "terminal.new" },
          message: "A keybinding needs a key and a command.",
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

  it.effect("moves the saved Ctrl+Tab defaults to sidebar order only once", () =>
    Effect.gen(function* () {
      const { keybindingsConfigPath } = yield* ServerConfig.ServerConfig;
      const recent = { key: "ctrl+tab", command: "thread.recent.next", when: "isDesktop" } as const;
      const custom = { key: "ctrl+j", command: "thread.recent.next" } as const;
      yield* writeKeybindingsConfig(keybindingsConfigPath, [
        { key: "mod+shift+]", command: "thread.next" },
        { key: "mod+shift+[", command: "thread.previous" },
        recent,
        { key: "ctrl+shift+tab", command: "thread.recent.previous", when: "isDesktop" },
        custom,
      ]);

      const keybindings = yield* Keybindings.Keybindings;
      yield* keybindings.syncDefaultKeybindingsOnStartup;
      const persisted = yield* readKeybindingsConfig(keybindingsConfigPath);
      assert.deepEqual(
        persisted.filter((rule) => rule.key.endsWith("+tab")),
        [
          { key: "ctrl+tab", command: "thread.next", when: "isDesktop" },
          { key: "ctrl+shift+tab", command: "thread.previous", when: "isDesktop" },
        ],
      );
      assert.deepEqual(
        persisted.filter((rule) => rule.command === "thread.recent.next"),
        [custom],
      );

      // A user can opt back into recent threads after upgrading.
      yield* keybindings.upsertKeybindingRule({
        ...recent,
        replace: { ...recent, command: "thread.next" },
      });
      yield* keybindings.syncDefaultKeybindingsOnStartup;
      assert.deepEqual((yield* readKeybindingsConfig(keybindingsConfigPath)).at(-1), recent);
    }).pipe(Effect.provide(layerKeybindings())),
  );

  it.effect("adds Ctrl+Tab to stable configs that already recorded the first migrations", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { keybindingsConfigPath } = yield* ServerConfig.ServerConfig;
      const saved: readonly KeybindingRule[] = [
        { key: "mod+shift+[", command: "thread.previous" },
        { key: "mod+shift+]", command: "thread.next" },
      ];
      const keybindings = yield* Keybindings.Keybindings;
      const tabRulesAfterSync = Effect.gen(function* () {
        yield* keybindings.syncDefaultKeybindingsOnStartup;
        const persisted = yield* readKeybindingsConfig(keybindingsConfigPath);
        return persisted.filter((rule) => rule.key.endsWith("+tab"));
      });
      const tabRulesAfterUpgrade = Effect.fnUntraced(function* (rules: readonly KeybindingRule[]) {
        yield* writeKeybindingsConfig(keybindingsConfigPath, rules);
        yield* fileSystem.writeFileString(
          path.join(path.dirname(keybindingsConfigPath), "keybindings-migrations"),
          "thread.next:ctrl+tab\nthread.previous:ctrl+shift+tab\n",
        );
        return yield* tabRulesAfterSync;
      });
      assert.deepEqual(yield* tabRulesAfterUpgrade(saved), [
        { key: "ctrl+tab", command: "thread.next", when: "isDesktop" },
        { key: "ctrl+shift+tab", command: "thread.previous", when: "isDesktop" },
      ]);

      // Deleting them afterwards sticks.
      yield* writeKeybindingsConfig(keybindingsConfigPath, saved);
      assert.deepEqual(yield* tabRulesAfterSync, []);

      // A condition the user narrowed is not widened by a second rule.
      const narrowed: readonly KeybindingRule[] = [
        { key: "ctrl+tab", command: "thread.next", when: "isDesktop && !terminalFocus" },
        { key: "ctrl+shift+tab", command: "thread.previous", when: "isDesktop && !terminalFocus" },
      ];
      assert.deepEqual(yield* tabRulesAfterUpgrade([...saved, ...narrowed]), narrowed);

      // A direction the user moved to another key keeps only that key.
      const remapped: KeybindingRule = { key: "ctrl+alt+y", command: "thread.next" };
      assert.deepEqual(yield* tabRulesAfterUpgrade([...saved, remapped]), [
        { key: "ctrl+shift+tab", command: "thread.previous", when: "isDesktop" },
      ]);
    }).pipe(Effect.provide(layerKeybindings())),
  );

  it.effect("moves configs saved with Cmd+Shift+3/4 usage shortcuts to the macOS ones", () =>
    Effect.gen(function* () {
      const { keybindingsConfigPath } = yield* ServerConfig.ServerConfig;
      yield* writeKeybindingsConfig(keybindingsConfigPath, [
        { key: "mod+shift+3", command: "usage.period.month", when: "usagePageOpen" },
        { key: "mod+shift+4", command: "usage.period.quarter", when: "usagePageOpen" },
      ]);

      const keybindings = yield* Keybindings.Keybindings;
      yield* keybindings.syncDefaultKeybindingsOnStartup;

      const persisted = yield* readKeybindingsConfig(keybindingsConfigPath);
      const usageRules = persisted.filter(
        (entry) =>
          entry.command === "usage.period.month" || entry.command === "usage.period.quarter",
      );
      assert.deepEqual(usageRules, [
        { key: "mod+alt+3", command: "usage.period.month", when: "usagePageOpen && isMac" },
        { key: "mod+alt+4", command: "usage.period.quarter", when: "usagePageOpen && isMac" },
        { key: "mod+shift+3", command: "usage.period.month", when: "usagePageOpen && !isMac" },
        { key: "mod+shift+4", command: "usage.period.quarter", when: "usagePageOpen && !isMac" },
      ]);
    }).pipe(Effect.provide(layerKeybindings())),
  );

  it.effect("adds terminal history shortcuts only alongside unchanged history defaults", () =>
    Effect.gen(function* () {
      const { keybindingsConfigPath } = yield* ServerConfig.ServerConfig;
      const back = { key: "mod+[", command: "navigation.back", when: "!terminalFocus" } as const;
      const forward = { key: "alt+arrowright", command: "navigation.forward" } as const;
      yield* writeKeybindingsConfig(keybindingsConfigPath, [back, forward]);

      const keybindings = yield* Keybindings.Keybindings;
      yield* keybindings.syncDefaultKeybindingsOnStartup;

      const persisted = yield* readKeybindingsConfig(keybindingsConfigPath);
      assert.deepEqual(
        persisted.filter((rule) => rule.command.startsWith("navigation.")),
        [
          { key: "cmd+[", command: "navigation.back", when: "terminalFocus && isMac" },
          back,
          forward,
        ],
      );
    }).pipe(Effect.provide(layerKeybindings())),
  );

  it.effect("skips terminal history backfill when custom terminal overrides already exist", () =>
    Effect.gen(function* () {
      const { keybindingsConfigPath } = yield* ServerConfig.ServerConfig;
      const back = { key: "mod+[", command: "navigation.back", when: "!terminalFocus" } as const;
      const customBack = {
        key: "alt+[",
        command: "navigation.back",
        when: "terminalFocus",
      } as const;
      const forward = {
        key: "mod+]",
        command: "navigation.forward",
        when: "!terminalFocus",
      } as const;
      const customForward = {
        key: "cmd+]",
        command: "navigation.forward",
        when: "terminalFocus",
      } as const;
      yield* writeKeybindingsConfig(keybindingsConfigPath, [
        back,
        customBack,
        forward,
        customForward,
      ]);

      const keybindings = yield* Keybindings.Keybindings;
      yield* keybindings.syncDefaultKeybindingsOnStartup;

      const persisted = yield* readKeybindingsConfig(keybindingsConfigPath);
      assert.deepEqual(
        persisted.filter((rule) => rule.command.startsWith("navigation.")),
        [back, customBack, forward, customForward],
      );
    }).pipe(Effect.provide(layerKeybindings())),
  );

  it.effect("skips conflicting default keybindings on startup and logs a detailed warning", () => {
    const messages: string[] = [];
    const logger = Logger.make(({ message }) => {
      messages.push(String(message));
    });

    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { keybindingsConfigPath } = yield* ServerConfig.ServerConfig;
      const custom = { key: "mod+j", command: "script.custom-action.run", note: "mine" };
      yield* fs.writeFileString(keybindingsConfigPath, JSON.stringify([custom]));

      const keybindings = yield* Keybindings.Keybindings;
      yield* keybindings.syncDefaultKeybindingsOnStartup;

      const persisted = yield* readKeybindingsConfig(keybindingsConfigPath);
      assert.isFalse(persisted.some((entry) => entry.command === "terminal.toggle"));
      assert.isTrue(persisted.some((entry) => entry.command === "script.custom-action.run"));
      assert.deepEqual(JSON.parse(yield* fs.readFileString(keybindingsConfigPath)).at(-1), custom);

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
      const keybindings = yield* Keybindings.Keybindings;
      yield* keybindings.upsertKeybindingRule({
        key: "mod+shift+r",
        command: "script.run-tests.run",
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
      const keybindings = yield* Keybindings.Keybindings;
      yield* keybindings.upsertKeybindingRule({
        key: "mod+alt+r",
        command: "script.run-tests.run",
        replace: { key: "mod+r", command: "script.run-tests.run" },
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
      const keybindings = yield* Keybindings.Keybindings;
      yield* keybindings.removeKeybindingRule({
        key: "mod+r",
        command: "script.run-tests.run",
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
      const sibling = { ...target, key: "mod+n" };
      const unrelated = { ...sibling, command: "threadPanel.toggle" } as const;
      yield* writeKeybindingsConfig(keybindingsConfigPath, [unrelated]);

      const replacement = { ...target, key: "f8" };
      const saved = yield* keybindings.upsertKeybindingRule({
        ...replacement,
        replace: { ...target, key: "Shift+Mod+O", when: "!(terminalFocus)" },
      });
      const relevant = (rule: (typeof saved.keybindings)[number]) =>
        rule.command === target.command || rule.command === unrelated.command;
      const expected = SharedKeybindings.compileResolvedKeybindingsConfig([
        sibling,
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
        SharedKeybindings.compileResolvedKeybindingsConfig([
          { key: "mod+n", command: added.command, when: "!terminalFocus" },
          { key: "mod+shift+o", command: added.command, when: "!terminalFocus" },
          added,
        ]),
      );
    }).pipe(Effect.provide(layerKeybindings())),
  );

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
          { key: "mod+r", command: "script.run-tests.run", note: "mine" },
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
        { key: "mod+r", command: "script.run-tests.run", note: "mine" },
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

      // Reads like the valid rule once its unusable `when` is left out, but is a separate entry.
      const badWhen = { key: "mod+shift+r", command: "script.run-tests.run", when: 5 };
      yield* fs.writeFileString(
        keybindingsConfigPath,
        JSON.stringify([
          futureCommand,
          badShortcut,
          badWhen,
          { ...futureCommand, when: false },
          { key: "mod+shift+r", command: "script.run-tests.run" },
        ]),
      );
      yield* keybindings.removeKeybindingRule({
        key: "mod+shift+r",
        command: "script.run-tests.run",
      });
      assert.deepEqual(yield* persisted, [
        futureCommand,
        badShortcut,
        badWhen,
        { ...futureCommand, when: false },
      ]);

      const withoutFuture = yield* keybindings.removeKeybindingRule(futureCommand);
      assert.deepEqual(
        withoutFuture.issues.map(
          (issue) => issue.kind === "keybindings.invalid-entry" && issue.invalidField,
        ),
        ["key", "when", "when"],
      );
      assert.deepEqual(yield* persisted, [badShortcut, badWhen, { ...futureCommand, when: false }]);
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
