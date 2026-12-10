import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import type { NotificationHandler } from "@muse-code/sdk";
import { ProviderInstanceId, type ServerProviderModel } from "@t3tools/contracts";
import { MuseSettings } from "../settings.ts";
import { createModelSelection } from "@t3tools/shared/model";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import type { MuseSdkHost } from "./sdk.ts";
import { makeMuseTextGeneration } from "./textGeneration.ts";

const settings = Schema.decodeSync(MuseSettings)({ enabled: true });
const modelSelection = createModelSelection(
  ProviderInstanceId.make("muse"),
  "muse-spark-1.3-contributor",
  [{ id: "reasoningEffort", value: "high" }],
);
const titleInput = {
  cwd: "/project/should-not-be-used",
  message: "Fix the login form",
  modelSelection,
};

function fixture(
  onTurn?: (emit: (method: string, params: Record<string, unknown>) => void) => void,
  acknowledgeTurn = true,
  modelCatalog?: Effect.Effect<ReadonlyArray<ServerProviderModel>>,
) {
  let handler: NotificationHandler = () => {};
  let commandSequence = 0;
  let activeTurnId: string | undefined;
  const mintCommandId = () => `turn-${++commandSequence}`;
  const started = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  const emit = (method: string, params: Record<string, unknown>) =>
    handler({
      jsonrpc: "2.0",
      method,
      params: {
        sessionId: "session-1",
        turnId: activeTurnId,
        ...params,
        ...(params.item
          ? {
              item: {
                revision: 1,
                turnId: activeTurnId,
                ...(params.item as Record<string, unknown>),
              },
            }
          : {}),
      },
    });
  const host: MuseSdkHost = {
    initializeResult: { grantedCapabilities: [] },
    connection: {
      command: vi.fn(async (method, _params, options) => {
        // Connection.command overwrites params.commandId unless supplied in options.
        const commandId = options?.commandId ?? mintCommandId();
        if (method === "session/start") return { session: { sessionId: "session-1" } };
        if (method === "turn/start") {
          activeTurnId = commandId;
          started.resolve();
          onTurn?.(emit);
          if (!acknowledgeTurn) return await new Promise<Record<string, unknown>>(() => {});
          return { turnId: commandId };
        }
        return {};
      }),
      request: vi.fn(async () => ({})),
      mintCommandId,
      onNotification: (nextHandler) => {
        handler = nextHandler;
      },
      onProtocolError: () => {},
      onServerRequest: () => {},
      closed: closed.promise,
    },
    close: vi.fn(async () => {
      closed.resolve();
    }),
    exited: new Promise(() => {}),
  };
  const createHost = vi.fn(async () => host);
  const make = makeMuseTextGeneration(settings, {
    createHost,
    ...(modelCatalog ? { modelCatalog } : {}),
  });
  return {
    host,
    createHost,
    started: started.promise,
    closeConnection: closed.resolve,
    emit,
    make,
  };
}

const finish =
  (text: string) => (emit: (method: string, params: Record<string, unknown>) => void) => {
    emit("item/updated", { item: { itemId: "answer", kind: "agentMessage", text: "partial" } });
    emit("item/completed", {
      item: { itemId: "answer", kind: "agentMessage", revision: 2, text },
    });
    emit("turn/completed", { terminal: "completed" });
  };

