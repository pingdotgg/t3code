import { CommandId, MessageId, ThreadId } from "@t2code/contracts/baseSchemas";
import type { OrchestrationMessageContext } from "@t2code/contracts/composerContext";
import * as C from "@t2code/contracts/spaces";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import { forkParked } from "../../serverActivation.ts";
import * as SpacesService from "../SpacesService.ts";
import { agentAskMessage } from "./askMessage.ts";
import { makeAgentDelivery } from "./delivery.ts";
import { pageReferencesOf } from "./pageReferences.ts";
import { rowAgentRunMessage } from "./rowRunMessage.ts";

const SEEN_MESSAGES_MAX = 512;
const SESSION_TITLE_MAX = 80;

export class SpaceAgentService extends Context.Service<
  SpaceAgentService,
  {
    /** Sends a request about a page, a block or a selection to a session; the same request id is the same send. */
    readonly ask: (
      input: C.SpaceAgentAskInput,
    ) => Effect.Effect<C.SpaceAgentAskResult, C.SpaceServiceError>;
    /** Starts or continues a session for a database row's Run agent button; the same request id is the same run. */
    readonly runRow: (
      input: C.SpaceRowAgentRunInput,
    ) => Effect.Effect<C.SpaceRowAgentRunResult, C.SpaceServiceError>;
    /** Notes the sessions that referenced a page; started once with the server. */
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
  }
>()("t2/spaces/agent/SpaceAgentService") {}

export const make = Effect.gen(function* () {
  const spaces = yield* SpacesService.SpacesService;
  const engine = yield* Orchestrator.OrchestratorV2;
  const identity = yield* ServerEnvironment.ServerEnvironmentIdentity;
  const { sendExisting, startNew } = yield* makeAgentDelivery;
  const seen = new Set<string>();
  const firstSight = (messageId: string) => {
    if (seen.has(messageId)) return false;
    seen.add(messageId);
    if (seen.size > SEEN_MESSAGES_MAX) {
      const oldest = seen.values().next();
      if (!oldest.done) seen.delete(oldest.value);
    }
    return true;
  };

  const start = Effect.fn("SpaceAgentService.start")(function* () {
    const environmentId = yield* identity.getEnvironmentId;
    const follow = Stream.runForEach(engine.streamDomainEvents, (event) => {
      const references = pageReferencesOf(event, environmentId);
      if (references === null || !firstSight(references.messageId)) return Effect.void;
      return spaces
        .recordPageReferences({
          environmentId,
          threadId: references.threadId,
          pageIds: references.pageIds,
        })
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("space page references were not recorded", { cause }),
          ),
        );
    });
    yield* forkParked(
      follow.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("space page reference stream failed", { cause }),
        ),
      ),
    );
  });

  const ask = Effect.fn("SpaceAgentService.ask")(function* (input: C.SpaceAgentAskInput) {
    const { requestId, environmentId, pageId } = input;
    const newThreadId = ThreadId.make(`space-ask-thread:${requestId}`);
    const { page, resolvedBlockId, existing } = yield* spaces.prepareAgentAsk({
      environmentId,
      requestId,
      pageId,
      ...(input.target.kind === "new" ? { threadId: newThreadId } : {}),
      ...(input.blockId === undefined ? {} : { blockId: input.blockId }),
    });
    if (existing !== undefined) return { status: "sent" as const, ...existing };

    const captured = yield* spaces
      .captureContextSnapshot({
        environmentId,
        contextId: `ask-${requestId}`,
        target:
          resolvedBlockId === undefined
            ? { kind: "page", pageId }
            : { kind: "block", blockId: resolvedBlockId },
      })
      .pipe(Effect.orElseSucceed(() => undefined));
    const delivery = {
      commandId: CommandId.make(`space-ask:${requestId}`),
      messageId: MessageId.make(`space-ask-message:${requestId}`),
      text: agentAskMessage({
        mode: input.mode,
        pageTitle: page.title,
        environmentId,
        pageId,
        blockId: resolvedBlockId,
        quote: input.quote,
        prompt: input.prompt,
        action: input.action,
        language: input.language,
      }),
      context:
        captured?.status === "captured"
          ? ({ version: 1, records: [captured.record] } satisfies OrchestrationMessageContext)
          : undefined,
      createdBy: "user",
      creationSource: input.creationSource,
    } as const;
    const pageName = page.title || "Untitled page";
    const sent = yield* input.target.kind === "thread"
      ? sendExisting(input.target.threadId, delivery)
      : startNew(
          input.target.projectId,
          newThreadId,
          {
            ...delivery,
            title: `${input.action === "draft" ? "Draft" : "Ask about"} ${pageName}`,
          },
          input.modelSelection,
        );
    const recorded = yield* spaces.recordAgentAsk({
      environmentId,
      requestId,
      pageId,
      projectId: sent.projectId,
      threadId: sent.threadId,
      runId: sent.run.id,
    });
    return { status: "sent" as const, ...recorded };
  });

  const runRow = Effect.fn("SpaceAgentService.runRow")(function* (input: C.SpaceRowAgentRunInput) {
    const { requestId, environmentId, dataSourceId, pageId, propertyId } = input;
    const newThreadId = ThreadId.make(`space-row-run-thread:${requestId}`);
    const prepared = yield* spaces.prepareRowAgentRun({
      environmentId,
      requestId,
      dataSourceId,
      pageId,
      propertyId,
      ...(input.target.kind === "new" ? { threadId: newThreadId } : {}),
    });
    if (prepared.existing !== undefined) return { status: "sent" as const, ...prepared.existing };

    const captured = yield* spaces
      .captureContextSnapshot({
        environmentId,
        contextId: `row-run-${requestId}`,
        target: { kind: "page", pageId },
      })
      .pipe(Effect.orElseSucceed(() => undefined));
    const delivery = {
      commandId: CommandId.make(`space-row-run:${requestId}`),
      messageId: MessageId.make(`space-row-run-message:${requestId}`),
      text: rowAgentRunMessage({
        label: prepared.label,
        rowTitle: prepared.row.title,
        databaseTitle: prepared.databaseTitle,
        prompt: prepared.prompt,
        lines: prepared.lines,
        environmentId,
        databaseId: prepared.databaseId,
        dataSourceId,
        pageId,
      }),
      context:
        captured?.status === "captured"
          ? ({ version: 1, records: [captured.record] } satisfies OrchestrationMessageContext)
          : undefined,
      createdBy: "user",
      creationSource: input.creationSource,
    } as const;
    const sent = yield* input.target.kind === "thread"
      ? sendExisting(input.target.threadId, delivery)
      : startNew(input.target.projectId, newThreadId, {
          ...delivery,
          title: C.clipUtf16(
            `${prepared.label || "Run agent"}: ${prepared.row.title || "Untitled"}`,
            SESSION_TITLE_MAX,
          ),
        });
    const recorded = yield* spaces.recordRowAgentRun({
      environmentId,
      requestId,
      dataSourceId,
      pageId,
      propertyId,
      projectId: sent.projectId,
      threadId: sent.threadId,
      runId: sent.run.id,
    });
    return { status: "sent" as const, ...recorded };
  });

  return { ask, runRow, start };
});

export const layer = Layer.effect(SpaceAgentService, make);
