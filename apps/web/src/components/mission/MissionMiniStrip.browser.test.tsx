import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { EnvironmentId, ProjectId, RuntimeRequestId, ThreadId } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { render } from "../../../test/render";
import type { MissionEntry } from "./mission.logic";

const state = vi.hoisted(() => ({
  respondToApproval: vi.fn(),
  respondToUserInput: vi.fn(),
  pendingAtom: null as unknown,
}));

vi.mock("../../state/session", async (original) => ({
  ...(await original<typeof import("../../state/session")>()),
  useEnvironmentScope: () => true,
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => state.respondToApproval }));
vi.mock("../../state/use-orchestration-command", () => ({
  useOrchestrationCommand: () => state.respondToUserInput,
}));
vi.mock("../../state/threads", () => ({
  environmentThreadDetails: { pendingRequestsAtom: () => state.pendingAtom },
  threadEnvironment: { respondToApproval: {}, respondToUserInput: {} },
}));

import { MissionMiniStrip } from "./MissionMiniStrip";

const environmentId = EnvironmentId.make("env");
const threadId = ThreadId.make("thread");

function entry(overrides: Partial<EnvironmentThreadShell>): MissionEntry {
  return {
    group: "needs",
    lastVisitedAt: undefined,
    thread: {
      environmentId,
      id: threadId,
      projectId: ProjectId.make("project"),
      title: "Fix the login bug",
      contextPercent: 42,
      ...overrides,
    } as EnvironmentThreadShell,
  };
}

function strip(mission: MissionEntry, onOpen = vi.fn()) {
  return <MissionMiniStrip entries={[mission]} projectTitle={() => "Acme app"} onOpen={onOpen} />;
}

it("approves from the strip with the accept decision", async () => {
  state.respondToApproval.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  state.pendingAtom = Atom.make({
    userInputs: [],
    approvals: [
      {
        requestId: RuntimeRequestId.make("approval"),
        requestKind: "command",
        detail: "Run the compiler",
        createdAt: "2026-11-01T00:00:00.000Z",
        responseCapability: "live",
      },
    ],
  });
  await using screen = await render(strip(entry({ hasPendingApprovals: true })));
  await screen.getByRole("button", { name: "Approve", exact: true }).click();
  expect(state.respondToApproval).toHaveBeenCalledWith({
    environmentId,
    input: { threadId, requestId: "approval", decision: "accept" },
  });
});

it("answers a question from the strip", async () => {
  state.respondToUserInput.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  state.pendingAtom = Atom.make({
    approvals: [],
    userInputs: [
      {
        requestId: RuntimeRequestId.make("question"),
        createdAt: "2026-11-01T00:00:00.000Z",
        responseCapability: "live",
        dismissible: false,
        questions: [
          {
            id: "rollout",
            header: "Rollout",
            question: "How should this ship?",
            options: [
              { label: "Incremental", description: "One module at a time" },
              { label: "All at once", description: "A single release" },
            ],
            multiSelect: false,
          },
        ],
      },
    ],
  });
  await using screen = await render(strip(entry({ hasPendingUserInput: true })));
  await expect.element(screen.getByText("How should this ship?")).toBeVisible();
  await screen.getByRole("button", { name: "Incremental", exact: true }).click();
  await screen.getByRole("button", { name: "Send", exact: true }).click();
  expect(state.respondToUserInput).toHaveBeenCalledWith({
    environmentId,
    input: { threadId, requestId: "question", answers: { rollout: "Incremental" } },
  });
});

it("shows the title and project when the mark takes keyboard focus", async () => {
  state.pendingAtom = Atom.make({ approvals: [], userInputs: [] });
  await using screen = await render(strip(entry({}), vi.fn()));
  await userEvent.tab();
  await expect.element(screen.getByText("Acme app")).toBeVisible();
  await expect.element(screen.getByText("Fix the login bug", { exact: true })).toBeVisible();
});
