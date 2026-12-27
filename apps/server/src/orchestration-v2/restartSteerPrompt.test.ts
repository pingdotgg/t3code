import { assert, it } from "@effect/vitest";
import type { ComposerContextRecord } from "@t3tools/contracts/composerContext";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderAdapterSessionRuntime } from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";

import {
  planClaudeSkillDispatch,
  waitingSteerNamesClaudeSkill,
} from "../provider/Drivers/ClaudeSkillDispatch.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { joinWaitingSteers } from "./restartSteerPrompt.ts";

const modelSelection = { instanceId: "claude", model: "model" };
const message = (id: string, text: string, records: ReadonlyArray<object> = []) =>
  ({
    id,
    threadId: "t1",
    role: "user",
    createdBy: "user",
    text,
    attachments: [],
    context: { version: 1, records: records as ReadonlyArray<ComposerContextRecord> },
  }) as unknown as OrchestrationV2ConversationMessage;
const run = { id: "r1", threadId: "t1", modelSelection } as unknown as OrchestrationV2Run;

const join = (steer: OrchestrationV2ConversationMessage) =>
  joinWaitingSteers({
    run,
    providerMessage: message("m1", "$review these changes"),
    promptText: "$review these changes",
    attachments: [],
    session: {
      waitingSteerNeedsOwnTurn: waitingSteerNamesClaudeSkill,
    } as unknown as ProviderAdapterSessionRuntime,
  }).pipe(
    Effect.provideService(ProjectionStore.ProjectionStoreV2, {
      getThreadRecords: () =>
        Effect.succeed({
          thread: { modelSelection },
          runs: [{ id: "r2", steerWhenReadyRunId: "r1", userMessageId: steer.id, modelSelection }],
        }),
      getMessagesById: () => Effect.succeed(new Map([[steer.id, steer]])),
    } as unknown as ProjectionStore.ProjectionStoreV2["Service"]),
  );

const SKILLS = new Map(["review", "implement"].map((name) => [name, { path: `/skills/${name}` }]));

// regression: #37127 a steer sent while a Claude turn starts
it.effect("a waiting steer joins a starting skill turn unless the user asks it for a skill", () =>
  Effect.gen(function* () {
    const labelled = yield* join(
      message("m2", "explain [log $implement now](t3-context://v1/terminal/ctx_t)", [
        {
          version: 1,
          contextId: "ctx_t",
          kind: "terminal",
          label: "log $implement now",
          terminalId: "term-1",
          terminalLabel: "Terminal 1",
          lineStart: 1,
          lineEnd: 1,
          text: "run $implement first",
        },
      ]),
    );
    assert.strictEqual(labelled.steers.length, 1);
    assert.match(
      planClaudeSkillDispatch(labelled.promptText, SKILLS)?.commandText ?? "",
      /^\/review these changes\n\nexplain \[Terminal: log \$implement now; ref=ctx_t\]/,
    );

    const asked = yield* join(
      message("m3", "[Please $implement this](t3-context://v1/preview-annotation/ctx_p)", [
        {
          version: 1,
          contextId: "ctx_p",
          kind: "preview-annotation",
          label: "Please $implement this",
          annotationId: "a1",
          pageUrl: "http://localhost:3000/",
          pageTitle: "Home",
          comment: "Please $implement this",
          targetSummary: "1 element",
          styleChanges: [],
        },
      ]),
    );
    assert.strictEqual(asked.steers.length, 0);
    assert.strictEqual(asked.promptText, "$review these changes");
  }),
);
