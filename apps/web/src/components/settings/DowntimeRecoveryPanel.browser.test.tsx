import { Atom } from "effect/reactivity";
import {
  EnvironmentId,
  ProjectId,
  ScheduledTaskId,
  type RecoveryLedgerEntry,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { DowntimeRecoveryPanel } from "./DowntimeRecoveryPanel";

const environmentId = EnvironmentId.make("laptop");
const at = (minute: number) => new Date(Date.UTC(2026, 10, 1, 9, minute)).toISOString();

const state = vi.hoisted(() => ({
  live: { query: "downtime-recovery-live" },
  entries: [] as ReadonlyArray<RecoveryLedgerEntry>,
  commands: [] as Array<readonly [label: string | undefined, input: unknown]>,
}));

const canOperate = Atom.make(true);

vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      downtimeRecoveryLive: (() => state.live) as never,
      resumeDowntimeRecovery: {
        ...actual.serverEnvironment.resumeDowntimeRecovery,
        permissionAtom: () => canOperate,
      },
      cancelDowntimeRecovery: {
        ...actual.serverEnvironment.cancelDowntimeRecovery,
        permissionAtom: () => canOperate,
      },
    },
  };
});
vi.mock(import("../../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: (() => ({
    data: { entries: state.entries },
    error: null,
    isPending: false,
    refresh: vi.fn(),
  })) as never,
}));
vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((_command: unknown, options: { readonly label: string }) =>
    (value: { readonly input: unknown }) => {
      state.commands.push([options.label, value.input]);
      return Promise.resolve({ _tag: "Success", value: undefined });
    }) as never,
}));

const entry = (
  fields: Partial<RecoveryLedgerEntry> & Pick<RecoveryLedgerEntry, "id" | "taskTitle">,
): RecoveryLedgerEntry => ({
  occurrenceKey: `task-1:${at(0)}`,
  taskId: ScheduledTaskId.make("task-1"),
  projectId: ProjectId.make("project-1"),
  scheduledFor: at(0),
  detectedAt: at(30),
  missedCount: 1,
  reason: "server_offline",
  reasonDetail: "The server was offline when this occurrence was due.",
  status: "pending",
  safeToAutoCatchUp: true,
  resolvedAt: null,
  ...fields,
});

describe("DowntimeRecoveryPanel", () => {
  it("renders offline and interrupted entries with reasons and missed counts", async () => {
    state.commands = [];
    state.entries = [
      entry({ id: "entry-offline", taskTitle: "Morning bookkeeping", missedCount: 3 }),
      entry({
        id: "entry-restart",
        taskTitle: "Nightly sync",
        reason: "server_restarted",
        reasonDetail:
          "The server restarted while this run was in progress. External actions may have started already; resume only if safe to repeat.",
        safeToAutoCatchUp: false,
      }),
    ];
    await using screen = await render(<DowntimeRecoveryPanel environmentId={environmentId} />);
    await expect.element(screen.getByText("Morning bookkeeping")).toBeVisible();
    await expect.element(screen.getByText("Nightly sync")).toBeVisible();
    await expect.element(screen.getByText("Server offline").first()).toBeVisible();
    await expect.element(screen.getByText("Restarted during run")).toBeVisible();
    await expect.element(screen.getByText(/Last of 3 missed occurrences/)).toBeVisible();
    await expect.element(screen.getByText(/resume only if safe to repeat/)).toBeVisible();
  });

  it("fires resume and cancel commands with the exact entry id", async () => {
    state.commands = [];
    state.entries = [entry({ id: "entry-1", taskTitle: "Morning bookkeeping" })];
    await using screen = await render(<DowntimeRecoveryPanel environmentId={environmentId} />);
    const resumeButton = screen.getByRole("button", { name: "Resume once" });
    await expect.element(resumeButton).toBeVisible();
    await userEvent.click(resumeButton);
    expect(state.commands).toEqual([["downtime recovery resume", { entryId: "entry-1" }]]);

    const cancelButton = screen.getByRole("button", { name: "Cancel" });
    await userEvent.click(cancelButton);
    expect(state.commands).toEqual([
      ["downtime recovery resume", { entryId: "entry-1" }],
      ["downtime recovery cancel", { entryId: "entry-1" }],
    ]);
  });

  it("hides actions on resolved entries", async () => {
    state.commands = [];
    state.entries = [
      entry({ id: "entry-done", taskTitle: "Done task", status: "resumed", resolvedAt: at(40) }),
    ];
    await using screen = await render(<DowntimeRecoveryPanel environmentId={environmentId} />);
    await expect.element(screen.getByText("Done task")).toBeVisible();
    await expect.element(screen.getByText("Resumed")).toBeVisible();
    expect(screen.getByRole("button", { name: "Resume once" }).query()).toBeNull();
  });
});
