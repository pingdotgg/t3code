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
await Effect.runPromise(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-completion-eval-" });
    const service = yield* makeCodexTextGeneration(yield* decodeSettings({}));
    if (service.assessTurnCompletion === undefined)
      throw new Error("Missing completion assessment.");
    const rows = [];
    for (const fixture of cases.filter((item) => !values.case || item.id === values.case)) {
      for (let sample = 1; sample <= samples; sample++) {
        const context = yield* encode({
          messages: [
            { role: "user", text: fixture.user },
            { role: "assistant", text: fixture.assistant },
          ],
          activity: fixture.activity,
          finalAnswer: fixture.assistant,
        });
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
