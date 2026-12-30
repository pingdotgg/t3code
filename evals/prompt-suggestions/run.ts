#!/usr/bin/env node
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { PROMPT_SUGGESTION_INSTRUCTION } from "@dume/provider-core/server/promptSuggestion";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { withCodexAppServerClient } from "../../apps/server/src/provider/CodexProvider.ts";
import { cases, hasPassingMajority } from "./cases.ts";

const encode = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeSample = Schema.decodeUnknownEffect(
  Schema.Struct({
    text: Schema.NullOr(Schema.String),
    inputTokens: Schema.optional(Schema.NullOr(Schema.Number)),
    cachedInputTokens: Schema.optional(Schema.NullOr(Schema.Number)),
    outputTokens: Schema.optional(Schema.NullOr(Schema.Number)),
  }),
);
const decodeBaseline = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({
        id: Schema.String,
        model: Schema.String,
        passed: Schema.Boolean,
      }),
    ),
  ),
);

// thread/sample needs a completed turn. A temporary Codex rollout preserves the roles
// without paying for an agent to recreate the conversation or giving it a real PR.
const snapshot = Effect.fn("suggestions.snapshot")(function* (
  cwd: string,
  fixture: (typeof cases)[number],
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const threadId = yield* random.uuidV4();
  const timestamp = "2026-10-12T12:00:00.000Z";
  const row = (type: string, payload: unknown) => ({ timestamp, type, payload });
  const rows = [
    row("session_meta", {
      id: threadId,
      timestamp,
      cwd,
      originator: "dume_eval",
      cli_version: "0.0.0",
      source: "cli",
      model_provider: "openai",
      history_mode: "legacy",
    }),
  ];
  let expectedTurnId = "";
  for (const [user, assistant] of fixture.turns) {
    expectedTurnId = yield* random.uuidV4();
    rows.push(
      row("event_msg", { type: "task_started", turn_id: expectedTurnId }),
      row("response_item", {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: user }],
      }),
      row("response_item", {
        type: "message",
        role: "assistant",
        phase: "final_answer",
        content: [{ type: "output_text", text: assistant }],
      }),
      row("event_msg", {
        type: "task_complete",
        turn_id: expectedTurnId,
        last_agent_message: assistant,
      }),
    );
  }
  const file = path.join(cwd, `rollout-2026-10-12T12-00-00-${threadId}.jsonl`);
  yield* fs.writeFileString(
    file,
    (yield* Effect.forEach(rows, (entry) => encode(entry))).join("\n") + "\n",
  );
  return { threadId, expectedTurnId, file };
});

const command = Command.make(
  "prompt-suggestions",
  {
    model: Flag.String("model"),
    out: Flag.String("out"),
    baseline: Flag.String("baseline").pipe(Flag.withDefault("")),
    fixture: Flag.Literals("case", [...cases.map(({ id }) => id), "all"]).pipe(
      Flag.withDefault("all"),
    ),
    samples: Flag.Int("samples").pipe(Flag.withDefault(3)),
  },
  Effect.fn("suggestions.run")(function* ({ model, out, baseline, fixture, samples }) {
    if (samples < 1) throw new Error("Use at least one sample.");
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const previous = baseline
      ? yield* fs.readFileString(baseline).pipe(Effect.flatMap(decodeBaseline))
      : [];
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "dume-suggestion-eval-" });
    const { client } = yield* withCodexAppServerClient({ cwd, binaryPath: "codex" });
    const results = [];
    const summary = [];
    for (const test of cases) {
      if (fixture !== "all" && fixture !== test.id) continue;
      const prior = previous.filter((row) => row.id === test.id && row.model === model);
      if (baseline && !prior.length)
        throw new Error(`Missing baseline for ${test.id} on ${model}.`);
      const { threadId, expectedTurnId, file } = yield* snapshot(cwd, test);
      // The generated client omits the experimental path field.
      const resumed = yield* client.raw
        .request("thread/resume", {
          threadId,
          path: file,
          cwd,
          model,
          sandbox: "read-only",
          approvalPolicy: "never",
        })
        .pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.Struct({ model: Schema.String }))));
      if (resumed.model !== model) throw new Error("Codex selected a different model.");
      let passed = 0;
      for (let sample = 1; sample <= samples; sample++) {
        const response = yield* client.raw
          .request("thread/sample", {
            threadId,
            expectedTurnId,
            turnTrigger: "automation",
            prompt: PROMPT_SUGGESTION_INSTRUCTION,
            effort: "low",
          })
          .pipe(Effect.flatMap(decodeSample));
        const ok = test.passes(response.text?.trim() ?? "");
        if (ok) passed++;
        results.push({ id: test.id, model, sample, ...response, passed: ok });
      }
      summary.push({
        id: test.id,
        model,
        passed,
        samples,
        baselinePassed: prior.filter((row) => row.passed).length,
        baselineSamples: prior.length,
      });
      yield* Effect.log(`${test.id} passed ${passed}/${samples}`);
    }
    yield* fs.makeDirectory(out, { recursive: true });
    yield* fs.writeFileString(path.join(out, "results.json"), yield* encode(results));
    yield* fs.writeFileString(path.join(out, "summary.json"), yield* encode(summary));
    if (!summary.every(hasPassingMajority)) throw new Error("Prompt suggestion eval failed.");
  }, Effect.scoped),
);

if (import.meta.main)
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(Layer.merge(NodeCrypto.layer, NodeServices.layer)),
    NodeRuntime.runMain,
  );
