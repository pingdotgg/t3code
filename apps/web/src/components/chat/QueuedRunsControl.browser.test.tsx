import { RegistryContext } from "@effect/atom-react";
import type { EnvironmentThreadState } from "@t3tools/client-runtime/state/threads";
import { RunId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { createRef, Profiler, type ComponentProps } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

const state = vi.hoisted(() => ({
  threadState: null as unknown as Atom.Writable<AsyncResult.AsyncResult<EnvironmentThreadState>>,
  workflow: null as unknown,
  commandResult: { _tag: "Success", value: undefined } as unknown,
  commandCalls: 0,
  dispatched: [] as Array<unknown>,
}));

vi.mock(import("@t3tools/client-runtime/state/thread-workflows"), async (importOriginal) => ({
  ...(await importOriginal()),
  deriveThreadQueueWorkflowState: (() => state.workflow) as never,
}));

vi.mock(import("../../state/entities"), async (importOriginal) => ({
  ...(await importOriginal()),
  // The linked environment is connected, but its thread is not in the loaded shell.
  useQuietThreadShell: ((target: { readonly environmentId: string } | null) =>
    target === null || target.environmentId === "environment:linked"
      ? null
      : { title: "Release lead" }) as never,
}));

vi.mock(import("../../state/environments"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironmentLabel: ((environmentId: string | null) =>
    environmentId === "environment:linked" ? "Linked" : null) as never,
}));

vi.mock(import("../../state/query"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironmentQuery: (() => ({
    data: { tasks: [{ id: "task:webhook", title: "PR dispatcher" }] },
  })) as never,
}));

// Model mention chips read the environment's provider models from its server config.
vi.mock(import("../../state/server"), async (importOriginal) => {
  const actual = await importOriginal();
  const { Atom } = await import("effect/reactivity");
  const config = Atom.make({
    environment: { platform: { os: "linux" }, capabilities: {} },
    availableEditors: [],
    settings: { providerInstances: {} },
    providers: [
      {
        instanceId: "codex",
        driver: "codex",
        displayName: "Codex",
        models: [{ slug: "gpt-6.1", name: "GPT-6.1", isCustom: false, capabilities: {} }],
      },
    ],
  });
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      configValueAtom: (() => config) as never,
    },
  };
});

// The thread detail atoms are real, fed by one state atom the test writes.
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
  useAtomCommand: (() => async (payload: unknown) => {
    state.commandCalls += 1;
    state.dispatched.push(payload);
    return state.commandResult;
  }) as never,
}));

vi.mock(import("../../assets/assetUrls"), async (importOriginal) => ({
  ...(await importOriginal()),
  useAssetUrls: ((_environmentId: never, resources: ReadonlyArray<{ attachmentId: string }>) =>
    resources.map((resource) => `https://assets.test/${resource.attachmentId}`)) as never,
}));

import "~/index.css";
import { EMPTY_ENVIRONMENT_THREAD_STATE } from "@t3tools/client-runtime/state/threads";

import { act, render as renderUi } from "../../../test/render";
import { makeStreamingTimelineFixture, makeThreadProjectionFixture } from "../../test-fixtures";
import { QueuedRunsControl, type QueuedRunsControlHandle } from "./QueuedRunsControl";

function setup() {
  state.workflow = null;
  state.commandResult = { _tag: "Success", value: undefined };
  state.commandCalls = 0;
  state.dispatched = [];
}

const baseProps = {
  canOperateThread: true,
  environmentId: "environment:test" as never,
  optimisticMessages: [],
  threadId: "thread:test" as never,
  editingRunId: null,
  editBlockedReason: null,
  onEditQueuedRun: () => undefined,
  onCancelEdit: () => undefined,
  timestampFormat: "locale",
  onOpenThread: () => undefined,
  onImageExpand: () => undefined,
} satisfies ComponentProps<typeof QueuedRunsControl>;

async function renderQueue(props: Partial<ComponentProps<typeof QueuedRunsControl>> = {}) {
  return renderUi(<QueuedRunsControl {...baseProps} {...props} />);
}