it.layer(NodeServices.layer)("Muse text generation", (it) => {
  it.effect("extracts cited knowledge through the isolated structured runner", () =>
    Effect.gen(function* () {
      const expected = {
        candidates: [
          {
            kind: "convention",
            content: "Use Effect services for server behavior.",
            entities: ["Effect"],
            citations: ["M1"],
          },
        ],
      };
      const test = fixture(finish(JSON.stringify(expected)));
      const service = yield* test.make;
      expect(
        yield* service.generateKnowledgeCandidates({
          cwd: titleInput.cwd,
          modelSelection,
          runOutcome: "completed",
          messages: [{ ref: "M1", role: "user", text: "Use Effect services for server behavior." }],
        }),
      ).toEqual(expected);
      expect(test.createHost).toHaveBeenCalledWith(expect.objectContaining({ readOnly: true }));
      expect(test.createHost).not.toHaveBeenCalledWith(
        expect.objectContaining({ cwd: titleInput.cwd }),
      );
      expect(test.host.close).toHaveBeenCalledOnce();
    }),
  );

  it.effect("refuses conversation summaries without launching Muse", () =>
    Effect.gen(function* () {
      const test = fixture(
        finish(
          JSON.stringify({
            statements: [{ text: "The user requested an auth fix.", citations: ["M1"] }],
          }),
        ),
      );
      const service = yield* test.make;
      const error = yield* service
        .generateConversationSummary({
          cwd: titleInput.cwd,
          modelSelection,
          messages: [{ ref: "M1", role: "user", text: "Fix the login form." }],
        })
        .pipe(Effect.flip);
      expect(error.detail).toContain("cannot isolate a conversation summary");
      expect(test.createHost).not.toHaveBeenCalled();
      expect(service.supportedOperations).not.toContain("generateConversationSummary");
      expect(service.supportedOperations).toContain("generateKnowledgeCandidates");
      expect(service.supportedOperations).not.toContain("generateReviewGuide");
    }),
  );

  it.effect("validates the final item once and closes an isolated restrictive host", () =>
    Effect.gen(function* () {
      const test = fixture(finish('{"title":"Fix login form"}'));
      const service = yield* test.make;
      expect(yield* service.generateThreadTitle(titleInput)).toEqual({
        title: "Fix login form",
      });
      expect(test.createHost).toHaveBeenCalledWith(
        expect.objectContaining({ readOnly: true, sessionLogging: true }),
      );
      expect(test.createHost).not.toHaveBeenCalledWith(
        expect.objectContaining({ cwd: titleInput.cwd }),
      );
      expect(test.host.connection.command).toHaveBeenCalledWith(
        "session/start",
        expect.objectContaining({
          providerId: "meta",
          modelId: modelSelection.model,
          approvalMode: "denyUnmatched",
        }),
      );
      expect(test.host.connection.command).toHaveBeenCalledWith(
        "turn/start",
        expect.objectContaining({
          reasoningEffort: "high",
        }),
        { commandId: "turn-1" },
      );
      expect(test.host.close).toHaveBeenCalledOnce();
    }),
  );

  it.effect("settles when the transport closes before completion", () =>
    Effect.gen(function* () {
      const test = fixture();
      const service = yield* test.make;
      const pending = yield* service
        .generateThreadTitle(titleInput)
        .pipe(Effect.flip, Effect.forkChild);
      yield* Effect.promise(() => test.started);
      test.closeConnection();
      expect(yield* Fiber.join(pending)).toMatchObject({ _tag: "TextGenerationError" });
      expect(test.host.close).toHaveBeenCalledOnce();
    }),
  );

  it.effect("gives up on an unanswered branch name after its response timeout", () =>
    Effect.gen(function* () {
      const test = fixture();
      const service = yield* test.make;
      const pending = yield* service
        .generateBranchName({ ...titleInput, responseTimeout: "20 seconds" })
        .pipe(Effect.flip, Effect.forkChild);
      yield* Effect.promise(() => test.started);
      yield* TestClock.adjust("20 seconds");
      expect(yield* Fiber.join(pending)).toMatchObject({
        _tag: "TextGenerationError",
        detail: "Timed out after 20 seconds.",
      });
      expect(test.host.close).toHaveBeenCalledOnce();
    }),
  );

  it.effect("denies approval requests and fails the noninteractive request", () =>
    Effect.gen(function* () {
      const test = fixture((emit) =>
        emit("approval/requested", {
          approvalId: "approval-1",
          currentRequirementId: "requirement-1",
          availableChoices: [{ choiceId: "deny-1", decision: "denied" }],
        }),
      );
      const service = yield* test.make;
      expect(yield* service.generateThreadTitle(titleInput).pipe(Effect.flip)).toMatchObject({
        _tag: "TextGenerationError",
      });
      expect(test.host.connection.command).toHaveBeenCalledWith("approval/decide", {
        sessionId: "session-1",
        approvalId: "approval-1",
        requirementId: "requirement-1",
        choiceId: "deny-1",
      });
      expect(test.host.close).toHaveBeenCalledOnce();
    }),
  );
});
