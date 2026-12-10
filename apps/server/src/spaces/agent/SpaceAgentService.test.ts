import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  MessageId,
  type OrchestrationMessageContext,
  type OrchestrationV2Run,
  ProjectId,
  type ProviderInstanceId,
  RunId,
  ThreadId,
  type Project,
} from "@t2code/contracts";
import * as C from "@t2code/contracts/spaces";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import { idleThreadProjection, liveThreadShell } from "../../mcp/McpToolAccess.testkit.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ThreadLaunch from "../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as Project_ from "../../project/ProjectService.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import { block, boot, env, environmentId, fixture } from "../service/Spaces.testkit.ts";
import * as SpaceAgent from "./SpaceAgentService.ts";

const isAskInput = Schema.is(C.SpaceAgentAskInput);
const projectId = ProjectId.make("project:ask");
const existingId = ThreadId.make("existing-thread");
const now = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
const runFor = (id: string, status: OrchestrationV2Run["status"], messageId: string) =>
  ({
    id: RunId.make(id),
    threadId: existingId,
    ordinal: 1,
    providerInstanceId: "codex" as ProviderInstanceId,
    modelSelection: { instanceId: "codex" as ProviderInstanceId, model: "gpt-5" },
    providerThreadId: null,
    userMessageId: MessageId.make(messageId),
    rootNodeId: null,
    activeAttemptId: null,
    status,
    requestedAt: now,
    startedAt: null,
    completedAt: null,
    checkpointId: null,
    contextHandoffId: null,
  }) satisfies OrchestrationV2Run;
const project = {
  id: projectId,
  title: "Ask",
  workspaceRoot: "/tmp/ask",
  defaultModelSelection: { instanceId: "codex" as ProviderInstanceId, model: "gpt-5" },
  scripts: [],
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  deletedAt: null,
} satisfies Project;

interface Sent {
  readonly commandId: string;
  readonly messageId: string;
  readonly threadId: string;
  readonly text: string;
  readonly title?: string;
  readonly mode?: string;
  readonly context: OrchestrationMessageContext | undefined;
  readonly createdBy: string;
  readonly creationSource: string;
}

const reasonOf = (error: C.SpaceServiceError) =>
  error._tag === "SpaceCommentError" ? error.reason : error._tag;

const harness = Effect.fn("SpaceAgentTest.harness")(function* (
  options: { readonly archived?: boolean; readonly missing?: boolean } = {},
) {
  const sends = yield* Ref.make<ReadonlyArray<Sent>>([]);
  const launches = yield* Ref.make<ReadonlyArray<Sent>>([]);
  const shell = {
    ...liveThreadShell(existingId, { activeRunId: null }),
    projectId,
    archivedAt: options.archived ? now : null,
  };
  const layer = Layer.mergeAll(
    Layer.mock(ThreadManagement.ThreadManagementService)({
      getThreadShell: () => Effect.succeed(options.missing ? null : shell),
      sendToThread: (input) =>
        Ref.update(sends, (all) => [
          ...all,
          {
            commandId: input.commandId,
            messageId: input.messageId,
            threadId: input.threadId,
            text: input.text,
            mode: input.mode,
            context: input.context,
            createdBy: input.createdBy,
            creationSource: input.creationSource,
          },
        ]).pipe(
          Effect.map(() => {
            const run = runFor("run-sent", "queued", input.messageId);
            return {
              run,
              dispatch: { sequence: 1, storedEvents: [] },
              projection: { ...idleThreadProjection(shell), runs: [run] },
              message: {
                id: input.messageId,
                threadId: input.threadId,
                runId: run.id,
                nodeId: null,
                role: "user" as const,
                text: input.text,
                attachments: [],
                streaming: false,
                createdAt: now,
                updatedAt: now,
                createdBy: input.createdBy,
                creationSource: input.creationSource,
              },
              turnItem: null,
              delivery: "queued" as const,
            };
          }),
        ),
    }),
    Layer.mock(ThreadLaunch.ThreadLaunchService)({
      launch: (input) =>
        Ref.update(launches, (all) => [
          ...all,
          {
            commandId: input.commandId,
            messageId: input.initialMessage?.messageId ?? "none",
            threadId: input.threadId ?? existingId,
            text: input.initialMessage?.text ?? "",
            title: input.title,
            context: input.initialMessage?.context,
            createdBy: input.createdBy,
            creationSource: input.creationSource,
          },
        ]).pipe(
          Effect.map(() => ({
            threadId: input.threadId ?? existingId,
            resumed: false,
            projection: {
              ...idleThreadProjection(shell),
              runs: [runFor("run-new", "preparing", input.initialMessage?.messageId ?? "none")],
            },
          })),
        ),
    }),
    Layer.mock(Orchestrator.OrchestratorV2)({ streamDomainEvents: Stream.empty }),
    Layer.mock(Project_.ProjectService)({ getById: () => Effect.succeedSome(project) }),
    Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
    Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
      getEnvironmentId: Effect.succeed(environmentId),
    }),
  );
  const service = yield* SpaceAgent.make.pipe(Effect.provide(layer));
  return { service, sends, launches };
});

