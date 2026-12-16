import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeOS from "node:os";
import * as NodeUtil from "node:util";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Settings from "../../apps/server/src/serverSettings.ts";
import * as Generators from "../../apps/server/src/textGeneration/TextGenerators.ts";
import { cases } from "./cases.ts";
import { passes } from "./grade.ts";

const { values } = NodeUtil.parseArgs({
  options: {
    model: { type: "string", default: "jev-1.13.0" },
    out: { type: "string" },
    baseline: { type: "string" },
    case: { type: "string", multiple: true },
  },
});
const out = values.out;
if (!out || values.model !== "jev-1.13.0")
  throw new Error("Use --out <directory> and the deployed Jev model.");
const selected = cases.filter((c) => !values.case || values.case.includes(c.id));
if (!selected.length || values.case?.some((id) => !cases.some((c) => c.id === id)))
  throw new Error("Unknown case.");
const encode = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decode = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({
        id: Schema.String,
        model: Schema.Literal("jev-1.13.0"),
        pass: Schema.Boolean,
      }),
    ),
  ),
);
const layer = Generators.layer.pipe(
  Layer.provide(Settings.layerTest({})),
  Layer.provide(FetchHttpClient.layer),
  Layer.provide(NodeCrypto.layer),
  Layer.provideMerge(NodeServices.layer),
);
await Effect.runPromise(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const generators = yield* Generators.TextGenerators;
    const socketPath = path.join(NodeOS.homedir(), ".t3", "purpose-jev.sock");
    const baseline = values.baseline
      ? yield* fs.readFileString(values.baseline).pipe(Effect.flatMap(decode))
      : [];
    const rows = yield* Effect.forEach(
      selected,
      Effect.fn(function* (fixture) {
        const samples = yield* Effect.forEach([1, 2, 3], () =>
          generators.classifyPurpose({ socketPath }, fixture.state),
        );
        const pass = passes(
          samples.map((s) => s.choice === fixture.expected && s.confidence >= 0.55),
        );
        return { id: fixture.id, model: values.model, expected: fixture.expected, samples, pass };
      }),
    );
    yield* fs.makeDirectory(out, { recursive: true });
    yield* fs.writeFileString(path.join(out, "results.json"), yield* encode(rows));
    const report = rows.map((row) =>
      [row.id, baseline.find((b) => b.id === row.id)?.pass ?? "-", row.pass].join("\t"),
    );
    yield* fs.writeFileString(
      path.join(out, "summary.txt"),
      ["Case  Previous  Current", ...report, rows.length * 3 + " Jev requests"].join("\n"),
    );
    if (rows.some((row) => !row.pass)) return yield* Effect.fail("Thread purpose regression");
  }).pipe(Effect.provide(layer)),
);
