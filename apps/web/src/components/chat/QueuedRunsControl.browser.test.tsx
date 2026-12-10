import { RegistryContext } from "@effect/atom-react";
import type { EnvironmentThreadState } from "@t3tools/client-runtime/state/threads";
import { MessageId, RunId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, type Atom, AtomRegistry } from "effect/reactivity";
import { createRef, Profiler, type ComponentProps } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

const state = vi.hoisted(() => ({
  threadState: null as unknown as Atom.Writable<AsyncResult.AsyncResult<EnvironmentThreadState>>,
  workflow: null as unknown,
  commandResult: undefined as unknown,
  commandCalls: 0,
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
  useEnvironment: ((environmentId: string | null) =>
    environmentId === "environment:linked" ? { environmentId } : null) as never,
}));

vi.mock(import("../../state/query"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironmentQuery: (() => ({
    data: { tasks: [{ id: "task:webhook", title: "PR dispatcher" }] },
  })) as never,
}));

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
  useAtomCommand: (() => async () => {
    state.commandCalls += 1;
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
  state.commandResult = undefined;
  state.commandCalls = 0;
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
  const moveDown = page.getByRole("button", { name: "Move down" });
  await expect.element(moveDown).toBeEnabled();
  await screen.rerender(<QueuedRunsControl {...baseProps} canOperateThread={false} />);
  await expect.element(moveDown).not.toBeInTheDocument();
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

it("folds long queued messages into a compact preview and toggles expansion", async () => {
  setup();
  const text = Array.from({ length: 12 }, (_, index) => `Review item ${index + 1}`).join("\n");
  state.workflow = {
    activeRun: null,
    canPromoteToSteer: true,
    queuedRuns: Array.from({ length: 3 }, (_, index) => ({
      run: {
        id: RunId.make(`run:${index}`),
        userMessageId: MessageId.make(`message:${index}`),
      },
      text,
      attachments: [],
    })),
  };
  await using screen = await renderQueue();

  const queue = document.querySelector<HTMLElement>("[data-thread-queue-list]")!;
  const remPx = Number.parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
  await vi.waitFor(() => {
    const bodies = [...queue.querySelectorAll<HTMLElement>("[data-user-message-body]")];
    expect(bodies).toHaveLength(3);
    for (const body of bodies) {
      expect(body.clientHeight).toBeGreaterThan(0);
      expect(body.clientHeight).toBeLessThanOrEqual(1.5 * remPx);
      expect(body.scrollHeight).toBeGreaterThanOrEqual(body.clientHeight * 2);
    }
    expect(queue.clientHeight).toBeLessThan(22 * remPx);
    expect(queue.scrollHeight).toBe(queue.clientHeight);
    expect(
      [...queue.querySelectorAll("button")].filter(
        (button) => button.textContent?.trim() === "Show full message",
      ),
    ).toHaveLength(3);
  });

  await expect
    .element(page.getByRole("button", { name: "Send now", exact: true }).first())
    .toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "Edit queued message", exact: true }).first())
    .toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "Remove queued message", exact: true }).first())
    .toBeVisible();

  const expand = screen.getByRole("button", { name: "Show full message", exact: true }).first();
  await expect.element(expand).toHaveAttribute("aria-expanded", "false");
  const body = document.getElementById(expand.element().getAttribute("aria-controls")!)!;
  const foldedHeight = body.clientHeight;

  await expand.click();
  const collapse = screen.getByRole("button", { name: "Show less", exact: true });
  await expect.element(collapse).toHaveAttribute("aria-expanded", "true");
  expect(body.clientHeight).toBe(body.scrollHeight);

  collapse.element().focus();
  await userEvent.keyboard("{Enter}");
  await expect.element(expand).toHaveAttribute("aria-expanded", "false");
  expect(body.clientHeight).toBe(foldedHeight);
});

it("keeps a pending message expanded after the server acknowledges it", async () => {
  setup();
  const text = Array.from({ length: 60 }, (_, index) => `Review item ${index + 1}`).join("\n");
  const messageId = MessageId.make("message:pending");
  const optimisticMessages = [
    { id: messageId, inputIntent: "queued_turn" as const, text, attachments: [] },
  ];
  state.workflow = { activeRun: null, queuedRuns: [] };
  await using screen = await renderQueue({ optimisticMessages });

  await screen.getByRole("button", { name: "Show full message", exact: true }).click();
  await expect
    .element(screen.getByRole("button", { name: "Show less", exact: true }))
    .toHaveAttribute("aria-expanded", "true");

  state.workflow = {
    activeRun: null,
    queuedRuns: [
      {
        run: { id: RunId.make("run:queued"), userMessageId: messageId },
        text,
        attachments: [],
      },
    ],
  };
  await screen.rerender(
    <QueuedRunsControl {...baseProps} optimisticMessages={optimisticMessages} />,
  );
  expect(document.querySelectorAll("[data-user-message-body]")).toHaveLength(1);
  await expect
    .element(screen.getByRole("button", { name: "Show less", exact: true }))
    .toHaveAttribute("aria-expanded", "true");

  await screen.rerender(<QueuedRunsControl {...baseProps} optimisticMessages={[]} />);
  await expect
    .element(screen.getByRole("button", { name: "Show less", exact: true }))
    .toHaveAttribute("aria-expanded", "true");
});