it("does not re-render while assistant text streams into the thread", async () => {
  setup();
  state.workflow = {
    activeRun: { id: "run:active" },
    canPromoteToSteer: true,
    queuedRuns: [
      {
        run: { id: "run:queued", userMessageId: "message:queued" },
        text: "Run the tests next",
        attachments: [],
      },
    ],
  };
  const base = makeThreadProjectionFixture();
  // Each delta replaces only the streaming reply; every other item keeps its identity.
  const timeline = makeStreamingTimelineFixture().visibleTurnItems;
  const thread = (text: string, done = false) => {
    const items = timeline.map((entry) =>
      entry.item.type === "assistant_message" && entry.item.streaming
        ? {
            ...entry,
            item: done
              ? { ...entry.item, text, streaming: false, status: "completed" as const }
              : { ...entry.item, text },
          }
        : entry,
    );
    return AsyncResult.success<EnvironmentThreadState>({
      ...EMPTY_ENVIRONMENT_THREAD_STATE,
      data: Option.some({
        ...base,
        turnItems: items.map(({ item }) => item),
        visibleTurnItems: items,
      }),
    });
  };
  const registry = AtomRegistry.make();
  await using stack = new AsyncDisposableStack();
  stack.defer(() => registry.dispose());
  registry.set(state.threadState, thread("Hel"));
  let renders = 0;
  await using _screen = await renderUi(
    <RegistryContext.Provider value={registry}>
      <Profiler id="queue" onRender={() => (renders += 1)}>
        <QueuedRunsControl {...baseProps} />
      </Profiler>
    </RegistryContext.Provider>,
  );
  await expect.element(page.getByText("Run the tests next", { exact: true })).toBeVisible();
  const settled = renders;

  await act(() => registry.set(state.threadState, thread("Hello")));
  await act(() => registry.set(state.threadState, thread("Hello there")));
  expect(renders).toBe(settled);

  await act(() => registry.set(state.threadState, thread("Hello there", true)));
  expect(renders).toBeGreaterThan(settled);
});

it("keeps the send shortcut without sending while editing the first queued message", async () => {
  setup();
  const firstRunId = RunId.make("run:first");
  const secondRunId = RunId.make("run:second");
  state.workflow = {
    activeRun: { id: "run:active" },
    canPromoteToSteer: true,
    queuedRuns: [
      {
        run: { id: firstRunId, userMessageId: "message:first" },
        text: "First follow up",
        attachments: [],
        stopBlocksPromotion: false,
      },
      {
        run: { id: secondRunId, userMessageId: "message:second" },
        text: "Second follow up",
        attachments: [],
        stopBlocksPromotion: false,
      },
    ],
  };
  const ref = createRef<QueuedRunsControlHandle>();
  await using screen = await renderQueue({ ref, editingRunId: firstRunId });

  await expect.element(page.getByText("First follow up", { exact: true })).toBeVisible();
  expect(ref.current?.steerNext(false)).toBe(true);
  expect(state.commandCalls).toBe(0);

  await screen.rerender(<QueuedRunsControl {...baseProps} ref={ref} editingRunId={secondRunId} />);
  await act(async () => {
    expect(ref.current?.steerNext(false)).toBe(true);
  });
  expect(state.commandCalls).toBe(1);
  const reorderHandle = page.getByRole("button", { name: "Reorder queued message" }).first();
  await expect.element(reorderHandle).toBeEnabled();
  await expect.element(page.getByRole("button", { name: "Move up" })).not.toBeInTheDocument();
  await expect.element(page.getByRole("button", { name: "Move down" })).not.toBeInTheDocument();
  await screen.rerender(<QueuedRunsControl {...baseProps} canOperateThread={false} />);
  await expect.element(reorderHandle).not.toBeInTheDocument();
});

it("shows a queued code fragment with its first line's indentation", async () => {
  setup();
  const fragment = "  retries: 3\n  timeout: 30";
  state.workflow = {
    activeRun: { id: "run:active" },
    canPromoteToSteer: false,
    queuedRuns: [
      {
        run: { id: RunId.make("run:indented"), userMessageId: "message:indented" },
        text: fragment,
        attachments: [],
        stopBlocksPromotion: false,
      },
    ],
  };
  await using _screen = await renderQueue();

  const bubble = page.getByText("retries: 3", { exact: false });
  await expect.element(bubble).toBeVisible();
  expect(bubble.element().textContent).toBe(fragment);
});

it("shows model mentions in a queued message as chips", async () => {
  setup();
  state.workflow = {
    activeRun: { id: "run:active" },
    canPromoteToSteer: false,
    queuedRuns: [
      {
        run: { id: RunId.make("run:mention"), userMessageId: "message:mention" },
        text: "Compare with model:codex/gpt-6.1 next",
        attachments: [],
        stopBlocksPromotion: false,
      },
    ],
  };
  await using _screen = await renderQueue();

  await expect
    .element(page.getByRole("button", { name: "Model GPT-6.1. Show details" }))
    .toBeVisible();
  await expect
    .element(page.getByText("model:codex/gpt-6.1", { exact: false }))
    .not.toBeInTheDocument();
});

it("merges a queued message with the next one and exposes a copy button", async () => {
  setup();
  state.workflow = {
    activeRun: { id: "run:active" },
    canPromoteToSteer: true,
    queuedRuns: [
      {
        run: { id: RunId.make("run:first"), userMessageId: "message:first" },
        text: "First follow up",
        attachments: [],
        stopBlocksPromotion: false,
      },
      {
        run: { id: RunId.make("run:second"), userMessageId: "message:second" },
        text: "Second follow up",
        attachments: [],
        stopBlocksPromotion: false,
      },
    ],
  };
  await using _screen = await renderQueue();

  await userEvent.hover(page.getByText("First follow up", { exact: true }));
  await expect.element(page.getByRole("button", { name: "Copy message" }).first()).toBeVisible();
  const mergeButton = page.getByRole("button", { name: "Merge" });
  await expect.element(mergeButton).toBeVisible();
  await userEvent.click(mergeButton);
  expect(state.dispatched).toContainEqual({
    environmentId: "environment:test",
    input: {
      threadId: "thread:test",
      targetRunId: "run:first",
      sourceRunId: "run:second",
    },
  });
});

