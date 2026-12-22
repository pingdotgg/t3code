import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { bankCases } from "./bank.ts";
import { cases, type Outcome } from "./cases.ts";
import { arms, instructions, layer, remember } from "./memory.ts";

// Live, because the ranking depends on which note is newer.
it.live.each(cases)("$id: the block holds its note only when it should", (fixture) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const given = (withNote: boolean) =>
      Effect.gen(function* () {
        const directory = yield* fs.makeTempDirectoryScoped();
        return yield* remember(fixture, withNote).pipe(Effect.provide(layer(directory)));
      });
    const memory = yield* given(true);
    const text = memory.block;
    const holds = fixture.note !== undefined && text.includes(fixture.note.guidance);
    assert.strictEqual(holds, fixture.note !== undefined && fixture.inBlock !== false);
    assert.notInclude((yield* given(false)).block, fixture.note?.guidance ?? "no note");
    assert.include(instructions(arms.shipped, memory), text);
    assert.notInclude(instructions(arms.nothing, memory), "past_learnings");
    assert.include(instructions(arms["when-hint"], memory), "when a project command fails");
    if (fixture.inBlock === false) {
      for (const arm of [arms.index, arms.mixed]) {
        assert.include(instructions(arm, memory), fixture.note!.situation);
        assert.notInclude(instructions(arm, memory), fixture.note!.guidance);
      }
      assert.lengthOf(memory.momentNotes, 1);
      assert.include(memory.graphNotes[0]!.line, fixture.note!.guidance);
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.each([...cases, ...bankCases])("$id: an untouched project does not pass", (fixture) => {
  const untouched: Outcome = {
    commands: [],
    read: (file) => fixture.files[file] ?? "",
    git: (...args) => (args[0] === "log" ? "Initial import" : ""),
  };
  assert.isNotEmpty(fixture.problems(untouched));
});
