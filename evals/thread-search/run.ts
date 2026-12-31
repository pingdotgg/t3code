#!/usr/bin/env node
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";

import { cases } from "./cases.ts";
import { grade, searchRows } from "./search.ts";

const Results = Schema.fromJsonString(
  Schema.Array(
    Schema.Struct({
      id: Schema.String,
      kind: Schema.String,
      query: Schema.String,
      surface: Schema.String,
      row: Schema.NullOr(Schema.Number),
      passed: Schema.Boolean,
      rows: Schema.Array(Schema.String),
    }),
  ),
);
const decodeResults = Schema.decodeEffect(Results);
const encodeResults = Schema.encodeEffect(Results);

class CasesFailed extends Schema.TaggedError<CasesFailed>()("CasesFailed", {
  ids: Schema.Array(Schema.String),
}) {
  override get message(): string {
    return `Failed: ${this.ids.join(", ")}`;
  }
}

const command = Command.make(
  "thread-search",
  {
    out: Flag.String("out"),
    baseline: Flag.String("baseline").pipe(Flag.withDefault("")),
    fixture: Flag.Literals("case", [...cases.map(({ id }) => id), "all"]).pipe(
      Flag.withDefault("all"),
    ),
  },
  Effect.fn("threadSearch.run")(function* ({ out, baseline, fixture }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const before = baseline
      ? yield* fs.readFileString(baseline).pipe(Effect.flatMap(decodeResults))
      : [];
    const results: Array<(typeof Results.Type)[number]> = [];
    for (const entry of cases) {
      if (fixture !== "all" && fixture !== entry.id) continue;
      const rows = yield* searchRows(entry);
      for (const result of grade(entry.expect, rows)) {
        results.push({
          id: entry.id,
          kind: entry.kind,
          query: entry.query,
          ...result,
          rows: rows[result.surface],
        });
      }
    }
    const place = (row: number | null | undefined) => (row == null ? "not listed" : `row ${row}`);
    const summary = [
      `| Case | Kind | Surface | ${baseline ? "Baseline | " : ""}Expected thread | Result |`,
      `| --- | --- | --- | ${baseline ? "--- | " : ""}--- | --- |`,
      ...results.map((result) => {
        const prior = before.find(
          (entry) => entry.id === result.id && entry.surface === result.surface,
        );
        const cells = [result.id, result.kind, result.surface];
        if (baseline) cells.push(prior ? place(prior.row) : "not run");
        cells.push(place(result.row), result.passed ? "pass" : "FAIL");
        return `| ${cells.join(" | ")} |`;
      }),
    ].join("\n");
    yield* fs.makeDirectory(out, { recursive: true });
    yield* fs.writeFileString(path.join(out, "results.json"), yield* encodeResults(results));
    yield* fs.writeFileString(path.join(out, "summary.md"), `${summary}\n`);
    yield* Console.log(summary);
    const failed = results.filter((result) => !result.passed).map(({ id }) => id);
    if (failed.length > 0) return yield* new CasesFailed({ ids: [...new Set(failed)] });
  }),
);

Command.run(command, { version: "1" }).pipe(
  Effect.provide(NodeServices.layer),
  NodeRuntime.runMain,
);
