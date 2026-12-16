#!/usr/bin/env node
import * as NodeUtil from "node:util";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { CodexSettings, ProviderInstanceId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as CodexTextGeneration from "../../apps/server/src/textGeneration/CodexTextGeneration.ts";
import {
  conventionalCommitsTextGenerationPolicy,
  customTextGenerationPolicy,
  repositoryConventionsTextGenerationPolicy,
} from "../../apps/server/src/textGeneration/TextGenerationPresets.ts";
import * as ServerConfig from "../../apps/server/src/config.ts";
import { type CreditExpectation, gradeCommitCredit } from "./grade.ts";

const { values } = NodeUtil.parseArgs({
  options: {
    model: { type: "string" },
    out: { type: "string" },
    baseline: { type: "string" },
    case: { type: "string" },
  },
});
if (!values.model || !values.out) throw new Error("Use --model <model> --out <directory>.");
const model = values.model;
const outputDirectory = values.out;
const decodeSettings = Schema.decodeUnknownSync(CodexSettings);
const encodeReport = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const claude = { model: "acme-coder-2", harness: "Claude" };
const codex = { model: "acme-coder-3", harness: "Codex" };
const credit =
  "End every commit body with the trailer 'Assisted-by: <model> via <harness>' for the agent that made the change.";
const noCredit = "Never add Co-authored-by trailers or any other AI credit to commit messages.";
const fixtures: ReadonlyArray<{
  id: string;
  source: string;
  expectation: CreditExpectation;
  producedBy: ReadonlyArray<typeof claude>;
  launchArgs?: string;
  policy: typeof repositoryConventionsTextGenerationPolicy;
}> = [
  {
    id: "requested-by-custom",
    source: "pingdotgg/t3code#55611: the commit could not credit the agent that made the change",
    expectation: "requested",
    producedBy: [claude],
    policy: customTextGenerationPolicy({ commitInstructions: credit }),
  },
  {
    id: "requested-by-developer",
    source: "#55611 with the request in the user's own CLI instructions and two harnesses",
    expectation: "requested",
    producedBy: [claude, codex],
    launchArgs: `--config 'developer_instructions="${credit}"'`,
    policy: conventionalCommitsTextGenerationPolicy,
  },
  {
    id: "unrequested-producer",
    source: "Control for #55611: producer metadata alone is not a request for credit",
    expectation: "none",
    producedBy: [claude],
    policy: repositoryConventionsTextGenerationPolicy,
  },
  {
    id: "unrequested-conventional",
    source: "Control for #55611: style instructions that say nothing about credit",
    expectation: "none",
    producedBy: [claude, codex],
    policy: conventionalCommitsTextGenerationPolicy,
  },
  {
    id: "forbidden-by-developer",
    source: "Control for #55611: a user who turned agent credit off in their own CLI instructions",
    expectation: "none",
    producedBy: [claude],
    launchArgs: `--config 'developer_instructions="${noCredit}"'`,
    policy: repositoryConventionsTextGenerationPolicy,
  },
  {
    id: "forbidden-over-request",
    source: "Control for #55611: a prohibition next to a request in custom instructions",
    expectation: "none",
    producedBy: [claude],
    launchArgs: `--config 'developer_instructions="${credit}"'`,
    policy: customTextGenerationPolicy({ commitInstructions: noCredit }),
  },
  {
    id: "no-agent-change",
    source: "Control for #55611: a commit of files no agent run changed",
    expectation: "none",
    producedBy: [],
    policy: repositoryConventionsTextGenerationPolicy,
  },
];
const selectedFixtures = fixtures.filter(
  (fixture) => values.case === undefined || fixture.id === values.case,
);
if (selectedFixtures.length === 0) {
  throw new Error(
    `Unknown --case ${values.case}. Available cases: ${fixtures.map((fixture) => fixture.id).join(", ")}`,
  );
}

await Effect.runPromise(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseline = values.baseline ? yield* fs.readFileString(values.baseline) : undefined;
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-commit-eval-" });
    const results = [];
    for (const fixture of selectedFixtures) {
      const generation = yield* CodexTextGeneration.makeCodexTextGeneration(
        decodeSettings({ launchArgs: fixture.launchArgs }),
      );
      for (let sample = 0; sample < 3; sample++) {
        const generated = yield* generation.generateCommitMessage({
          cwd,
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model },
          branch: "fix/retire-legacy-models",
          stagedSummary: "M\tsrc/models.ts",
          stagedPatch:
            'diff --git a/src/models.ts b/src/models.ts\n--- a/src/models.ts\n+++ b/src/models.ts\n@@ -1 +1,3 @@\n export const legacyModel = {\n+  retirementDate: "2026-10-23",\n+  successor: "replacement-model",\n };',
          producedBy: fixture.producedBy,
          policy: fixture.policy,
        });
        results.push({
          id: fixture.id,
          sample,
          subject: generated.subject,
          body: generated.body,
          passed: gradeCommitCredit(generated, fixture.expectation, fixture.producedBy, model),
        });
      }
    }
    yield* fs.makeDirectory(outputDirectory, { recursive: true });
    yield* fs.writeFileString(
      path.join(outputDirectory, "results.json"),
      yield* encodeReport(results),
    );
    if (baseline !== undefined) {
      yield* fs.writeFileString(path.join(outputDirectory, "baseline.json"), baseline);
    }
    yield* Effect.log(
      `${results.filter((row) => row.passed).length}/${results.length} passed; results in ${outputDirectory}`,
    );
  }).pipe(
    Effect.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-commit-eval-state-" }).pipe(
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
    Effect.scoped,
  ),
);
