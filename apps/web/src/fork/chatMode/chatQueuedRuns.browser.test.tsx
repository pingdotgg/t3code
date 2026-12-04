import { RegistryContext } from "@effect/atom-react";
import type { EnvironmentThreadState } from "@t3tools/client-runtime/state/threads";
import {
  CHAT_THREAD_TAG,
  MessageId,
  NodeId,
  ProviderInstanceId,
  RunId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { AsyncResult, type Atom, AtomRegistry } from "effect/reactivity";
import type { ComponentProps } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

const state = vi.hoisted(() => ({
  threadState: null as unknown as Atom.Writable<AsyncResult.AsyncResult<EnvironmentThreadState>>,
}));

vi.mock(import("../../state/threads"), async (importOriginal) => {
  const { createEnvironmentThreadDetailAtoms, EMPTY_ENVIRONMENT_THREAD_STATE } =
    await import("@t3tools/client-runtime/state/threads");
  const { AsyncResult, Atom } = await import("effect/reactivity");
  const Option = await import("effect/Option");
  const { makeThreadProjectionFixture } = await import("../../test-fixtures");
  state.threadState = Atom.make<AsyncResult.AsyncResult<EnvironmentThreadState>>(
    AsyncResult.success({
      ...EMPTY_ENVIRONMENT_THREAD_STATE,
      data: Option.some(makeThreadProjectionFixture()),
    }),
  ).pipe(Atom.keepAlive);
  return {
    ...(await importOriginal()),
    environmentThreadDetails: createEnvironmentThreadDetailAtoms(() => state.threadState),
  };
});

vi.mock(import("../../state/use-atom-command"), async (importOriginal) => ({
  ...(await importOriginal()),
  useAtomCommand: (() => async () => undefined) as never,
}));

vi.mock(import("../../assets/assetUrls"), async (importOriginal) => ({
  ...(await importOriginal()),
  useAssetUrls: (() => []) as never,
}));

import "~/index.css";
import { EMPTY_ENVIRONMENT_THREAD_STATE } from "@t3tools/client-runtime/state/threads";

import { render as renderUi } from "../../../test/render";
import { QueuedRunsControl } from "../../components/chat/QueuedRunsControl";
import { SharedTooltipProvider } from "../../components/ui/shared-tooltip";
import { makeThreadProjectionFixture } from "../../test-fixtures";

const NOW = DateTime.makeUnsafe("2026-12-04T00:00:00.000Z");
const INSTANCE_ID = ProviderInstanceId.make("codex");
const MODEL = { instanceId: INSTANCE_ID, model: "gpt-5.4" };

function makeProjection(options: {
  readonly tags: ReadonlyArray<string>;
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly messages: ReadonlyArray<OrchestrationV2ConversationMessage>;
}): OrchestrationV2ThreadProjection {
  const base = makeThreadProjectionFixture();
  return {
    ...base,
    thread: {
      ...base.thread,
      tags: [...options.tags],
    },
    runs: [...options.runs],
    messages: [...options.messages],
  };
}

function makeRun(
  threadId: OrchestrationV2ThreadProjection["thread"]["id"],
  id: string,
  ordinal: number,
  userMessageId: string,
  status: OrchestrationV2Run["status"] = "queued",
): OrchestrationV2Run {
  return {
    id: RunId.make(id),
    threadId,
    ordinal,
    providerInstanceId: INSTANCE_ID,
    modelSelection: MODEL,
    providerThreadId: null,
    userMessageId: MessageId.make(userMessageId),
    rootNodeId: NodeId.make(`node:${id}`),
    activeAttemptId: null,
    status,
    queuePosition: status === "queued" ? ordinal : null,
    requestedAt: NOW,
    startedAt: status === "running" ? NOW : null,
    completedAt: null,
    checkpointId: null,
    contextHandoffId: null,
  };
}

function makeMessage(
  threadId: OrchestrationV2ThreadProjection["thread"]["id"],
  id: string,
  runId: string,
  text: string,
): OrchestrationV2ConversationMessage {
  return {
    id: MessageId.make(id),
    threadId,
    runId: RunId.make(runId),
    nodeId: NodeId.make(`node:${runId}`),
    role: "user",
    createdBy: "user",
    creationSource: "web",
    text,
    attachments: [],
    streaming: false,
    createdAt: NOW,
    updatedAt: NOW,
  };
}

const baseProps = {
  environmentId: "environment:test" as never,
  optimisticMessages: [],
  threadId: "thread-test" as never,
  editingRunId: null,
  editBlockedReason: null,
  onEditQueuedRun: () => undefined,
  onCancelEdit: () => undefined,
  timestampFormat: "locale",
  onOpenThread: () => undefined,
  onImageExpand: () => undefined,
} satisfies ComponentProps<typeof QueuedRunsControl>;

it("hides server-filtered internal queued runs in Chat mode without hiding human queued messages", async () => {
  const registry = AtomRegistry.make();
  const base = makeThreadProjectionFixture();
  const threadId = base.thread.id;

  const setProjection = (projection: OrchestrationV2ThreadProjection) => {
    registry.set(
      state.threadState,
      AsyncResult.success({ ...EMPTY_ENVIRONMENT_THREAD_STATE, data: Option.some(projection) }),
    );
  };

  setProjection(
    makeProjection({
      tags: [CHAT_THREAD_TAG],
      runs: [
        makeRun(threadId, "run:active", 1, "msg:active", "running"),
        makeRun(threadId, "run:pr-watch", 2, "msg:pr-watch", "queued"),
      ],
      messages: [makeMessage(threadId, "msg:active", "run:active", "Watch PR checks")],
    }),
  );

  await using screen = await renderUi(
    <RegistryContext.Provider value={registry}>
      <SharedTooltipProvider>
        <QueuedRunsControl {...baseProps} threadId={threadId} />
      </SharedTooltipProvider>
    </RegistryContext.Provider>,
  );

  expect(screen.container.querySelector("[data-thread-queue]")).toBeNull();
  expect(page.getByText("Queued message", { exact: true }).query()).toBeNull();

  // Adding a real human queued message renders only that message and still hides the internal run.
  setProjection(
    makeProjection({
      tags: [CHAT_THREAD_TAG],
      runs: [
        makeRun(threadId, "run:active", 1, "msg:active", "running"),
        makeRun(threadId, "run:pr-watch", 2, "msg:pr-watch", "queued"),
        makeRun(threadId, "run:human", 3, "msg:human", "queued"),
      ],
      messages: [
        makeMessage(threadId, "msg:active", "run:active", "Watch PR checks"),
        makeMessage(threadId, "msg:human", "run:human", "Check the failing test"),
      ],
    }),
  );

  await expect.element(page.getByText("Check the failing test", { exact: true })).toBeVisible();
  expect(page.getByText("Queued message", { exact: true }).query()).toBeNull();

  // Classic threads keep the fallback when a queued run arrives before its message.
  setProjection(
    makeProjection({
      tags: [],
      runs: [
        makeRun(threadId, "run:active", 1, "msg:active", "running"),
        makeRun(threadId, "run:classic-pending", 2, "msg:classic-pending", "queued"),
      ],
      messages: [makeMessage(threadId, "msg:active", "run:active", "Classic turn")],
    }),
  );

  await expect.element(page.getByText("Queued message", { exact: true })).toBeVisible();
  registry.dispose();
});
