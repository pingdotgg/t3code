import "~/index.css";
import {
  EnvironmentId,
  NodeId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import type { CommandOutputView } from "@t3tools/client-runtime/state/command-output";
import { EMPTY_TERMINAL_OUTPUT } from "@t3tools/shared/terminalOutput";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import { AsyncResult, Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
const shells = vi.hoisted(() => ({ byId: new Map<string, { id: string; title: string }>() }));
vi.mock(import("../../state/entities"), async (importOriginal) => ({
  ...(await importOriginal()),
  useQuietThreadShell: ((ref: { readonly threadId: string } | null) =>
    ref === null ? null : (shells.byId.get(ref.threadId) ?? null)) as never,
}));
vi.mock(import("./CommandOutputPanel"), () => ({
  useCommandOutputStreaming: () => true,
  CommandOutputPanel: () => <div>Command output stream</div>,
}));
type CommandOutputResult = AsyncResult.AsyncResult<CommandOutputView, Cause.NoSuchElementError>;
const commandOutput = (text: string) =>
  Atom.make<CommandOutputResult>(
    AsyncResult.success({
      output: { ...EMPTY_TERMINAL_OUTPUT, text },
      running: true,
    }),
  );
let commandOutputAtom = commandOutput("");
vi.mock(import("../../state/orchestration"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    orchestrationEnvironment: {
      ...actual.orchestrationEnvironment,
      v2: { ...actual.orchestrationEnvironment.v2, commandOutput: () => commandOutputAtom },
    },
  };
});

import { render } from "../../../test/render";
import { backgroundWorkNowItem } from "./ThreadActivityBanners";
import { ThreadNow } from "./ThreadNow";

it("offers to open a subagent running in a linked environment", async () => {
  const remoteItemId = TurnItemId.make("subagent-item-1");
  await using screen = await render(
    <ThreadNow
      attention={null}
      goal={null}
      work={backgroundWorkNowItem({
        environmentId: EnvironmentId.make("mac"),
        threadId: ThreadId.make("parent"),
        tasks: [
          {
            taskId: "remote-task",
            itemId: remoteItemId,
            kind: "subagent",
            description: "Implement Anzen",
          },
        ],
        turnItems: [
          {
            id: remoteItemId,
            threadId: ThreadId.make("parent"),
            runId: null,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            status: "running",
            title: "Implement Anzen",
            startedAt: null,
            completedAt: null,
            updatedAt: DateTime.makeUnsafe("2026-11-09T00:00:00Z"),
            type: "subagent",
            subagentId: NodeId.make("subagent-1"),
            origin: "app_owned",
            driver: ProviderDriverKind.make("remote"),
            providerInstanceId: ProviderInstanceId.make("remote"),
            childThreadId: null,
            remoteChild: {
              environmentId: EnvironmentId.make("boat"),
              threadId: ThreadId.make("remote-child"),
              label: "Boat",
            },
            prompt: "",
            result: null,
          },
        ],
        stopDisabled: false,
        stopping: false,
        onStop: async () => undefined,
        onOpenThread: () => undefined,
      })}
    />,
  );
  await screen.getByRole("button", { name: "Details", exact: true }).click();
  await expect
    .element(page.getByRole("dialog").getByRole("button", { name: "Open subagent" }))
    .toBeVisible();
});

const CODEX_COMMAND = "codex exec -s read-only - < prompt.md";
const CODEX_CHILD_ID = ThreadId.make("codex-run:thread:codex-1");

function codexRunView(command: string, onOpenThread: (threadId: ThreadId) => void) {
  return (
    <ThreadNow
      attention={null}
      syncPhase={null}
      goal={null}
      work={backgroundWorkNowItem({
        environmentId: EnvironmentId.make("test"),
        threadId: ThreadId.make("thread"),
        tasks: [
          {
            taskId: "native-task",
            itemId: TurnItemId.make("codex-1"),
            kind: "command",
            command,
          },
        ],
        turnItems: [
          {
            id: TurnItemId.make("codex-1"),
            threadId: ThreadId.make("thread"),
            runId: null,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            status: "running" as const,
            title: null,
            startedAt: null,
            completedAt: null,
            updatedAt: DateTime.makeUnsafe("2026-11-09T00:00:00Z"),
            type: "command_execution" as const,
            input: command,
            output: "",
          },
        ],
        stopDisabled: false,
        stopping: false,
        onStop: async () => undefined,
        onOpenThread,
      })}
    />
  );
}

it("offers Open agent for a Codex run only once its child thread exists", async () => {
  shells.byId.clear();
  const onOpenThread = vi.fn();
  await using screen = await render(codexRunView(CODEX_COMMAND, onOpenThread));
  await screen.getByRole("button", { name: "Details", exact: true }).click();

  await expect.element(page.getByRole("heading", { name: "Codex run" })).toBeVisible();
  expect(page.getByRole("dialog").element().textContent).toContain(CODEX_COMMAND);
  await expect.element(page.getByText("Open agent")).not.toBeInTheDocument();
  await expect.element(page.getByText("Show command")).not.toBeInTheDocument();
  await expect.element(page.getByText(/No transcript/)).not.toBeInTheDocument();

  shells.byId.set(CODEX_CHILD_ID, { id: CODEX_CHILD_ID, title: "List the files" });
  await screen.rerender(codexRunView(CODEX_COMMAND, onOpenThread));
  await expect.element(page.getByRole("heading", { name: "List the files" })).toBeVisible();
  expect(page.getByRole("dialog").element().textContent).not.toContain(CODEX_COMMAND);

  const toggle = page.getByRole("button", { name: "Show command", exact: true });
  await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
  await toggle.click();
  expect(page.getByRole("dialog").element().textContent).toContain(CODEX_COMMAND);
  const hide = page.getByRole("button", { name: "Hide command", exact: true });
  await expect.element(hide).toHaveAttribute("aria-expanded", "true");
  await hide.click();
  expect(page.getByRole("dialog").element().textContent).not.toContain(CODEX_COMMAND);

  await page.getByRole("button", { name: "Open agent: List the files", exact: true }).click();
  expect(onOpenThread).toHaveBeenCalledExactlyOnceWith(CODEX_CHILD_ID);
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
});

it("says an --ephemeral Codex run has no transcript and offers no Open agent", async () => {
  shells.byId.clear();
  shells.byId.set(CODEX_CHILD_ID, { id: CODEX_CHILD_ID, title: "List the files" });
  const command = "codex exec --ephemeral -s read-only - < prompt.md";
  await using screen = await render(codexRunView(command, () => undefined));
  await screen.getByRole("button", { name: "Details", exact: true }).click();

  await expect
    .element(
      page.getByText(
        "No transcript: this run was started with --ephemeral, so Codex wrote no session log.",
      ),
    )
    .toBeVisible();
  await expect.element(page.getByText("Open agent")).not.toBeInTheDocument();
  await expect.element(page.getByText("Show command")).not.toBeInTheDocument();
  expect(page.getByRole("dialog").element().textContent).toContain(command);
});

it("renders a command that is not a Codex run, and a subagent, as before", async () => {
  shells.byId.clear();
  shells.byId.set(CODEX_CHILD_ID, { id: CODEX_CHILD_ID, title: "List the files" });
  const onOpenThread = vi.fn();
  const view = (command: string) => (
    <ThreadNow
      attention={null}
      syncPhase={null}
      goal={null}
      work={backgroundWorkNowItem({
        environmentId: EnvironmentId.make("test"),
        threadId: ThreadId.make("thread"),
        tasks: [
          {
            taskId: "native-task",
            itemId: TurnItemId.make("codex-1"),
            kind: "command",
            command,
          },
          {
            taskId: "agent-task",
            kind: "subagent",
            description: `Review the diff ${"and report every finding in full ".repeat(8)}`,
            childThreadId: ThreadId.make("child"),
          },
        ],
        turnItems: [],
        stopDisabled: false,
        stopping: false,
        onStop: async () => undefined,
        onOpenThread,
      })}
    />
  );
  await using screen = await render(view("echo codex exec"));
  await screen.getByRole("button", { name: "Details", exact: true }).click();

  await expect.element(page.getByRole("heading", { name: "Command", exact: true })).toBeVisible();
  await expect.element(page.getByText("Open agent")).not.toBeInTheDocument();
  await expect.element(page.getByText("Show command")).not.toBeInTheDocument();
  expect(page.getByRole("dialog").element().textContent).toContain("echo codex exec");
  const title = page.getByRole("heading", { name: /^Review the diff/ }).element();
  expect(title.getBoundingClientRect().height).toBeGreaterThan(
    parseFloat(getComputedStyle(title).lineHeight) * 1.5,
  );
  await page.getByRole("button", { name: "Open subagent", exact: true }).click();
  expect(onOpenThread).toHaveBeenCalledExactlyOnceWith(ThreadId.make("child"));
});

const backgroundCommandView = (width: number) => (
  <div style={{ width }}>
    <ThreadNow
      attention={null}
      goal={null}
      work={backgroundWorkNowItem({
        environmentId: EnvironmentId.make("test"),
        threadId: ThreadId.make("thread"),
        tasks: [
          {
            taskId: "shell-task",
            itemId: TurnItemId.make("shell-item"),
            kind: "command",
            description: "sleep 600 && echo done",
            command: "sleep 600 && echo done",
            awaited: true,
          },
        ],
        // A running command whose output can stream, as OpenCode reports a background shell.
        turnItems: [
          {
            id: TurnItemId.make("shell-item"),
            threadId: ThreadId.make("thread"),
            runId: null,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            status: "running",
            title: null,
            startedAt: null,
            completedAt: null,
            updatedAt: DateTime.makeUnsafe("2026-11-09T00:00:00Z"),
            type: "command_execution",
            input: "sleep 600 && echo done",
          },
        ],
        stopDisabled: false,
        stopping: false,
        onStop: async () => undefined,
        onOpenThread: () => undefined,
      })}
    />
  </div>
);

it("offers Details for a task the line already shows only when the line is cut off", async () => {
  await using screen = await render(backgroundCommandView(600));
  await expect.element(page.getByText("Waiting · sleep 600 && echo done")).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Stop", exact: true })).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "Details", exact: true }))
    .not.toBeInTheDocument();

  await screen.rerender(backgroundCommandView(160));
  await screen.getByRole("button", { name: "Details", exact: true }).click();
  await expect.element(page.getByRole("dialog").getByText("sleep 600 && echo done")).toBeVisible();
  await page.getByRole("button", { name: "Close", exact: true }).click();

  // Once the command prints, Details shows its output even when the line fits.
  commandOutputAtom = commandOutput("ready\n");
  await screen.rerender(backgroundCommandView(600));
  commandOutputAtom = commandOutput("");
  await screen.rerender(backgroundCommandView(601));
  await screen.getByRole("button", { name: "Details", exact: true }).click();
  await expect.element(page.getByText("Command output stream")).toBeVisible();
});

it("offers Details when output cannot be loaded and the line fits", async () => {
  const original = commandOutputAtom;
  using _output = {
    [Symbol.dispose]: () => {
      commandOutputAtom = original;
    },
  };
  commandOutputAtom = Atom.make<CommandOutputResult>(
    AsyncResult.fail(new Cause.NoSuchElementError("Offline")),
  );
  await using screen = await render(backgroundCommandView(600));
  await screen.getByRole("button", { name: "Details", exact: true }).click();
  await expect.element(page.getByRole("dialog", { name: "Background work" })).toBeVisible();
});
