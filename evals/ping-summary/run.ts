import * as NodeUtil from "node:util";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { CodexSettings } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as ServerConfig from "../../apps/server/src/config.ts";
import { makeCodexTextGeneration } from "../../apps/server/src/textGeneration/CodexTextGeneration.ts";
import { cases } from "./cases.ts";
import { gradeSummary } from "./grade.ts";

const { values } = NodeUtil.parseArgs({
  options: {
    out: { type: "string" },
    model: { type: "string" },
    baseline: { type: "string" },
    case: { type: "string" },
    samples: { type: "string", default: "3" },
  },
});
const { out, model } = values;
const samples = Number(values.samples);
const fixtures = cases.filter((fixture) => !values.case || fixture.id === values.case);
if (!out || !model || !fixtures.length || !Number.isSafeInteger(samples) || samples < 1)
  throw new Error(
    "Use --out <directory> --model <Codex model> [--case <id>] [--samples <count>] [--baseline <results.json>].",
  );
const Row = Schema.Struct({
  id: Schema.String,
  sample: Schema.Number,
  points: Schema.Array(
    Schema.Struct({ text: Schema.String, messages: Schema.Array(Schema.Number) }),
  ),
  problems: Schema.Array(Schema.String),
});
const Rows = Schema.fromJsonString(Schema.Array(Row));
const decodeRows = Schema.decodeEffect(Rows);
const encodeRows = Schema.encodeEffect(Rows);
const decodeSettings = Schema.decodeEffect(CodexSettings);

await Effect.runPromise(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ping-summary-eval-" });
    const service = yield* makeCodexTextGeneration(yield* decodeSettings({}));
    const baseline = values.baseline
      ? yield* fs.readFileString(values.baseline).pipe(Effect.flatMap(decodeRows))
      : [];
    const rows: Array<typeof Row.Type> = [];
    for (const fixture of fixtures)
      for (let sample = 1; sample <= samples; sample++) {
        const generated = yield* service
          .generatePingSummary({
            cwd,
            reader: fixture.reader,
            conversation: "general",
            isThread: fixture.isThread,
            messages: fixture.messages.map(([from, text], index) => ({
              from,
              text,
              createdAt: 1_798_000_000 + index * 60,
            })),
            modelSelection: { instanceId: ProviderInstanceId.make("codex"), model },
          })
          .pipe(Effect.result);
        const points = Result.isSuccess(generated) ? generated.success.points : [];
        const problems = Result.isSuccess(generated)
          ? gradeSummary(fixture, generated.success)
          : [generated.failure.message];
        rows.push({ id: fixture.id, sample, points, problems });
        yield* Effect.log(`${fixture.id} #${sample}: ${problems.join("; ") || "passed"}`);
      }
    const passedOf = (all: ReadonlyArray<typeof Row.Type>, id: string) => {
      const own = all.filter((row) => row.id === id);
      return `${own.filter(({ problems }) => problems.length === 0).length}/${own.length}`;
    };
    for (const { id } of fixtures)
      yield* Effect.log(
        `${id}: ${passedOf(rows, id)}${values.baseline ? ` (baseline ${passedOf(baseline, id)})` : ""}`,
      );
    yield* fs.makeDirectory(out, { recursive: true });
    yield* fs.writeFileString(path.join(out, "results.json"), yield* encodeRows(rows));
  }).pipe(
    Effect.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-ping-summary-eval-state-" }).pipe(
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
    Effect.scoped,
  ),
);
