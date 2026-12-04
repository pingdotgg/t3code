import { RegistryContext } from "@effect/atom-react";
import {
  EnvironmentId,
  MessageId,
  ThreadId,
  type DispatchPair,
  type DispatchPairNote,
  type DispatchPairSeat,
  type DispatchPairSnapshot,
} from "@t3tools/contracts";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { Profiler } from "react";
import { expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { act, fakeTimers, render } from "../../../../test/render";
import { SharedTooltipProvider } from "../../ui/shared-tooltip";
import { UserMessageRow } from "../TimelineUserMessageRow";
import { TimelineRowCtx, type TimelineRowSharedState } from "../timelineRowContext";

const state = vi.hoisted(() => ({ snapshotAtom: undefined as unknown }));
vi.mock("@t3tools/client-runtime/state/dispatch-pair", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@t3tools/client-runtime/state/dispatch-pair")>()),
  createDispatchPairEnvironmentAtoms: () => ({ snapshot: () => state.snapshotAtom }),
}));

type SnapshotResult = AsyncResult.AsyncResult<DispatchPairSnapshot, unknown>;
const snapshotAtom = Atom.make<SnapshotResult>(AsyncResult.initial(true));
state.snapshotAtom = snapshotAtom;

const environmentId = EnvironmentId.make("local");
const planner = ThreadId.make("planner-chat");
const driver = ThreadId.make("thread:dp-pair:notes-ux:driver");
const supervisor = ThreadId.make("thread:dp-pair:notes-ux:supervisor");
const noteBody = "Quarantine attach.e2e.ts and move on; do not spend a third run on it.";
const messageId = MessageId.make("supervisor-note-1");

function seat(role: DispatchPairSeat["role"], threadId: ThreadId): DispatchPairSeat {
  return { role, threadId, model: "opus", status: "active", since: null, step: "", spendUsd: 0 };
}

function note(stage: DispatchPairNote["stage"], id: MessageId = messageId): DispatchPairNote {
  return {
    intentId: `intent-${stage}`,
    to: "driver",
    threadId: driver,
    messageId: id,
    from: "supervisor",
    kind: "deliver",
    body: noteBody,
    stage,
    at: "2026-12-04T09:00:00.000Z",
  };
}

function snapshot(
  notes: ReadonlyArray<DispatchPairNote>,
  moved: { readonly updatedAt: string; readonly totalUsd: number } = {
    updatedAt: "2026-12-04T09:00:00.000Z",
    totalUsd: 10,
  },
): DispatchPairSnapshot {
  const pair = {
    updatedAt: moved.updatedAt,
    spend: { totalUsd: moved.totalUsd },
    initiative: "notes-ux",
    title: "Notes UX",
    environmentId,
    parentThreadId: planner,
    lifecycle: "running",
    seats: [seat("driver", driver), seat("supervisor", supervisor)],
    notes,
  } as unknown as DispatchPair;
  return { status: "ready", detail: "", pairs: [pair] };
}

const ready = (notes: ReadonlyArray<DispatchPairNote>, moved?: Parameters<typeof snapshot>[1]) =>
  AsyncResult.success(snapshot(notes, moved)) as SnapshotResult;

const onOpenThread = vi.fn();
const shared = {
  activeThreadEnvironmentId: environmentId,
  resolvedTheme: "light",
  timestampFormat: "24-hour",
  skills: [],
  onFileOpen: () => {},
  onImageExpand: () => {},
  onOpenThread,
} as unknown as Partial<TimelineRowSharedState>;

function row(senderThreadId: ThreadId, id: MessageId = messageId, attachments: unknown[] = []) {
  return {
    kind: "message",
    id: "row",
    createdAt: "2026-12-04T09:00:00.000Z",
    showAssistantMeta: false,
    showAssistantCopyButton: false,
    assistantCopyStreaming: false,
    message: {
      id,
      role: "user",
      text: noteBody,
      attachments,
      runId: null,
      streaming: false,
      createdAt: "2026-12-04T09:00:00.000Z",
      updatedAt: "2026-12-04T09:00:00.000Z",
      createdBy: "agent",
      senderThreadId,
    },
  } as unknown as Parameters<typeof UserMessageRow>[0]["row"];
}

