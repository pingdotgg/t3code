import {
  BotId,
  EnvironmentId,
  ProjectId,
  ThreadId,
  type OrchestrationV2ThreadShell,
  type WorkflowRun,
  type WorkflowRunsSnapshot,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page as browserPage, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { BotExceptionsInboxPanel } from "./BotExceptionsInboxPanel";

const environmentId = EnvironmentId.make("laptop");
const PROJECT = ProjectId.make("project-1");
const BOT = BotId.make("bot-1");
const at = (minute: number) => new Date(Date.UTC(2026, 10, 1, 0, minute)).toISOString();

const state = vi.hoisted(() => ({
  commands: [] as Array<readonly [label: string | undefined, input: unknown]>,
  // Stands in for the server-synced botExceptionDismissals settings record.
  dismissals: {} as Record<string, string>,
  dismissalListeners: new Set<() => void>(),
}));

vi.mock(import("../../state/use-atom-command"), async (original) => {
  await original();
  return {
    useAtomCommand: ((_command: unknown, options: { readonly label: string } | string) =>
      (value: { readonly input: unknown }) => {
        const label = typeof options === "string" ? options : options.label;
        state.commands.push([label, value.input]);
        // Round-trip the dismissal patch the way the server would: merge the
        // entries into the settings record and push the new snapshot back.
        if (label === "inbox dismissals update") {
          const entries = (
            value.input as { patch: { botExceptionDismissals: Record<string, string | null> } }
          ).patch.botExceptionDismissals;
          const next = { ...state.dismissals };
          for (const [key, signature] of Object.entries(entries)) {
            if (signature === null) delete next[key];
            else next[key] = signature;
          }
          state.dismissals = next;
          for (const listener of state.dismissalListeners) listener();
        }
        return Promise.resolve({ _tag: "Success", value: undefined });
      }) as never,
    useAtomCommandResult: (() => ({})) as never,
  };
});
vi.mock(import("../../hooks/useSettings"), async (original) => {
  const mod = await original();
  const React = await import("react");
  return {
    ...mod,
    useEnvironmentSettings: ((
      _environmentId: unknown,
      selector?: (settings: unknown) => unknown,
    ) => {
      const dismissals = React.useSyncExternalStore(
        (listener) => {
          state.dismissalListeners.add(listener);
          return () => {
            state.dismissalListeners.delete(listener);
          };
        },
        () => state.dismissals,
        () => state.dismissals,
      );
      const settings = { botExceptionDismissals: dismissals };
      return selector ? selector(settings) : settings;
    }) as never,
  };
});
vi.mock(import("../../state/use-orchestration-command"), async (original) => {
  await original();
  return {
    useOrchestrationCommand: ((_command: unknown, options: { readonly label: string } | string) =>
      (value: { readonly input: unknown }) => {
        state.commands.push([typeof options === "string" ? options : options.label, value.input]);
        return Promise.resolve({ _tag: "Success", value: undefined });
      }) as never,
  };
});

const shell = (patch: Partial<OrchestrationV2ThreadShell>): OrchestrationV2ThreadShell =>
  ({
    id: ThreadId.make("thread-1"),
    projectId: PROJECT,
    title: "Triage thread",
    status: "idle",
    tags: ["bot:bot-1"],
    activeRunId: null,
    archivedAt: null,
    deletedAt: null,
    pendingRuntimeRequest: null,
    hasActionableProposedPlan: false,
    ...patch,
  }) as unknown as OrchestrationV2ThreadShell;

const run = (patch: Partial<WorkflowRun>): WorkflowRun => ({
  runId: "run-1",
  workflow: "triage",
  key: null,
  version: 1,
  title: "Triage run",
  status: "running",
  detail: null,
  result: null,
  pauses: 0,
  retired: false,
  resumesAt: null,
  parentRunId: null,
  parentStep: null,
  startedAt: at(0),
  updatedAt: at(5),
  endedAt: null,
  ...patch,
});

const snapshot = (patch: Partial<WorkflowRunsSnapshot>): WorkflowRunsSnapshot => ({
  workflows: [],
  runs: [],
  questions: [],
  ...patch,
});

const bots = [{ id: BOT, name: "Triage bot", threadTag: "bot:bot-1" }] as never;
const projects = [{ id: PROJECT, title: "Inbox project" }];

function setup() {
  state.commands = [];
  state.dismissals = {};
}

describe("BotExceptionsInboxPanel", () => {
  it("renders grouped exceptions across project then bot with category filters", async () => {
    setup();
    await using _screen = await render(
      <BotExceptionsInboxPanel
        environmentId={environmentId}
        bots={bots}
        tasks={[]}
        shells={[
          shell({ hasActionableProposedPlan: true, title: "Waiting thread" }),
          shell({
            id: ThreadId.make("thread-2"),
            status: "failed",
            lastError: "boom",
            title: "Failed thread",
          }),
        ]}
        projects={projects}
        workflowSnapshot={null}
        canOperate={true}
      />,
    );
    await vi.waitFor(() => {
      expect(document.body.textContent).toContain("Exceptions inbox");
      expect(document.body.textContent).toContain("Inbox project");
      expect(document.body.textContent).toContain("Triage bot");
      expect(document.body.textContent).toContain("Waiting thread");
      expect(document.body.textContent).toContain("Failed thread");
    });

    const failedFilter = browserPage.getByRole("button", { name: /^Failed/ });
    await userEvent.click(failedFilter);
    await vi.waitFor(() => {
      expect(document.body.textContent).not.toContain("Waiting thread");
      expect(document.body.textContent).toContain("Failed thread");
    });
  });

  it("answers a workflow question in context and resumes or stops runs", async () => {
    setup();
    await using _screen = await render(
      <BotExceptionsInboxPanel
        environmentId={environmentId}
        bots={bots}
        tasks={[]}
        shells={[]}
        projects={projects}
        workflowSnapshot={snapshot({
          runs: [
            run({ runId: "run-q", status: "running", title: "Question run" }),
            run({ runId: "run-p", status: "paused", title: "Paused run" }),
          ],
          questions: [
            {
              runId: "run-q",
              name: "proceed",
              request: { title: "Proceed?", choices: ["Yes", "No"] },
              askedAt: at(4),
              thread: null,
            },
          ],
        })}
        canOperate={true}
      />,
    );
    await vi.waitFor(() => {
      expect(document.body.textContent).toContain("Proceed?");
    });

    await userEvent.click(browserPage.getByRole("button", { name: "Yes" }));
    await vi.waitFor(() => {
      expect(state.commands).toContainEqual([
        "workflow answer",
        { runId: "run-q", name: "proceed", choice: "Yes" },
      ]);
    });

    const pausedRow = Array.from(document.querySelectorAll("li")).find((row) =>
      row.textContent?.includes("Paused run"),
    );
    expect(pausedRow).toBeDefined();
    const resumeButton = Array.from(pausedRow!.querySelectorAll("button")).find(
      (button) => button.textContent === "Resume",
    );
    expect(resumeButton).toBeDefined();
    await userEvent.click(resumeButton!);
    await vi.waitFor(() => {
      expect(state.commands).toContainEqual(["workflow resume", { runId: "run-p" }]);
    });

    const stopButton = Array.from(pausedRow!.querySelectorAll("button")).find(
      (button) => button.textContent === "Stop",
    );
    expect(stopButton).toBeDefined();
    await userEvent.click(stopButton!);
    await vi.waitFor(() => {
      expect(state.commands).toContainEqual(["workflow cancel", { runId: "run-p" }]);
    });
  });

  it("retries a failed scheduled automation and dismisses then restores items", async () => {
    setup();
    await using _screen = await render(
      <BotExceptionsInboxPanel
        environmentId={environmentId}
        bots={bots}
        tasks={[
          {
            id: "task-1",
            title: "Nightly triage",
            botId: BOT,
            threadId: null,
            lastRunStatus: "failed",
            lastRunError: "provider exploded",
          } as never,
        ]}
        shells={[]}
        projects={projects}
        workflowSnapshot={null}
        canOperate={true}
      />,
    );
    await vi.waitFor(() => {
      expect(document.body.textContent).toContain("Nightly triage");
    });

    await userEvent.click(browserPage.getByRole("button", { name: "Resume" }));
    await vi.waitFor(() => {
      expect(state.commands).toContainEqual(["scheduled task run now", { id: "task-1" }]);
    });

    await userEvent.click(browserPage.getByRole("button", { name: "Dismiss" }));
    await vi.waitFor(() => {
      expect(document.body.textContent).not.toContain("Nightly triage");
      expect(document.body.textContent).toContain("Restore dismissed");
    });
    await userEvent.click(browserPage.getByRole("button", { name: /Restore dismissed/ }));
    await vi.waitFor(() => {
      expect(document.body.textContent).toContain("Nightly triage");
    });
  });

  it("sends an inline reply into the bot thread", async () => {
    setup();
    await using _screen = await render(
      <BotExceptionsInboxPanel
        environmentId={environmentId}
        bots={bots}
        tasks={[]}
        shells={[shell({ hasActionableProposedPlan: true, title: "Waiting thread" })]}
        projects={projects}
        workflowSnapshot={null}
        canOperate={true}
      />,
    );
    await vi.waitFor(() => {
      expect(document.body.textContent).toContain("Waiting thread");
    });
    await userEvent.click(browserPage.getByRole("button", { name: "Reply" }));
    const box = browserPage.getByPlaceholder("Reply to the bot");
    await userEvent.fill(box, "go ahead");
    await userEvent.click(browserPage.getByRole("button", { name: "Send" }));
    await vi.waitFor(() => {
      const reply = state.commands.find(([label]) => label === "inbox reply");
      expect(reply).toBeDefined();
      expect((reply![1] as { threadId: string }).threadId).toBe("thread-1");
      expect((reply![1] as { message: { text: string } }).message.text).toBe("go ahead");
    });
  });
});
