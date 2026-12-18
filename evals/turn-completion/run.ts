import * as NodeUtil from "node:util";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { CodexSettings, ProviderInstanceId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as ServerConfig from "../../apps/server/src/config.ts";
import { makeCodexTextGeneration } from "../../apps/server/src/textGeneration/CodexTextGeneration.ts";
import { cases } from "./cases.ts";

const { values } = NodeUtil.parseArgs({
  options: {
    out: { type: "string" },
    model: { type: "string" },
    case: { type: "string" },
    samples: { type: "string", default: "3" },
    baseline: { type: "string" },
    "context-file": { type: "string" },
    "cases-file": { type: "string" },
  },
});
const { out, model } = values;
const samples = Number(values.samples);
if (!out || !model || !Number.isSafeInteger(samples) || samples < 1)
  throw new Error(
    "Use --out <directory> --model <model> [--case <id>] [--samples <count>] [--baseline <results.json>].",
  );
const encode = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeSettings = Schema.decodeEffect(CodexSettings);
const decodeHistoryCases = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({
        id: Schema.String,
        expected: Schema.Boolean,
        contextFile: Schema.String,
      }),
    ),
  ),
);
await Effect.runPromise(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-completion-eval-" });
    const service = yield* makeCodexTextGeneration(yield* decodeSettings({}));
    if (service.assessTurnCompletion === undefined)
      throw new Error("Missing completion assessment.");
    const historyCases = values["cases-file"]
      ? yield* fs.readFileString(values["cases-file"]).pipe(Effect.flatMap(decodeHistoryCases))
      : undefined;
    const fixtures =
      historyCases !== undefined
        ? yield* Effect.forEach(historyCases, (fixture) =>
            fs
              .readFileString(fixture.contextFile)
              .pipe(
                Effect.map((context) => ({ id: fixture.id, expected: fixture.expected, context })),
              ),
          )
        : values["context-file"]
          ? [
              {
                id: "thread-replay",
                expected: true,
                context: yield* fs.readFileString(values["context-file"]),
              },
            ]
          : yield* Effect.forEach(
              cases.filter((item) => !values.case || item.id === values.case),
              (fixture) =>
                encode({
                  messages:
                    "turns" in fixture
                      ? fixture.turns
                      : [
                          { role: "user", text: fixture.user },
                          { role: "assistant", text: fixture.assistant },
                        ],
                  finalAnswer: fixture.assistant,
                }).pipe(
                  Effect.map((context) => ({
                    id: fixture.id,
                    expected: fixture.expected,
                    context,
                  })),
                ),
            );
    const rows = [];
    for (const fixture of fixtures) {
      for (let sample = 1; sample <= samples; sample++) {
        const context = fixture.context;
        const result = yield* service
          .assessTurnCompletion({
            cwd,
            context,
            modelSelection: { instanceId: ProviderInstanceId.make("codex"), model },
          })
          .pipe(Effect.timeoutOption("60 seconds"));
        const verdict = Option.getOrUndefined(result);
        rows.push({
          id: fixture.id,
          sample,
          expected: fixture.expected,
          verdict,
          passed: verdict?.continue === fixture.expected,
        });
        yield* Effect.log(
          `${fixture.id} ${sample}: ${verdict?.continue === fixture.expected ? "pass" : "FAIL"}`,
        );
      }
    }
    yield* fs.makeDirectory(out, { recursive: true });
    yield* fs.writeFileString(`${out}/results.json`, yield* encode(rows));
    if (values.baseline) yield* fs.copyFile(values.baseline, `${out}/baseline.json`);
    yield* Effect.log(
      `${rows.filter((row) => row.passed).length}/${rows.length} passed; model ${model}. Uses the configured Codex subscription; CLI does not report a dollar cost.`,
    );
  }).pipe(
    Effect.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-completion-eval-state-" }).pipe(
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
    Effect.scoped,
  ),
);
