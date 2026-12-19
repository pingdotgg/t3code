import { CONTINUE_PROMPT_TEXT } from "@t3tools/client-runtime/state/thread-execution";
import { EnvironmentId, ProviderInstanceId, RunId, ThreadId } from "@t3tools/contracts";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import { AsyncResult } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  startedTurn: null as ReturnType<typeof deferred<unknown>> | null,
  commands: [] as Array<unknown>,
  nextResults: [] as Array<AtomCommandResult<void, unknown>>,
}));

vi.mock(import("../../state/use-orchestration-command"), async (importOriginal) => ({
  ...(await importOriginal()),
  useOrchestrationCommand: (() => async (value: { readonly input: unknown }) => {
    state.commands.push(value.input);
    state.startedTurn?.resolve(value.input);
    return state.nextResults.shift() ?? AsyncResult.success(undefined);
  }) as never,
}));

import { render } from "../../../test/render";
import type { ComposerHandleRef } from "../../composerHandleContext";
import { useComposerResume } from "./useComposerResume";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

function setup() {
  const startedTurn = deferred<unknown>();
  state.startedTurn = startedTurn;
  state.commands = [];
  state.nextResults = [];
  return { startedTurn };
}

const threadA = ThreadId.make("thread:a");
const threadAModel = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.5" };
const threadBModel = { instanceId: ProviderInstanceId.make("claudeAgent"), model: "claude-opus" };

function composerShowing(selectedModelSelection: typeof threadAModel) {
  return { getSendContext: () => ({ selectedModelSelection }) } as never;
}

function ResumeButton(props: {
  readonly composerRef: ComposerHandleRef;
  readonly persistSettings: () => Promise<AtomCommandResult<void, unknown>>;
  readonly resumableRunId?: RunId | null;
  readonly hasExecutedRun?: boolean;
  readonly hasHeldQueuedRuns?: boolean;
  readonly clearUsageLimitsFor?: (key: string) => void;
}) {
  const { onResume } = useComposerResume({
    environmentId: EnvironmentId.make("environment:test"),
    routeThreadKey: "environment:test:thread:a",
    currentRouteThreadKeyRef: { current: "environment:test:thread:a" },
    activeThread: { id: threadA } as never,
    resumableRunId:
      props.resumableRunId === undefined ? RunId.make("run:interrupted") : props.resumableRunId,
    hasExecutedRun: props.hasExecutedRun ?? true,
    hasHeldQueuedRuns: props.hasHeldQueuedRuns ?? false,
    canResume: true,
    isSendBusy: false,
    isRevertingCheckpoint: false,
    threadDetailLoading: false,
    activeEnvironmentUnavailable: false,
    runtimeMode: "full-access",
    localCheckoutBranchMismatch: null,
    composerRef: props.composerRef,
    persistThreadSettingsForNextTurn: props.persistSettings,
    clearUsageLimitsFor: props.clearUsageLimitsFor ?? (() => undefined),
    scrollToEnd: () => undefined,
    setThreadError: () => undefined,
  });
  return (
    <button type="button" onClick={() => void onResume()}>
      Resume
    </button>
  );
}

it("continues on the resumed thread's model after the composer moves to another thread", async () => {
  const { startedTurn } = setup();
  const settingsPersisted = deferred<AtomCommandResult<void, unknown>>();
  // ChatView keeps one composer across thread routes, so its ref follows navigation.
  const composerRef: ComposerHandleRef = { current: composerShowing(threadAModel) };
  await using screen = await render(
    <ResumeButton composerRef={composerRef} persistSettings={() => settingsPersisted.promise} />,
  );

  await screen.getByRole("button", { name: "Resume" }).click();
  composerRef.current = composerShowing(threadBModel);
  settingsPersisted.resolve(AsyncResult.success(undefined));

  expect(await startedTurn.promise).toMatchObject({
    threadId: threadA,
    manualContinuationOfRunId: "run:interrupted",
    modelSelection: threadAModel,
    message: { text: "" },
  });
});

it("sends the continue prompt with current modelSelection and releases held queue on non-native continuation", async () => {
  setup();
  const clearUsageLimitsFor = vi.fn();
  const composerRef: ComposerHandleRef = { current: composerShowing(threadBModel) };
  await using screen = await render(
    <ResumeButton
      composerRef={composerRef}
      persistSettings={async () => AsyncResult.success(undefined)}
      resumableRunId={null}
      hasExecutedRun
      hasHeldQueuedRuns
      clearUsageLimitsFor={clearUsageLimitsFor}
    />,
  );

  await screen.getByRole("button", { name: "Resume" }).click();

  await vi.waitFor(() => expect(state.commands).toHaveLength(2));
  expect(state.commands[0]).toMatchObject({
    threadId: threadA,
    modelSelection: threadBModel,
    dispatchMode: "start",
    runtimeMode: "full-access",
    message: {
      role: "user",
      text: CONTINUE_PROMPT_TEXT,
      attachments: [],
    },
  });
  expect(state.commands[0]).not.toHaveProperty("manualContinuationOfRunId");
  expect(state.commands[1]).toEqual({ threadId: threadA });
  expect(clearUsageLimitsFor).toHaveBeenCalledWith("environment:test:thread:a");
});

it("releases only the held queue when no executed run exists", async () => {
  setup();
  const composerRef: ComposerHandleRef = { current: composerShowing(threadAModel) };
  const persistSettings = vi.fn(async () => AsyncResult.success(undefined));
  await using screen = await render(
    <ResumeButton
      composerRef={composerRef}
      persistSettings={persistSettings}
      resumableRunId={null}
      hasExecutedRun={false}
      hasHeldQueuedRuns
    />,
  );

  await screen.getByRole("button", { name: "Resume" }).click();

  await vi.waitFor(() => expect(state.commands).toEqual([{ threadId: threadA }]));
  expect(persistSettings).not.toHaveBeenCalled();
});

it("does not release the held queue when the fallback continue turn fails", async () => {
  setup();
  state.nextResults.push(AsyncResult.fail(new Error("boom")));
  const composerRef: ComposerHandleRef = { current: composerShowing(threadAModel) };
  await using screen = await render(
    <ResumeButton
      composerRef={composerRef}
      persistSettings={async () => AsyncResult.success(undefined)}
      resumableRunId={null}
      hasExecutedRun
      hasHeldQueuedRuns
    />,
  );

  await screen.getByRole("button", { name: "Resume" }).click();

  await vi.waitFor(() => expect(state.commands).toHaveLength(1));
  expect(state.commands[0]).toMatchObject({
    threadId: threadA,
    message: { text: CONTINUE_PROMPT_TEXT },
  });
});
