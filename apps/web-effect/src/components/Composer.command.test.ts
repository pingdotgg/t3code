import { ChatAttachmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { assert, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { AtomRegistry } from "effect/reactivity";
import { Router } from "effect/ui";

import * as SettingsCoreApi from "../services/SettingsCoreApi.ts";
import * as SettingsCoreApiFixtures from "../services/SettingsCoreApi.test-fixtures.ts";
import * as ComposerApiFixtures from "../services/ComposerApi.test-fixtures.ts";
import { ComposerRequestError } from "../services/ComposerApi.ts";
import { memoryEnvironmentId } from "../services/T3Server.test-fixtures.ts";
import { AppRoute } from "../routes.ts";
import {
  DisconnectServer,
  SendPrompt,
  StartSideChat,
  ToggleFavorite,
  UploadCodexFeedback,
} from "./Composer.ts";
import { PendingQueuedSends } from "./composer/pendingQueuedSends.ts";
import { CodexFeedbackSubmissions } from "./composer/codexFeedback.ts";

const codex = ProviderInstanceId.make("codex");

layer(ToggleFavorite.layer.pipe(Layer.provideMerge(SettingsCoreApiFixtures.makeMemory())), {
  buildPerTest: true,
})("ToggleFavorite", (it) => {
  it.effect("toggles from the saved favorites, so quick toggles all land", () =>
    Effect.gen(function* () {
      const core = yield* SettingsCoreApi.SettingsCoreApi;
      yield* ToggleFavorite.make({ provider: codex, model: "gpt-5" }).effect;
      yield* ToggleFavorite.make({ provider: codex, model: "o3" }).effect;
      yield* ToggleFavorite.make({ provider: codex, model: "gpt-5" }).effect;
      const saved = yield* core.clientSettings.pipe(Stream.take(1), Stream.runHead);
      assert.deepStrictEqual(
        saved._tag === "Some" ? saved.value.favorites.map((fav) => fav.model) : null,
        ["o3"],
      );
    }),
  );
});

const sideChatInput = {
  threadId: ThreadId.make("thread-1"),
  text: "Why this way?",
  provider: codex,
  model: "gpt-5",
  modelOptions: [],
  attachments: [],
  dispatchMode: "auto",
  freshContext: false,
  threadMentions: [],
  compactFirst: false,
} as const;

const titleSeeds: Array<string | undefined> = [];
layer(
  StartSideChat.layer.pipe(
    Layer.provideMerge(
      ComposerApiFixtures.makeMemory({ onSend: (input) => titleSeeds.push(input.titleSeed) }),
    ),
  ),
)("StartSideChat title", (it) => {
  it.effect("seeds the side chat's generated title with its message, as apps/web", () =>
    Effect.gen(function* () {
      const result = yield* StartSideChat.make({ input: sideChatInput, runtimeMode: null }).effect;
      assert.strictEqual(result._tag, "SucceededStartSideChat");
      const imageOnly = {
        ...sideChatInput,
        text: "",
        attachments: [
          {
            type: "image" as const,
            id: ChatAttachmentId.make("att-1"),
            name: "shot.png",
            mimeType: "image/png",
            sizeBytes: 10,
          },
        ],
      };
      yield* StartSideChat.make({ input: imageOnly, runtimeMode: null }).effect;
      assert.deepStrictEqual(titleSeeds, ["Why this way?", "Attached image"]);
    }),
  );
});

const discarded: Array<ThreadId> = [];
layer(
  StartSideChat.layer.pipe(
    Layer.provideMerge(
      ComposerApiFixtures.makeMemory({
        failSend: true,
        onDiscardSideChat: (threadId) => discarded.push(threadId),
      }),
    ),
  ),
)("StartSideChat", (it) => {
  it.effect("drops the side chat its message never reached, as apps/web", () =>
    Effect.gen(function* () {
      const result = yield* StartSideChat.make({ input: sideChatInput, runtimeMode: null }).effect;
      assert.strictEqual(result._tag, "FailedSend");
      assert.deepStrictEqual(discarded, [ThreadId.make("thread-side-1")]);
    }),
  );
});

layer(
  StartSideChat.layer.pipe(
    Layer.provideMerge(ComposerApiFixtures.makeMemory({ unconfirmedSideChat: true })),
  ),
)("StartSideChat unconfirmed", (it) => {
  it.effect("gives the draft back with apps/web's warning when an earlier send may land", () =>
    Effect.gen(function* () {
      const result = yield* StartSideChat.make({ input: sideChatInput, runtimeMode: null }).effect;
      assert.strictEqual(result._tag, "UnconfirmedSideChat");
      if (result._tag !== "UnconfirmedSideChat") return;
      assert.strictEqual(result.text, "/side Why this way?");
      assert.strictEqual(
        result.warning,
        "Delivery is unconfirmed. The original message may still arrive.\n\nYour draft will stay here. If you forget this attempt, sending again starts a separate side chat.",
      );
    }),
  );
});

const uploadArgs = {
  key: "env\u0000thread-1",
  threadId: ThreadId.make("thread-1"),
  command: "/feedback",
};
const submissions = Effect.map(Effect.service(AtomRegistry.AtomRegistry), (registry) =>
  registry.get(CodexFeedbackSubmissions.family(uploadArgs.key)),
);

layer(
  UploadCodexFeedback.layer.pipe(
    Layer.provideMerge(Layer.merge(ComposerApiFixtures.makeMemory(), AtomRegistry.layer)),
  ),
  { buildPerTest: true },
)("UploadCodexFeedback", (it) => {
  it.effect("keeps the thread id OpenAI answers in the thread's submissions", () =>
    Effect.gen(function* () {
      yield* UploadCodexFeedback.make(uploadArgs).effect;
      const [submission] = yield* submissions;
      assert.deepInclude(submission, { status: "sent", feedbackId: "feedback-1" });
    }),
  );
});

layer(
  UploadCodexFeedback.layer.pipe(
    Layer.provideMerge(
      Layer.merge(
        ComposerApiFixtures.makeMemory({
          feedback: Effect.fail(
            new ComposerRequestError({ operation: "uploadFeedback", cause: new Error("No logs") }),
          ),
        }),
        AtomRegistry.layer,
      ),
    ),
  ),
)("UploadCodexFeedback failure", (it) => {
  it.effect("keeps the failure's reason for the banner", () =>
    Effect.gen(function* () {
      yield* UploadCodexFeedback.make(uploadArgs).effect;
      const [submission] = yield* submissions;
      assert.deepInclude(submission, { status: "failed", errorMessage: "No logs" });
    }),
  );
});

// The registry the queued send writes, read while its dispatch is on its way.
const registry = AtomRegistry.make();
const queuedKey = "env\u0000thread-1";
const whileSending: Array<ReadonlyArray<string>> = [];
layer(
  SendPrompt.layer.pipe(
    Layer.provideMerge(
      Layer.merge(
        ComposerApiFixtures.makeMemory({
          failSend: true,
          onSend: () =>
            whileSending.push(
              registry.get(PendingQueuedSends.family(queuedKey)).map((entry) => entry.text),
            ),
        }),
        Layer.succeed(AtomRegistry.AtomRegistry, registry),
      ),
    ),
  ),
)("SendPrompt queued behind a turn", (it) => {
  it.effect("shows as Saving while it dispatches, and a failure rolls the row back", () =>
    Effect.gen(function* () {
      const result = yield* SendPrompt.make({
        input: { ...sideChatInput, text: "Then the docs", dispatchMode: "queue" },
        queuedKey,
      }).effect;
      assert.deepInclude(result, { _tag: "FailedSend" });
      assert.deepStrictEqual(whileSending, [["Then the docs"]]);
      assert.deepStrictEqual(registry.get(PendingQueuedSends.family(queuedKey)), []);
    }),
  );
});

const commandRows: Array<ReadonlyArray<boolean | undefined>> = [];
const commandRegistry = AtomRegistry.make();
layer(
  SendPrompt.layer.pipe(
    Layer.provideMerge(
      Layer.merge(
        ComposerApiFixtures.makeMemory({
          failSend: true,
          onSend: () =>
            commandRows.push(
              commandRegistry.get(PendingQueuedSends.family(queuedKey)).map((entry) => entry.held),
            ),
        }),
        Layer.succeed(AtomRegistry.AtomRegistry, commandRegistry),
      ),
    ),
  ),
)("SendPrompt for a standalone command", (it) => {
  it.effect("shows as sent while it dispatches, and a failure is the thread's", () =>
    Effect.gen(function* () {
      const result = yield* SendPrompt.make({
        input: { ...sideChatInput, text: "/goal clear" },
        queuedKey,
        standalone: { failureMessage: "Failed to clear goal.", locale: "en" },
      }).effect;
      assert.deepInclude(result, { _tag: "FailedSendCommand" });
      assert.deepStrictEqual(commandRows, [[true]]);
      assert.deepStrictEqual(commandRegistry.get(PendingQueuedSends.family(queuedKey)), []);
    }),
  );
});

let duringDisconnect: Effect.Effect<void> = Effect.void;
layer(
  DisconnectServer.layer.pipe(
    Layer.provideMerge(
      Layer.merge(
        ComposerApiFixtures.makeMemory({ onDisconnect: () => duringDisconnect }),
        Router.memory({ routes: AppRoute, history: Router.memoryHistory("/local/thread-1") }),
      ),
    ),
  ),
)("DisconnectServer", (it) => {
  it.effect("says whether the page is still the one the disconnect started from", () =>
    Effect.gen(function* () {
      const router = yield* Router.Router;
      const disconnect = DisconnectServer.make({ environmentId: memoryEnvironmentId }).effect;
      assert.deepStrictEqual(yield* disconnect, {
        _tag: "SucceededDisconnectServer",
        stayed: true,
      });
      duringDisconnect = router.navigate("/local/thread-2").pipe(Effect.asVoid);
      assert.deepStrictEqual(yield* disconnect, {
        _tag: "SucceededDisconnectServer",
        stayed: false,
      });
    }),
  );
});
