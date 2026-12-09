import "~/index.css";
import { EnvironmentId, NodeId, ThreadId, TurnItemId } from "@t2code/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t2code/contracts/providerInstance";
import type { CommandOutputView } from "@t2code/client-runtime/state/command-output";
import { EMPTY_TERMINAL_OUTPUT } from "@t2code/shared/terminalOutput";
import * as DateTime from "effect/DateTime";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
vi.mock(import("./CommandOutputPanel"), () => ({
  useCommandOutputStreaming: () => true,
  CommandOutputPanel: () => <div>Command output stream</div>,
}));

import { render } from "../../../test/render";
import { backgroundWorkNowItem } from "./ThreadActivityBanners";
import { ThreadNow } from "./ThreadNow";

const commandOutput = (text: string) =>
  Atom.make(
    AsyncResult.success<CommandOutputView, never>({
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

it("opens full command details for short labels and keeps pending tasks current", async () => {
  const command = "python3 audit.py -j 6\n> scratch/audit.log 2>&1";
  const commandItem = (status: "running" | "completed") => ({
    id: TurnItemId.make("bash-1"),
    threadId: ThreadId.make("thread"),
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status,
    title: null,
    startedAt: null,
    completedAt: null,
    updatedAt: DateTime.makeUnsafe("2026-11-09T00:00:00Z"),
    type: "command_execution" as const,
    input: command,
    output: "Command running in background with ID: native-task",
  });
  const view = (
    description?: string,
    status: "running" | "completed" = "completed",
    explicitItem = true,
  ) => (
    <ThreadNow
      attention={null}
      goal={null}
      work={backgroundWorkNowItem({
        environmentId: EnvironmentId.make("test"),
        threadId: ThreadId.make("thread"),
        tasks: [
          {
            taskId: "native-task",
            itemId: explicitItem ? TurnItemId.make("bash-1") : undefined,
            kind: "command",
            description,
            command,
            awaited: true,
          },
        ],
        turnItems: [
          commandItem(status),
          {
            ...commandItem("running"),
            id: TurnItemId.make("native-match"),
            nativeItemRef: {
              driver: ProviderDriverKind.make("codex"),
              nativeId: "native-task",
              strength: "strong",
            },
            ordinal: 2,
          },
        ],
        stopDisabled: false,
        stopping: false,
        onStop: async () => undefined,
        onOpenThread: () => undefined,
      })}
    />
  );
  await using screen = await render(view("Audit"));
  await screen.getByRole("button", { name: "Details", exact: true }).click();
  await vi.waitFor(() => expect(page.getByRole("dialog").element().textContent).toContain(command));
  await expect.element(page.getByText("Command output stream")).not.toBeInTheDocument();

  await screen.rerender(view(command));
  await expect.element(page.getByRole("heading", { name: "Command", exact: true })).toBeVisible();
  await screen.rerender(view());
  await expect.element(page.getByRole("heading", { name: "Command", exact: true })).toBeVisible();

  await screen.rerender(view("Check remaining modules", "running"));
  await expect
    .element(page.getByRole("heading", { name: "Check remaining modules" }))
    .toBeVisible();
  await expect.element(page.getByText("Command output stream")).toBeVisible();
  await screen.rerender(view("Native fallback", "completed", false));
  await expect.element(page.getByText("Command output stream")).toBeVisible();
  await page.getByRole("button", { name: "Close", exact: true }).click();
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
});

it("gives a subagent the same status as the background work line", async () => {
  await using screen = await render(
    <ThreadNow
      attention={null}
      goal={null}
      work={backgroundWorkNowItem({
        environmentId: EnvironmentId.make("test"),
        threadId: ThreadId.make("thread"),
        tasks: [
          {
            taskId: "subagent-task",
            kind: "subagent",
            description: "Review refactor diffs",
            childThreadId: ThreadId.make("child"),
          },
        ],
        turnItems: [],
        stopDisabled: false,
        stopping: false,
        onStop: async () => undefined,
        onOpenThread: () => undefined,
      })}
    />,
  );
  await expect.element(page.getByText("Waiting · Review refactor diffs")).toBeVisible();
  await screen.getByRole("button", { name: "Details", exact: true }).click();
  await expect
    .element(page.getByRole("dialog").getByText("Waiting", { exact: true }))
    .toBeVisible();
});

it("offers to open a subagent running in a linked environment", async () => {
  const remoteItemId = TurnItemId.make("subagent-item-1");
  await using screen = await render(
    <ThreadNow
      attention={null}
      goal={null}
      work={
        backgroundWorkNowItems({
          environmentId: EnvironmentId.make("mac"),
          threadId: ThreadId.make("parent"),
          locale: undefined,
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
        }).background
      }
    />,
  );
  await screen.getByRole("button", { name: "Details", exact: true }).click();
  const details = page.getByRole("region", { name: "Background work" });
  await expect.element(details.getByRole("heading", { name: "Subagents" })).toBeVisible();
  const agent = details.getByRole("button", { name: "Open subagent: Implement Anzen" });
  await expect.element(agent.getByText("Running")).toBeVisible();
  await screen.getByRole("button", { name: "Hide", exact: true }).click();
  await expect.element(details).not.toBeInTheDocument();
});

it("offers Details for a task the line already shows only when the line is cut off", async () => {
  const view = (width: number) => (
    <div style={{ width }}>
      <ThreadNow
        attention={null}
        goal={null}
        work={
          backgroundWorkNowItems({
            environmentId: EnvironmentId.make("test"),
            threadId: ThreadId.make("thread"),
            locale: undefined,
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
          }).background
        }
      />
    </div>
  );
  await using screen = await render(view(600));
  await expect.element(page.getByText("Waiting · sleep 600 && echo done")).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Stop", exact: true })).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "Details", exact: true }))
    .not.toBeInTheDocument();

  await screen.rerender(view(160));
  await screen.getByRole("button", { name: "Details", exact: true }).click();
  const details = page.getByRole("region", { name: "Background work" });
  await expect.element(details.getByText("sleep 600 && echo done")).toBeVisible();
  await screen.getByRole("button", { name: "Hide", exact: true }).click();

  // Once the command prints, Details shows its output even when the line fits.
  commandOutputAtom = commandOutput("ready\n");
  await screen.rerender(view(600));
  commandOutputAtom = commandOutput("");
  await screen.rerender(view(601));
  await screen.getByRole("button", { name: "Details", exact: true }).click();
  await expect.element(details.getByText("Waiting")).toBeVisible();
  await expect.element(details.getByText("Command output stream")).toBeVisible();
});

it("keeps the ticking timer out of the alert that says a task waits on you", async () => {
  await using _screen = await render(
    <ThreadNow
      work={null}
      goal={null}
      attention={
        backgroundWorkNowItems({
          environmentId: EnvironmentId.make("test"),
          threadId: ThreadId.make("thread"),
          locale: "en",
          tasks: [
            {
              taskId: "sign-in",
              itemId: TurnItemId.make("sign-in-item"),
              kind: "command",
              description: "Wait for sign-in",
              awaited: true,
              needsUserAction: true,
            },
          ],
          turnItems: [
            {
              id: TurnItemId.make("sign-in-item"),
              threadId: ThreadId.make("thread"),
              runId: null,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: {
                driver: ProviderDriverKind.make("claudeAgent"),
                nativeId: "sign-in",
                strength: "strong",
              },
              parentItemId: null,
              ordinal: 1,
              status: "running",
              title: null,
              startedAt: DateTime.makeUnsafe("2026-11-09T00:00:00Z"),
              completedAt: null,
              updatedAt: DateTime.makeUnsafe("2026-11-09T00:00:00Z"),
              type: "command_execution",
              input: "wait-for-sign-in",
            },
          ],
          stopDisabled: false,
          stopping: false,
          onStop: async () => undefined,
          onOpenThread: () => undefined,
        }).userAction
      }
    />,
  );
  await expect
    .element(page.getByRole("alert").getByText("Waiting on you", { exact: false }))
    .toBeVisible();
  const timer = page.getByText(/^\d.*[dhms]$/);
  await expect.element(timer).toBeVisible();
  // Every tick inside an alert is announced again.
  expect(timer.element().closest("[aria-live], [role]")?.getAttribute("role")).not.toBe("alert");
});