function Row(props: {
  readonly sender: ThreadId;
  readonly viewing?: ThreadId;
  readonly attachments?: unknown[];
}) {
  return (
    <TimelineRowCtx
      value={
        {
          ...shared,
          threadRef: { environmentId, threadId: props.viewing ?? driver },
        } as TimelineRowSharedState
      }
    >
      <SharedTooltipProvider>
        <UserMessageRow row={row(props.sender, messageId, props.attachments)} />
      </SharedTooltipProvider>
    </TimelineRowCtx>
  );
}

function withSnapshot(initial: SnapshotResult) {
  const registry = AtomRegistry.make({ initialValues: [[snapshotAtom, initial]] });
  const mount = (ui: React.ReactNode) => (
    <RegistryContext.Provider value={registry}>{ui}</RegistryContext.Provider>
  );
  return { registry, mount };
}

const statusText = (container: HTMLElement) =>
  container.querySelector("[data-supervisor-note-state]")?.textContent ?? null;
const isFolded = (container: HTMLElement) => container.querySelector("[aria-expanded]") !== null;

it.each([
  ["steering", "Steer · waiting to be read"],
  ["queued", "Queued · waiting to be read"],
  ["accepted", "Read"],
  ["sending", "Sending"],
] as const)("shows a %s supervisor note in full with %s", async (stage, expected) => {
  onOpenThread.mockClear();
  const { mount } = withSnapshot(ready([note(stage)]));
  await using screen = await render(mount(<Row sender={supervisor} />));

  expect(statusText(screen.container)).toBe(expected);
  expect(screen.container.textContent).toContain(noteBody);
  expect(isFolded(screen.container)).toBe(false);
  expect(screen.container.querySelector("[data-user-message-bubble]")).toHaveClass("bg-message");

  await act(() =>
    (
      screen.getByRole("button", { name: "Supervisor", exact: true }).element() as HTMLElement
    ).click(),
  );
  expect(onOpenThread).toHaveBeenCalledExactlyOnceWith(supervisor);
});

it("names the supervisor, not the person, as the author of a note that carries an image", async () => {
  const { mount } = withSnapshot(ready([note("accepted")]));
  const image = {
    type: "image",
    id: "note-image",
    name: "failure.png",
    mimeType: "image/png",
    sizeBytes: 10,
  };
  await using screen = await render(mount(<Row sender={supervisor} attachments={[image]} />));

  const headings = [...screen.container.querySelectorAll("h3")].map(
    (heading) => heading.textContent,
  );
  expect(headings).toEqual(["Supervisor"]);
});

it("shows Not delivered in the warning tone and no other stage in it", async () => {
  const { registry, mount } = withSnapshot(ready([note("failed")]));
  await using screen = await render(mount(<Row sender={supervisor} />));
  const failed = screen.container.querySelector("[data-supervisor-note-state]");
  expect(failed?.textContent).toBe("Not delivered");
  expect(failed).toHaveClass("text-warning-foreground");

  await act(() => registry.set(snapshotAtom, ready([note("accepted")])));
  const read = screen.container.querySelector("[data-supervisor-note-state]");
  expect(read?.textContent).toBe("Read");
  expect(read).not.toHaveClass("text-warning-foreground");
});

it("replaces Sending in place when the next snapshot carries the stage", async () => {
  const { registry, mount } = withSnapshot(ready([note("sending")]));
  await using screen = await render(mount(<Row sender={supervisor} />));
  expect(statusText(screen.container)).toBe("Sending");

  await act(() => registry.set(snapshotAtom, ready([note("steering")])));
  expect(statusText(screen.container)).toBe("Steer · waiting to be read");
  expect(screen.container.textContent).not.toContain("Sending");
  expect(screen.container.querySelectorAll("[data-supervisor-note-state]")).toHaveLength(1);
});

it.each([
  ["the note list is empty", [] as ReadonlyArray<DispatchPairNote>],
  ["the note is not among the recent notes", [note("accepted", MessageId.make("another"))]],
  ["the note was voided", [note("void")]],
])("labels the bubble without a read-state line when %s", async (_, notes) => {
  const { mount } = withSnapshot(ready(notes));
  await using screen = await render(mount(<Row sender={supervisor} />));

  expect(screen.getByRole("button", { name: "Supervisor", exact: true }).element()).toBeVisible();
  expect(screen.container.textContent).toContain(noteBody);
  expect(isFolded(screen.container)).toBe(false);
  expect(statusText(screen.container)).toBeNull();
});

