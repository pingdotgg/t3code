#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import
import * as NodeUtil from "node:util";
import * as NodeCrypto from "node:crypto";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as NodePlatformCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ClaudeSettings, CodexSettings } from "@t3tools/contracts/settings";
import * as FeatureFlags from "@t3tools/shared/FeatureFlags";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Duration from "effect/Duration";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as ClaudeTextGeneration from "../../apps/server/src/textGeneration/ClaudeTextGeneration.ts";
import * as CodexTextGeneration from "../../apps/server/src/textGeneration/CodexTextGeneration.ts";
import { threadTitleEvaluationCases } from "./cases.ts";
import {
  formatThreadTitleContext,
  type ThreadTitleMessage,
} from "@t3tools/provider-core/server/threadTitleContext";
import * as ThreadTitleLinks from "../../apps/server/src/textGeneration/ThreadTitleLinks.ts";
import * as SourceControlProviderRegistry from "../../apps/server/src/sourceControl/SourceControlProviderRegistry.ts";
import * as SourceControlBuiltInDrivers from "../../apps/server/src/sourceControl/builtInDrivers.ts";
import * as ServerSettings from "../../apps/server/src/serverSettings.ts";
import * as VcsProcess from "../../apps/server/src/vcs/VcsProcess.ts";
import * as VcsDriverRegistry from "../../apps/server/src/vcs/VcsDriverRegistry.ts";
import * as VcsProjectConfig from "../../apps/server/src/vcs/VcsProjectConfig.ts";
import * as GitVcsDriver from "../../apps/server/src/vcs/GitVcsDriver.ts";
import * as ProcessRunner from "../../apps/server/src/processRunner.ts";
import * as ServerConfig from "../../apps/server/src/config.ts";

const { values } = NodeUtil.parseArgs({
  options: {
    provider: { type: "string", default: "codex" },
    model: { type: "string" },
    case: { type: "string", multiple: true },
    out: { type: "string" },
    baseline: { type: "string" },
    initial: { type: "boolean", default: false },
  },
});
if (!values.model || !values.out)
  throw new Error("Use --model <configured-model> --out <directory>.");
if (values.provider !== "codex" && values.provider !== "claudeAgent")
  throw new Error("Use --provider codex or --provider claudeAgent.");
for (const id of values.case ?? []) {
  if (!threadTitleEvaluationCases.some((fixture) => fixture.id === id)) {
    throw new Error(`Unknown case id: ${id}.`);
  }
}
const provider = values.provider;
const model = values.model;
const outputDirectory = values.out;
const Results = Schema.fromJsonString(
  Schema.Array(
    Schema.Struct({
      id: Schema.String,
      title: Schema.String,
      latencyMs: Schema.Number,
      linkedContextDigest: Schema.String,
    }),
  ),
);
const decodeResults = Schema.decodeUnknownEffect(Results);
const decodeCodexSettings = Schema.decodeUnknownEffect(CodexSettings);
const decodeClaudeSettings = Schema.decodeUnknownEffect(ClaudeSettings);
const encodeReport = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

await Effect.runPromise(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-title-evaluation-" });
    const generation =
      provider === "codex"
        ? yield* CodexTextGeneration.makeCodexTextGeneration(yield* decodeCodexSettings({}))
        : yield* ClaudeTextGeneration.makeClaudeTextGeneration(yield* decodeClaudeSettings({}));
    const baseline = values.baseline
      ? yield* fs.readFileString(values.baseline).pipe(Effect.flatMap(decodeResults))
      : [];
    const results = [];
    const review = [];
    const answerKey = [];
    for (const fixture of threadTitleEvaluationCases) {
      if (values.case?.length && !values.case.includes(fixture.id)) continue;
      const previous = baseline.find((entry) => entry.id === fixture.id);
      if (values.baseline && !previous) throw new Error(`Baseline is missing ${fixture.id}.`);
      const firstMessage: ThreadTitleMessage | undefined = fixture.messages.find(
        (message) => message.role === "user",
      );
      if (!firstMessage) throw new Error(`Fixture ${fixture.id} has no user message.`);
      const context = formatThreadTitleContext(fixture.messages);
      const message = values.initial ? firstMessage.text : context.message;
      const attachments = values.initial ? firstMessage.attachments : context.attachments;
      const [elapsed, { generated, linkedContextDigest }] = yield* Effect.gen(function* () {
        const linkedContext = yield* ThreadTitleLinks.resolveThreadTitleLinks({
          cwd,
          message,
        });
        const linkedContextDigest = NodeCrypto.createHash("sha256")
          .update(linkedContext ?? "")
          .digest("hex");
        if (previous && previous.linkedContextDigest !== linkedContextDigest) {
          throw new Error(
            `Linked context changed for ${fixture.id}. Record a new baseline before comparing titles.`,
          );
        }
        const generated = yield* generation.generateThreadTitle({
          cwd,
          message,
          ...("projectTitle" in fixture ? { projectTitle: fixture.projectTitle } : {}),
          ...("instructions" in fixture ? { instructions: fixture.instructions } : {}),
          previousTitle: values.initial ? undefined : fixture.previousTitle,
          attachments,
          linkedContext,
          ...(values.initial && "referencedThreadTitles" in fixture
            ? { referencedThreadTitles: fixture.referencedThreadTitles }
            : {}),
          modelSelection: { instanceId: ProviderInstanceId.make(provider), model },
        });
        return { generated, linkedContextDigest };
      }).pipe(Effect.timed);
      // A declined regeneration leaves the thread's title as it was.
      const title = generated.declined ? fixture.previousTitle : generated.title;
      const oldTitle = previous?.title ?? fixture.previousTitle;
      const newFirst = NodeCrypto.randomInt(2) === 0;
      results.push({
        id: fixture.id,
        title,
        latencyMs: Duration.toMillis(elapsed),
        needsRefinement: generated.needsRefinement ?? false,
        linkedContextDigest,
      });
      review.push({
        id: fixture.id,
        source: fixture.source,
        request: fixture.request,
        rubric: fixture.rubric,
        A: newFirst ? title : oldTitle,
        B: newFirst ? oldTitle : title,
        preferred: "",
        subjectAccuracy: "",
        recognitionAmongNearbyThreads: "",
      });
      answerKey.push({ id: fixture.id, candidate: newFirst ? "A" : "B" });
    }
    yield* fs.makeDirectory(outputDirectory, { recursive: true });
    for (const [name, report] of [
      ["results", results],
      ["review", review],
      ["answer-key", answerKey],
    ] as const) {
      yield* fs.writeFileString(
        path.join(outputDirectory, `${name}.json`),
        yield* encodeReport(report),
      );
    }
    yield* Effect.log(
      `Wrote ${results.length} cases to ${outputDirectory}. Score review.json before opening answer-key.json. Latency is in results.json.`,
    );
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        ProcessRunner.layer,
        SourceControlProviderRegistry.layer.pipe(
          Layer.provide(SourceControlBuiltInDrivers.layer),
          Layer.provide(FeatureFlags.layer),
          Layer.provide(ServerSettings.layerTest()),
          Layer.provide(VcsDriverRegistry.layer.pipe(Layer.provide(VcsProjectConfig.layer))),
          Layer.provide(GitVcsDriver.layer),
          Layer.provide(VcsProcess.layer),
          Layer.provide(FetchHttpClient.layer),
        ),
      ).pipe(
        Layer.provideMerge(
          ServerConfig.layerTest(process.cwd(), { prefix: "t3-title-evaluation-state-" }),
        ),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodePlatformCrypto.layer)),
      ),
    ),
    Effect.scoped,
  ),
);