const seed = Effect.fn("SpaceAgentTest.seed")(function* () {
  const booted = yield* boot();
  yield* booted.service.applyBlockBatch(
    booted.request("seed", 0, [{ kind: "insert", block: block("para") }]),
  );
  const ask = (
    requestId: string,
    overrides: Partial<C.SpaceAgentAskInput> = {},
  ): C.SpaceAgentAskInput => ({
    ...env,
    requestId,
    pageId: booted.page.id,
    blockId: C.SpaceBlockId.make("para"),
    prompt: "tighten this",
    mode: "edit",
    target: { kind: "thread", threadId: existingId },
    creationSource: "web",
    ...overrides,
  });
  const comments = () =>
    booted.service.listComments({ ...env, pageId: booted.page.id, status: "open" });
  const sessions = () => booted.service.listPageSessions({ ...env, pageId: booted.page.id });
  return { booted, ask, comments, sessions };
});

it.layer(NodeServices.layer)("SpaceAgentService.ask", (it) => {
  it.effect("sends to an existing session as a queued user message without a comment", () =>
    fixture(() =>
      Effect.gen(function* () {
        const { service, sends } = yield* harness();
        const { ask, comments, sessions } = yield* seed();
        const result = yield* service.ask(ask("req-1", { action: "improve", quote: "para" }));
        assert.deepEqual(result, {
          status: "sent",
          projectId,
          threadId: existingId,
          runId: "run-sent",
        });
        const calls = yield* Ref.get(sends);
        assert.equal(calls.length, 1);
        assert.equal(calls[0]?.commandId, "space-ask:req-1");
        assert.equal(calls[0]?.messageId, "space-ask-message:req-1");
        assert.equal(calls[0]?.mode, "queue");
        assert.equal(calls[0]?.createdBy, "user");
        assert.equal(calls[0]?.creationSource, "web");
        assert.equal(calls[0]?.context?.records.length, 1);
        assert.include(calls[0]?.text ?? "", "Improve the writing of the target.");
        assert.include(calls[0]?.text ?? "", 'Target: block para (selected text: "para")');
        assert.equal((yield* comments()).threads.length, 0);
        const listed = (yield* sessions()).items;
        assert.equal(listed.length, 1);
        assert.equal(listed[0]?.threadId, existingId);
        assert.deepEqual(listed[0]?.reasons, ["asked"]);
      }),
    ),
  );

  it.effect("starts a new session with ids derived from the request", () =>
    fixture(() =>
      Effect.gen(function* () {
        const { service, launches } = yield* harness();
        const { ask } = yield* seed();
        const result = yield* service.ask(
          ask("req-2", { target: { kind: "new", projectId }, mode: "message" }),
        );
        const calls = yield* Ref.get(launches);
        assert.equal(calls[0]?.commandId, "space-ask:req-2");
        assert.equal(calls[0]?.messageId, "space-ask-message:req-2");
        assert.equal(calls[0]?.threadId, "space-ask-thread:req-2");
        assert.equal(calls[0]?.title, "Ask about Page");
        assert.equal(calls[0]?.context?.records.length, 1);
        assert.include(calls[0]?.text ?? "", "Answer here in the chat. Do not change the page.");
        assert.equal(result.threadId, "space-ask-thread:req-2");
        assert.equal(result.runId, "run-new");
      }),
    ),
  );

  it.effect("refuses a request id whose derived thread id is too long before any send", () =>
    fixture(() =>
      Effect.gen(function* () {
        const { service, sends, launches } = yield* harness();
        const { ask } = yield* seed();
        const error = yield* Effect.flip(
          service.ask(
            ask("r".repeat(120), { target: { kind: "new", projectId }, mode: "message" }),
          ),
        );
        assert.equal(error._tag, "SpaceLimitExceededError");
        assert.equal((yield* Ref.get(launches)).length, 0);
        assert.equal((yield* Ref.get(sends)).length, 0);
      }),
    ),
  );

  it.effect("replays the stored result for the same request without a second send", () =>
    fixture(() =>
      Effect.gen(function* () {
        const { service, sends } = yield* harness();
        const { ask } = yield* seed();
        const first = yield* service.ask(ask("req-3"));
        const second = yield* service.ask(ask("req-3"));
        assert.deepEqual(second, first);
        assert.equal((yield* Ref.get(sends)).length, 1);
      }),
    ),
  );

  it.effect("drafts a page from a page target and titles the session as a draft", () =>
    fixture(() =>
      Effect.gen(function* () {
        const { service, launches } = yield* harness();
        const { ask } = yield* seed();
        const input = ask("req-4", {
          action: "draft",
          prompt: "A launch checklist",
          target: { kind: "new", projectId },
        });
        const { blockId: _blockId, ...page } = input;
        yield* service.ask(page);
        const calls = yield* Ref.get(launches);
        assert.equal(calls[0]?.title, "Draft Page");
        assert.include(calls[0]?.text ?? "", "This page is new. Write its content");
        assert.include(calls[0]?.text ?? "", "Target: the whole page");
        assert.equal(isAskInput(input), false);
        assert.equal(isAskInput(page), true);
      }),
    ),
  );

  it.effect("refuses archived and missing sessions with the comment reasons", () =>
    fixture(() =>
      Effect.gen(function* () {
        const { ask, sessions } = yield* seed();
        const archived = yield* harness({ archived: true });
        assert.equal(
          reasonOf(yield* archived.service.ask(ask("req-5")).pipe(Effect.flip)),
          "thread_archived",
        );
        const missing = yield* harness({ missing: true });
        assert.equal(
          reasonOf(yield* missing.service.ask(ask("req-6")).pipe(Effect.flip)),
          "thread_not_found",
        );
        assert.equal((yield* sessions()).items.length, 0);
      }),
    ),
  );

  it.effect("refuses a missing block, a missing page and a request reused for another page", () =>
    fixture(() =>
      Effect.gen(function* () {
        const { service } = yield* harness();
        const { booted, ask } = yield* seed();
        const noBlock = yield* service
          .ask(ask("req-7", { blockId: C.SpaceBlockId.make("nope") }))
          .pipe(Effect.flip);
        assert.deepEqual(
          [noBlock._tag, "entity" in noBlock && noBlock.entity],
          ["SpaceNotFoundError", "block"],
        );
        const noPage = yield* service
          .ask(ask("req-8", { pageId: C.SpacePageId.make("nope") }))
          .pipe(Effect.flip);
        assert.deepEqual(
          [noPage._tag, "entity" in noPage && noPage.entity],
          ["SpaceNotFoundError", "page"],
        );
        yield* service.ask(ask("req-9"));
        const other = yield* booted.service.createPage({
          ...booted.common,
          mutationId: "other",
          spaceId: booted.library.defaultSpaceId,
          baseRootOrderRevision: 1,
          title: "Other",
        });
        if (other.status !== "saved") return yield* Effect.die("Expected saved page");
        const { blockId: _blockId, ...wholePage } = ask("req-9", { pageId: other.page.id });
        const reused = yield* service.ask(wholePage).pipe(Effect.flip);
        assert.equal(reused._tag, "SpaceValidationError");
      }),
    ),
  );
});