it("moves image attachments with their queued run and accepts later remote reorders", async () => {
  setup();
  let order = ["first", "second", "third"];
  const buildWorkflow = () => ({
    activeRun: { id: "run:active" },
    canPromoteToSteer: true,
    queuedRuns: order.map((id) => ({
      run: { id: RunId.make(`run:${id}`), userMessageId: `message:${id}` },
      text: id === "first" ? "" : `${id} queued prompt`,
      attachments: (id === "first" ? ["a", "b"] : [id]).map((name) => ({
        type: "image",
        id: name,
        name: name + ".png",
        mimeType: "image/png",
        sizeBytes: 100,
      })),
      stopBlocksPromotion: false,
    })),
  });
  state.workflow = buildWorkflow();
  const ui = () => (
    <div style={{ height: 600, overflowY: "auto" }}>
      <QueuedRunsControl {...baseProps} onEditQueuedRun={() => undefined} />
    </div>
  );
  await using screen = await renderUi(ui());
  const queue = screen.container.querySelector('[data-thread-queue="true"]')!;
  const handles = queue.querySelectorAll<HTMLElement>(
    'button[aria-label="Reorder queued message"]',
  );
  const firstRect = handles[0]!.getBoundingClientRect();
  const lastRect = handles[2]!.getBoundingClientRect();
  const x = firstRect.left + firstRect.width / 2;
  const startY = firstRect.top + firstRect.height / 2;
  const endY = lastRect.top + lastRect.height / 2;
  const pointer = (target: EventTarget, type: string, y: number) =>
    target.dispatchEvent(
      new PointerEvent(type, {
        bubbles: true,
        cancelable: true,
        composed: true,
        pointerId: 1,
        pointerType: "mouse",
        isPrimary: true,
        button: 0,
        buttons: type === "pointerup" ? 0 : 1,
        clientX: x,
        clientY: y,
      }),
    );

  await act(async () => {
    pointer(handles[0]!, "pointerdown", startY);
  });
  for (let step = 1; step <= 12; step += 1) {
    await act(async () => {
      pointer(document, "pointermove", startY + ((endY - startY) * step) / 12);
    });
  }
  await act(async () => {
    pointer(document, "pointerup", endY);
  });

  expect(state.dispatched).toContainEqual({
    environmentId: "environment:test",
    input: {
      threadId: "thread:test",
      runId: "run:first",
      beforeRunId: null,
    },
  });

  const images = () => Array.from(queue.querySelectorAll("img"), (img) => img.alt);
  expect(images()).toEqual(["second.png", "third.png", "a.png", "b.png"]);
  order = ["second", "third", "first"];
  state.workflow = buildWorkflow();
  await screen.rerender(ui());
  expect(images()).toEqual(["second.png", "third.png", "a.png", "b.png"]);
  order = ["third", "first", "second"];
  state.workflow = buildWorkflow();
  await screen.rerender(ui());
  expect(images()).toEqual(["third.png", "a.png", "b.png", "second.png"]);
});

it("keeps bubble keyboard editing separate from drag and gives folded messages an Edit button", async () => {
  setup();
  const edited: Array<string> = [];
  state.workflow = {
    activeRun: { id: "run:active" },
    canPromoteToSteer: false,
    queuedRuns: [
      {
        run: { id: RunId.make("run:first"), userMessageId: "message:first" },
        text: "First editable prompt",
        attachments: [],
        stopBlocksPromotion: false,
      },
      {
        run: { id: RunId.make("run:folded"), userMessageId: "message:folded" },
        text: "Run scheduled triage",
        attachments: [],
        stopBlocksPromotion: false,
        message: {
          id: "message:folded",
          role: "user",
          text: "Run scheduled triage",
          scheduledTaskId: "task:webhook",
          createdAt: DateTime.makeUnsafe("2026-12-29T12:00:00Z"),
        },
      },
    ],
  };
  await using screen = await renderQueue({
    onEditQueuedRun: ({ runId }) => edited.push(runId),
  });

  const editableBubble = page.getByRole("button", { name: "Edit queued message" }).element();
  editableBubble.focus();
  await userEvent.keyboard("{Enter}");
  expect(edited).toEqual(["run:first"]);
  await userEvent.keyboard("{ArrowDown}{Enter}");
  expect(edited).toEqual(["run:first", "run:first"]);
  expect(state.dispatched).toEqual([]);

  const foldedRow = screen.container.querySelectorAll('[data-thread-queue="true"] li')[1]!;
  const foldedEditButton = foldedRow.querySelector<HTMLButtonElement>(
    'button[aria-label="Edit in the composer"]',
  );
  expect(foldedEditButton).not.toBeNull();
  foldedEditButton!.focus();
  await userEvent.keyboard("{Enter}");
  expect(edited).toEqual(["run:first", "run:first", "run:folded"]);
});
