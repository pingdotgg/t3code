import { ProjectId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { assert, it, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { Story } from "effect/ui/testing";

import {
  memoryStorage,
  terminalContext,
} from "../../domain/composer/appsWebDrafts.test-fixtures.ts";
import { DraftUploads } from "../../services/AttachmentUploads.ts";
import { memoryEnvironmentId } from "../../services/T3Server.test-fixtures.ts";
import { ComposerNoDeps } from "../Composer.ts";
import { terminalContextRecord } from "../terminal/terminalContext.ts";
import { CodexFeedbackSubmissions } from "./codexFeedback.ts";
import { readDraftContext, writeDraftContext } from "./draftContext.ts";
import { HeldSendFailures } from "./heldSends.ts";
import { DraftReviewComments } from "./reviewComments.ts";

const props = {
  threadId: ThreadId.make("thread-1"),
  environmentId: memoryEnvironmentId,
  cwd: "/workspace/codething-mvp",
  isRunning: false,
  isSending: false,
  provider: ProviderInstanceId.make("codex"),
  model: "gpt-5",
  interactionMode: "default",
  modelOptions: [],
  sendsDirectly: true,
  projectId: ProjectId.make("proj-1"),
} as const;
const key = `${memoryEnvironmentId}\u0000thread-1`;

const start = () => {
  const s = Story.start(ComposerNoDeps, props)
    .shared(DraftReviewComments, [])
    .shared(CodexFeedbackSubmissions, [])
    .shared(HeldSendFailures, [])
    .shared(DraftUploads, {});
  for (const pending of s.current.pending) s.keepPending(pending.command);
  return s;
};

it.effect("a reloaded draft still holds the terminal excerpt and thread its chips cite", () =>
  Effect.gen(function* () {
    const { storage } = memoryStorage();
    vi.stubGlobal("window", { localStorage: storage });
    yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllGlobals()));
    const record = terminalContextRecord(terminalContext);
    const mention = { threadId: ThreadId.make("thread-9"), title: "Fix the build" };

    const first = start();
    const saves = (s: ReturnType<typeof start>) =>
      s.current.subscriptions().filter((entry) => entry.includes("draft-context"));
    assert.lengthOf(saves(first), 1);
    first.given((model) => ({ ...model, annotations: [record], threadMentions: [mention] }));
    // A new context is a new save.
    assert.notDeepEqual(saves(first), saves(start()));

    writeDraftContext(key, { annotations: [record], threadMentions: [mention], replyTo: null });
    const reloaded = start();
    assert.deepStrictEqual(reloaded.current.model.annotations, [record]);
    assert.deepStrictEqual(reloaded.current.model.threadMentions, [mention]);
    assert.deepStrictEqual(readDraftContext("other").annotations, []);
  }),
);
