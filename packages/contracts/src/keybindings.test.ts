import { assert, it } from "@effect/vitest";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";

import { KeybindingRule, ResolvedKeybindingsConfig } from "./keybindings.ts";

const decode = <S extends Schema.Top>(
  schema: S,
  input: unknown,
): Effect.Effect<Schema.Schema.Type<S>, Schema.SchemaError, never> =>
  Schema.decodeUnknownEffect(schema as never)(input) as Effect.Effect<
    Schema.Schema.Type<S>,
    Schema.SchemaError,
    never
  >;

const shortcut = {
  key: "p",
  metaKey: false,
  ctrlKey: false,
  shiftKey: false,
  altKey: false,
  modKey: true,
};

it.effect("drops resolved rules with commands this build does not know", () =>
  Effect.gen(function* () {
    const parsed = yield* decode(ResolvedKeybindingsConfig, [
      { command: "terminal.toggle", shortcut },
      { command: "someFuture.toggle", shortcut },
      { command: "filePicker.toggle", shortcut },
      { command: "prefix.start", shortcut },
      { command: "thread.nextWaiting", shortcut },
      { command: "slack.open", shortcut },
      { command: "notes.capture", shortcut },
      { command: "composer.attachNote", shortcut },
      { command: "board.open", shortcut },
    ]);
    assert.deepEqual(
      parsed.map((rule) => rule.command),
      [
        "terminal.toggle",
        "filePicker.toggle",
        "prefix.start",
        "thread.nextWaiting",
        "slack.open",
        "notes.capture",
        "composer.attachNote",
        "board.open",
      ],
    );
  }),
);
<<<<<<< HEAD

it.effect.each([
  { key: "ctrl+space", command: "prefix.start" },
  { key: "a", command: "thread.nextWaiting", when: "prefixActive" },
] as const)("accepts the configurable prefix rule $command", (rule) =>
  Effect.gen(function* () {
    assert.deepStrictEqual(yield* decode(KeybindingRule, rule), rule);
  }),
);

it.effect("accepts a customized attach-note rule from disk", () =>
  Effect.gen(function* () {
    const rule = {
      key: "alt+shift+j",
      command: "composer.attachNote" as const,
      when: "!terminalFocus",
    };
    assert.deepStrictEqual(yield* decode(KeybindingRule, rule), rule);
  }),
);

it.effect("round-trips resolved Space shortcuts", () =>
  Effect.gen(function* () {
    const codec = Schema.fromJsonString(ResolvedKeybindingsConfig);
    const rules = [
      {
        command: "composer.dictation" as const,
        shortcut: { ...shortcut, key: " ", metaKey: true, modKey: false },
      },
    ];
    const encoded = yield* Schema.encodeEffect(codec)(rules);
    const parsed = yield* decode(codec, encoded);
    assert.deepEqual(parsed, rules);
  }),
);

it.effect("drops malformed resolved rule entries", () =>
  Effect.gen(function* () {
    const parsed = yield* decode(ResolvedKeybindingsConfig, [
      "garbage",
      { command: "terminal.toggle", shortcut },
      null,
    ]);
    assert.deepEqual(
      parsed.map((rule) => rule.command),
      ["terminal.toggle"],
    );
  }),
);

it.effect("keeps the pair seat commands in resolved rules", () =>
  Effect.gen(function* () {
    const parsed = yield* decode(ResolvedKeybindingsConfig, [
      { command: "seat.previous", shortcut: { ...shortcut, key: "[", altKey: true } },
      { command: "seat.next", shortcut: { ...shortcut, key: "]", altKey: true } },
    ]);
    assert.deepEqual(
      parsed.map((rule) => rule.command),
      ["seat.previous", "seat.next"],
    );
  }),
);

it.effect.each([
  { key: "mod+alt+[", command: "seat.previous", when: "!terminalFocus" },
  { key: "mod+alt+]", command: "seat.next", when: "!terminalFocus" },
] as const)("accepts the pair seat rule $command", (rule) =>
  Effect.gen(function* () {
    assert.deepStrictEqual(yield* decode(KeybindingRule, rule), rule);
  }),
);
||||||| 163c174803

it.effect("round-trips resolved Space shortcuts", () =>
  Effect.gen(function* () {
    const codec = Schema.fromJsonString(ResolvedKeybindingsConfig);
    const rules = [
      {
        command: "composer.dictation" as const,
        shortcut: { ...shortcut, key: " ", metaKey: true, modKey: false },
      },
    ];
    const encoded = yield* Schema.encodeEffect(codec)(rules);
    const parsed = yield* decode(codec, encoded);
    assert.deepEqual(parsed, rules);
  }),
);

it.effect("drops malformed resolved rule entries", () =>
  Effect.gen(function* () {
    const parsed = yield* decode(ResolvedKeybindingsConfig, [
      "garbage",
      { command: "terminal.toggle", shortcut },
      null,
    ]);
    assert.deepEqual(
      parsed.map((rule) => rule.command),
      ["terminal.toggle"],
    );
  }),
);
=======
>>>>>>> 48308f146c
