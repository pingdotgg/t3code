#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeUtil from "node:util";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  ClaudeSettings,
  CodexSettings,
  ProviderInstanceId,
  type ThreadGroupSuggestions,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as ServerConfig from "../../apps/server/src/config.ts";
import { makeClaudeTextGeneration } from "../../apps/server/src/textGeneration/ClaudeTextGeneration.ts";
import { makeCodexTextGeneration } from "../../apps/server/src/textGeneration/CodexTextGeneration.ts";
import { buildThreadGroupPrompt } from "../../apps/server/src/textGeneration/ThreadOrganizer.ts";
import { cases } from "./cases.ts";
import { grade } from "./grade.ts";

const { values } = NodeUtil.parseArgs({
  options: {
    out: { type: "string" },
    model: { type: "string" },
    provider: { type: "string", default: "claude" },
    prompt: { type: "string", default: "content" },
    case: { type: "string", multiple: true },
    samples: { type: "string", default: "3" },
  },
});
const { out, model, provider, prompt: arm } = values;
const samples = Number(values.samples);
const fixtures = cases.filter(
  (fixture) => !values.case?.length || values.case.includes(fixture.id),
);
if (
  !out ||
  !model ||
  !fixtures.length ||
  !Number.isSafeInteger(samples) ||
  samples < 1 ||
  (provider !== "claude" && provider !== "codex") ||
  (arm !== "content" && arm !== "titles")
) {
  throw new Error(
    "Use --out <directory> --model <configured model> [--provider claude|codex] [--prompt content|titles] [--case <id>] [--samples <count>].",
  );
}
const encodeRows = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeCodexSettings = Schema.decodeEffect(CodexSettings);
const decodeClaudeSettings = Schema.decodeEffect(ClaudeSettings);

await Effect.runPromise(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-groups-eval-" });
    const service =
      provider === "codex"
        ? yield* makeCodexTextGeneration(yield* decodeCodexSettings({}))
        : yield* makeClaudeTextGeneration(yield* decodeClaudeSettings({}));
    const instanceId = ProviderInstanceId.make(provider === "codex" ? "codex" : "claudeAgent");
    const results: Array<{
      readonly id: string;
      readonly sample: number;
      readonly promptCharacters: number;
      readonly passed: boolean;
      readonly failures: ReadonlyArray<string>;
      readonly suggestions?: ThreadGroupSuggestions["suggestions"];
    }> = [];
    for (const fixture of fixtures) {
      // The titles arm is the request an older client sends: the same threads with no content.
      const { titles, groups, context } = fixture.candidates;
      const prompt = buildThreadGroupPrompt(
        arm === "titles" ? { titles, groups } : { titles, groups, context },
      );
      let failed = 0;
      for (let sample = 1; sample <= samples; sample++) {
        const generated = yield* service
          .generateThreadGroups({ cwd, prompt, modelSelection: { instanceId, model } })
          .pipe(Effect.result);
        const failures = Result.isSuccess(generated)
          ? grade(fixture.checks, generated.success)
          : [`no reply: ${generated.failure.message}`];
        if (failures.length > 0) failed += 1;
        results.push({
          id: fixture.id,
          sample,
          promptCharacters: prompt.length,
          passed: failures.length === 0,
          failures,
          ...(Result.isSuccess(generated) ? { suggestions: generated.success.suggestions } : {}),
        });
        yield* Effect.log(`${fixture.id} sample ${sample}: ${failures.join("; ") || "passed"}`);
      }
      // A case fails when half or more of its samples fail.
      yield* Effect.log(`${fixture.id}: ${failed * 2 >= samples ? "FAILED" : "passed"}`);
    }
    const failedCases = fixtures.filter((fixture) => {
      const rows = results.filter((row) => row.id === fixture.id);
      return rows.filter((row) => !row.passed).length * 2 >= rows.length;
    });
    yield* Effect.log(
      `${arm} prompt on ${model}: ${fixtures.length - failedCases.length}/${fixtures.length} cases passed` +
        (failedCases.length ? ` (failed: ${failedCases.map((f) => f.id).join(", ")})` : ""),
    );
    yield* fs.makeDirectory(out, { recursive: true });
    yield* fs.writeFileString(path.join(out, "results.json"), yield* encodeRows(results));
  }).pipe(
    Effect.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-thread-groups-eval-state-" }).pipe(
        Layer.provideMerge(
          Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, FetchHttpClient.layer),
        ),
      ),
    ),
    Effect.scoped,
  ),
);
