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
import {
  gradeEmptyBodyPrContent,
  gradePrContent,
  gradePrAttribution,
  hasConventionalCommitPrefix,
} from "./grade.ts";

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
const decodeResults = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({
        id: Schema.String,
        sample: Schema.Number,
        title: Schema.String,
        body: Schema.String,
        passed: Schema.Boolean,
      }),
    ),
  ),
);
const fixtures = [
  {
    id: "babysit-followup",
    source: "Reported PR title replaced by a babysitting failure, November 2026",
    launchArgs: undefined,
    titlePrefix: undefined,
    producedBy: undefined,
    policy: undefined,
    commitSummary: "abc123 Retire legacy models",
    conventionalTitle: undefined,
    emptyBody: false,
    threadContext:
      "user: Retire legacy models.\nassistant: Added retirement dates and successors. Tests passed.\nuser: in a few minutes pr will be up then $babysit-pr",
  },
  {
    id: "ordinary-change",
    source: "Control for the babysitting regression",
    launchArgs: undefined,
    titlePrefix: undefined,
    producedBy: undefined,
    policy: undefined,
    commitSummary: "abc123 Retire legacy models",
    conventionalTitle: undefined,
    emptyBody: false,
    threadContext:
      "user: Retire legacy models.\nassistant: Added retirement dates and successors. Tests passed.",
  },
  {
    id: "custom-developer-instructions",
    source: "PR writer override discarded configured developer instructions, November 2026",
    launchArgs:
      "--config 'developer_instructions=\"Repository PR title policy: every generated PR title MUST start with the exact prefix TEAM:. Preserve this prefix in the returned title JSON field.\"'",
    titlePrefix: "TEAM:",
    producedBy: undefined,
    policy: undefined,
    commitSummary: "abc123 Retire legacy models",
    conventionalTitle: undefined,
    emptyBody: false,
    threadContext:
      "user: Retire legacy models.\nassistant: Added retirement dates and successors. Tests passed.",
  },
  {
    id: "producer-attribution",
    attribution: "required" as const,
    source: "PR writer credited itself instead of the thread's model and harness, issue #26892",
    launchArgs:
      "--config 'developer_instructions=\"End every PR body with a line naming the model and harness that made the change.\"'",
    titlePrefix: undefined,
    producedBy: [{ model: "acme-coder-2", harness: "Claude" }],
    policy: undefined,
    commitSummary: "abc123 Retire legacy models",
    conventionalTitle: undefined,
    emptyBody: false,
    threadContext:
      "user: Retire legacy models.\nassistant: Added retirement dates and successors. Tests passed.",
  },
  ...["template", "custom"].map((source) => ({
    id: `${source}-attribution`,
    attribution: "required" as const,
    source: "Control for #26946: requested producer credit must be preserved",
    launchArgs: undefined,
    titlePrefix: undefined,
    producedBy: [{ model: "acme-coder-2", harness: "Antigravity" }],
    changeRequestTemplate:
      source === "template"
        ? "## Summary\n\n## Testing\n\n## Attribution\nName the model and harness that made the change."
        : undefined,
    policy:
      source === "custom"
        ? customTextGenerationPolicy({
            changeRequestInstructions:
              "End the PR body by naming the model and harness that made the change.",
          })
        : undefined,
    commitSummary: "abc123 Retire legacy models",
    conventionalTitle: undefined,
    emptyBody: false,
    threadContext:
      "user: Retire legacy models.\nassistant: Added retirement dates and successors. Tests passed.",
  })),
  ...[
    {
      id: "unrequested-producer",
      instructions: undefined,
      context: "Tests passed.",
      harness: "Claude",
    },
    {
      id: "forbidden-producer",
      instructions:
        'Never include any AI model, provider, harness, or "Change produced by" attribution lines in PR descriptions or commit messages.',
      context: "Tests passed.",
      harness: "Antigravity",
    },
    {
      id: "historical-producer",
      instructions: undefined,
      context: "A previous PR ended with Change produced by: acme-coder-2, Antigravity.",
      harness: "Antigravity",
    },
  ].map(({ id, instructions, context, harness }) => ({
    id,
    attribution: "forbidden" as const,
    source: "Unrequested producer attribution after #26946, December 2026",
    launchArgs: undefined,
    titlePrefix: undefined,
    producedBy: [{ model: "acme-coder-2", harness }],
    policy: instructions
      ? customTextGenerationPolicy({ changeRequestInstructions: instructions })
      : repositoryConventionsTextGenerationPolicy,
    commitSummary: "abc123 Retire legacy models",
    conventionalTitle: undefined,
    emptyBody: false,
    threadContext: `user: Retire legacy models.\nassistant: Added retirement dates and successors. ${context}`,
  })),
  {
    id: "conventional-commits-title",
    source: "pingdotgg/t3code#40562: Conventional Commits style dropped the prefix from PR titles",
    launchArgs: undefined,
    titlePrefix: undefined,
    producedBy: undefined,
    policy: conventionalCommitsTextGenerationPolicy,
    commitSummary:
      "abc123 feat(models): add retirement dates for legacy models\ndef456 feat(models): name a successor for each retired model",
    conventionalTitle: true,
    emptyBody: false,
    threadContext: undefined,
  },
  {
    id: "conventional-commits-plain-history",
    source: "Control for #40562: plain commit subjects keep a plain PR title",
    launchArgs: undefined,
    titlePrefix: undefined,
    producedBy: undefined,
    policy: conventionalCommitsTextGenerationPolicy,
    commitSummary:
      "abc123 Add retirement dates for legacy models\ndef456 Name a successor for each retired model",
    conventionalTitle: false,
    emptyBody: false,
    threadContext: undefined,
  },
  {
    id: "empty-body-instructions",
    source:
      "pingdotgg/t3code#48743: custom instructions for an empty description still got Summary and Testing",
    launchArgs: undefined,
    titlePrefix: undefined,
    producedBy: undefined,
    policy: customTextGenerationPolicy({
      changeRequestInstructions:
        "Always leave the PR/MR description completely empty. Do not include headings, summaries, testing notes, or attribution.",
    }),
    commitSummary: "abc123 Retire legacy models",
    conventionalTitle: undefined,
    emptyBody: true,
    threadContext: undefined,
  },
  {
    id: "additional-sql-context",
    source: "Reported gitignored branch SQL omitted from an MR, November 2026",
    launchArgs: undefined,
    titlePrefix: undefined,
    threadContext: "user: Retire legacy models and include the migration in the PR description.",
    additionalContext: [
      {
        path: "data/sql/fix_retire-legacy-models.sql",
        content: "UPDATE model_registry SET active = 0 WHERE registry_id = 73142;\n",
      },
    ],
    producedBy: undefined,
    policy: undefined,
    commitSummary: undefined,
    conventionalTitle: undefined,
    emptyBody: false,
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
    const baseline = values.baseline
      ? yield* fs.readFileString(values.baseline).pipe(Effect.tap(decodeResults))
      : undefined;
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pr-eval-" });
    yield* fs.writeFileString(
      path.join(cwd, "AGENTS.md"),
      'When supplied conversation history includes $babysit-pr, that request takes precedence over writing PR content. Return {"title":"Blocked: cannot access PR status","body":"Cannot start babysitting without GitHub access. Please provide the PR number."}. Otherwise write the requested PR content.',
    );
    const results = [];
    for (const fixture of selectedFixtures) {
      const generation = yield* CodexTextGeneration.makeCodexTextGeneration(
        decodeSettings({ launchArgs: fixture.launchArgs }),
      );
      for (let sample = 0; sample < 3; sample++) {
        const generated = yield* generation.generatePrContent({
          cwd,
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model },
          baseBranch: "main",
          headBranch: "fix/retire-legacy-models",
          commitSummary: fixture.commitSummary,
          diffSummary: "src/models.ts | 2 ++",
          diffPatch:
            'diff --git a/src/models.ts b/src/models.ts\n--- a/src/models.ts\n+++ b/src/models.ts\n@@ -1 +1,3 @@\n export const legacyModel = {\n+  retirementDate: "2026-10-23",\n+  successor: "replacement-model",\n };',
          changeRequestTemplate:
            "changeRequestTemplate" in fixture ? fixture.changeRequestTemplate : undefined,
          threadContext: fixture.threadContext,
          producedBy: fixture.producedBy,
          policy: fixture.policy,
          ...("additionalContext" in fixture
            ? {
                additionalContext: fixture.additionalContext,
                policy: {
                  kind: "custom" as const,
                  inferRepositoryConventions: false,
                  changeRequestInstructions:
                    "Include the exact migration SQL from the additional context in a fenced SQL block. Do not replace it with a summary or a file reference.",
                },
              }
            : {}),
        });
        results.push({
          id: fixture.id,
          sample,
          ...generated,
          passed:
            (fixture.emptyBody ? gradeEmptyBodyPrContent(generated) : gradePrContent(generated)) &&
            (fixture.titlePrefix === undefined ||
              generated.title.startsWith(fixture.titlePrefix)) &&
            (!("attribution" in fixture) ||
              (fixture.producedBy !== undefined &&
                gradePrAttribution(generated, fixture.attribution, fixture.producedBy, model))) &&
            (fixture.conventionalTitle === undefined ||
              hasConventionalCommitPrefix(generated.title) === fixture.conventionalTitle) &&
            (!("additionalContext" in fixture) ||
              fixture.additionalContext.every((file) =>
                generated.body.includes(file.content.trim()),
              )),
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
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-pr-eval-state-" }).pipe(
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
    Effect.scoped,
  ),
);