it.each([
  ["still loading", AsyncResult.initial(true) as SnapshotResult],
  ["failed", AsyncResult.fail("unreachable") as SnapshotResult],
])("renders the message folded as before while the pair snapshot is %s", async (_, initial) => {
  const { mount } = withSnapshot(initial);
  await using screen = await render(mount(<Row sender={supervisor} />));

  expect(isFolded(screen.container)).toBe(true);
  expect(screen.container.querySelector("[data-supervisor-note]")).toBeNull();
  expect(statusText(screen.container)).toBeNull();
});

it("shows the bubble once the loading snapshot arrives", async () => {
  const { registry, mount } = withSnapshot(AsyncResult.initial(true) as SnapshotResult);
  await using screen = await render(mount(<Row sender={supervisor} />));
  expect(isFolded(screen.container)).toBe(true);

  await act(() => registry.set(snapshotAtom, ready([note("queued")])));
  expect(isFolded(screen.container)).toBe(false);
  expect(statusText(screen.container)).toBe("Queued · waiting to be read");
});

it.each([
  ["a thread outside the pair", ThreadId.make("some-other-agent"), driver],
  ["the driver seat itself", driver, driver],
  ["the planner", planner, driver],
])("folds a message from %s exactly as before", async (_, sender, viewing) => {
  const { mount } = withSnapshot(ready([note("steering")]));
  await using screen = await render(mount(<Row sender={sender} viewing={viewing} />));

  expect(isFolded(screen.container)).toBe(true);
  expect(screen.container.querySelector("[data-supervisor-note]")).toBeNull();
  expect(statusText(screen.container)).toBeNull();
});

it("does not render the note again when a snapshot differs only in spend and update time", async () => {
  const { registry, mount } = withSnapshot(ready([note("queued")]));
  const rendered = vi.fn();
  await using screen = await render(
    mount(
      <Profiler id="note" onRender={rendered}>
        <Row sender={supervisor} />
      </Profiler>,
    ),
  );
  expect(statusText(screen.container)).toBe("Queued · waiting to be read");
  const before = rendered.mock.calls.length;

  await act(() =>
    registry.set(
      snapshotAtom,
      ready([note("queued")], { updatedAt: "2026-12-04T09:00:05.000Z", totalUsd: 11 }),
    ),
  );
  expect(rendered).toHaveBeenCalledTimes(before);

  await act(() => registry.set(snapshotAtom, ready([note("accepted")])));
  expect(statusText(screen.container)).toBe("Read");
  expect(rendered.mock.calls.length).toBeGreaterThan(before);
});

it("folds a supervisor message that lands outside the driver thread", async () => {
  const { mount } = withSnapshot(ready([note("steering")]));
  await using screen = await render(mount(<Row sender={supervisor} viewing={planner} />));

  expect(isFolded(screen.container)).toBe(true);
  expect(statusText(screen.container)).toBeNull();
});

it("explains a steer and a queued note from a focusable status line", async () => {
  const { registry, mount } = withSnapshot(ready([note("steering")]));
  await using screen = await render(mount(<Row sender={supervisor} />));
  using _timers = fakeTimers();

  const steer = screen.container.querySelector<HTMLElement>("[data-supervisor-note-state]")!;
  expect(steer.tabIndex).toBe(0);
  await act(() => steer.focus());
  await act(() => vi.advanceTimersByTimeAsync(400));
  expect(document.body.textContent).toContain(
    "The driver reads a steer between steps, after a running command finishes.",
  );

  await act(() => steer.blur());
  await act(() => vi.advanceTimersByTimeAsync(400));
  await act(() => registry.set(snapshotAtom, ready([note("queued")])));
  const queued = screen.container.querySelector<HTMLElement>("[data-supervisor-note-state]")!;
  expect(queued.tabIndex).toBe(0);
  await act(() => queued.focus());
  await act(() => vi.advanceTimersByTimeAsync(400));
  expect(document.body.textContent).toContain("The driver reads this when its current turn ends.");
});
