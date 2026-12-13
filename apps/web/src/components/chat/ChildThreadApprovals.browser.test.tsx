import type { ChildThreadApproval } from "@t3tools/client-runtime/state/thread-requests";
import { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult, Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";

const state = vi.hoisted(() => ({ respond: vi.fn(), approvalsAtom: null as unknown }));

vi.mock("../../state/session", () => ({ useEnvironmentScope: () => true }));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => state.respond }));
vi.mock("../../state/threads", () => ({
  childThreadApprovalsAtom: () => state.approvalsAtom,
  threadEnvironment: { respondToApproval: {} },
}));

import { ChildThreadApprovals } from "./ChildThreadApprovals";

function setup(approval: Partial<ChildThreadApproval["approval"]> = {}) {
  state.respond.mockReset();
  state.respond
    .mockResolvedValueOnce(AsyncResult.failure(Cause.fail(new Error("Child environment offline"))))
    .mockResolvedValueOnce(AsyncResult.success(undefined));
  const thread = {
    environmentId: EnvironmentId.make("child-env"),
    threadId: ThreadId.make("child"),
  };
  state.approvalsAtom = Atom.make<ReadonlyArray<ChildThreadApproval>>([
    {
      thread,
      title: "Compile task",
      approval: {
        requestId: RuntimeRequestId.make("approval"),
        requestKind: "command",
        detail: "Run compiler",
        createdAt: "2026-11-01T00:00:00.000Z",
        responseCapability: "live",
        ...approval,
      },
    },
  ]);
  return thread;
}

it("shows a failed decision and clears the error when the user retries", async () => {
  const thread = setup();
  await using screen = await render(<ChildThreadApprovals threadRef={thread} />);
  await screen.getByRole("button", { name: "Approve", exact: true }).click();
  await expect.element(screen.getByRole("alert")).toHaveTextContent("Child environment offline");
  await screen.getByRole("button", { name: "Approve", exact: true }).click();
  await expect.element(screen.getByRole("alert")).not.toBeInTheDocument();
});

it("shows a provider's choices and the server's summary in the language on screen", async () => {
  const thread = setup({
    detail: "Ran command",
    detailSummary: "command",
    options: [
      { decision: "accept", label: "Allow once" },
      { decision: "decline", label: "Deny" },
      { decision: "acceptForSession", label: "Always allow bash in src/**" },
    ],
  });
  await using screen = await render(<ChildThreadApprovals threadRef={thread} />, { locale: "ja" });
  await expect.element(screen.getByText("コマンドを実行しました")).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "1 回だけ許可" })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "拒否", exact: true })).toBeVisible();
  await expect.element(screen.getByText("Ran command")).not.toBeInTheDocument();
  await expect.element(screen.getByText("Allow once")).not.toBeInTheDocument();
});
