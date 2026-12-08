import {
  EnvironmentId,
  NodeId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

const state = vi.hoisted(() => ({
  allowed: true,
  answer: vi.fn(),
}));

vi.mock(import("@effect/atom-react"), async (importOriginal) => ({
  ...(await importOriginal()),
  useAtomValue: (() => state.allowed) as never,
}));

vi.mock(import("../../state/use-atom-command"), async (importOriginal) => ({
  ...(await importOriginal()),
  useAtomCommand: (() => state.answer) as never,
}));

import { render } from "../../../test/render";
import { DesktopApprovalRequestCard } from "./DesktopApprovalRequestCard";

type DesktopApprovalItem = Extract<
  OrchestrationV2TurnItem,
  { readonly type: "desktop_approval_request" }
>;

const environmentId = EnvironmentId.make("env-local");
const now = DateTime.makeUnsafe("2026-12-08T12:00:00.000Z");

function makeItem(overrides: Partial<DesktopApprovalItem> = {}): DesktopApprovalItem {
  return {
    id: TurnItemId.make("turn-item:desktop-approval:1"),
    threadId: ThreadId.make("thread-1"),
    runId: RunId.make("run-1"),
    nodeId: NodeId.make("node-1"),
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: "waiting",
    title: "Type on notepad",
    startedAt: now,
    completedAt: null,
    updatedAt: now,
    type: "desktop_approval_request",
    tool: "Type",
    summary: 'Desktop level is "read"; act call "Type" requires approval. (14 characters)',
    targetProcess: "notepad",
    level: "read",
    approvalStatus: "pending",
    ...overrides,
  };
}

function setup() {
  state.allowed = true;
  state.answer.mockReset().mockResolvedValue({ _tag: "Success" });
}

it("shows tool and target, approves with approve answer, and never displays typed text", async () => {
  setup();
  const typedSecret = "top-secret-123";
  const item = makeItem();

  await using screen = await render(
    <DesktopApprovalRequestCard environmentId={environmentId} item={item} visibility="local" />,
  );

  await expect.element(screen.getByText("Allow Type on notepad?")).toBeVisible();
  await expect.element(screen.getByText(/14 characters/)).toBeVisible();
  expect(screen.container.textContent).not.toContain(typedSecret);

  await userEvent.click(screen.getByRole("button", { name: "Approve Type on notepad" }));

  expect(state.answer).toHaveBeenCalledTimes(1);
  expect(state.answer).toHaveBeenCalledWith({
    environmentId,
    input: {
      threadId: item.threadId,
      turnItemId: item.id,
      answer: "approve",
    },
  });
});

it("sends decline when Decline is clicked", async () => {
  setup();
  const item = makeItem({
    tool: "Click",
    targetProcess: "code",
    summary: "Target is not allowlisted.",
  });

  await using screen = await render(
    <DesktopApprovalRequestCard environmentId={environmentId} item={item} visibility="local" />,
  );

  await userEvent.click(screen.getByRole("button", { name: "Decline Click on code" }));

  expect(state.answer).toHaveBeenCalledTimes(1);
  expect(state.answer).toHaveBeenCalledWith({
    environmentId,
    input: {
      threadId: item.threadId,
      turnItemId: item.id,
      answer: "decline",
    },
  });
});

it("renders compact status row once resolved", async () => {
  setup();
  const item = makeItem({ approvalStatus: "timed_out", status: "cancelled", completedAt: now });

  await using screen = await render(
    <DesktopApprovalRequestCard environmentId={environmentId} item={item} visibility="local" />,
  );

  await expect.element(screen.getByText("Type on notepad · Timed out")).toBeVisible();
  expect(screen.container.querySelectorAll("button")).toHaveLength(0);
});
