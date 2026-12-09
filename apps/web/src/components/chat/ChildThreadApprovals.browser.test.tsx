import type {
  ChildThreadApproval,
  ChildThreadSecretRequest,
} from "@t3tools/client-runtime/state/thread-requests";
import { EnvironmentId, RuntimeRequestId, ThreadId, TurnItemId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Cause from "effect/Cause";
import { AsyncResult, Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";

const state = vi.hoisted(() => ({
  respond: vi.fn(),
  approvalsAtom: null as unknown,
  secretRequestsAtom: null as unknown,
}));

vi.mock("../../state/session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/session")>()),
  useEnvironmentScope: () => true,
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => state.respond }));
vi.mock("../../state/threads", () => ({
  childThreadApprovalsAtom: () => state.approvalsAtom,
  childThreadSecretRequestsAtom: () => state.secretRequestsAtom,
  threadEnvironment: { respondToApproval: {} },
}));

import { ChildThreadApprovals } from "./ChildThreadApprovals";

function setup() {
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
      },
    },
  ]);
  state.secretRequestsAtom = Atom.make<ReadonlyArray<ChildThreadSecretRequest>>([]);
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

it("answers a child's secret card from the parent, for the child's thread", async () => {
  const thread = setup();
  state.respond.mockReset();
  state.respond.mockResolvedValue(AsyncResult.success(undefined));
  state.approvalsAtom = Atom.make<ReadonlyArray<ChildThreadApproval>>([]);
  const now = DateTime.makeUnsafe("2026-11-01T00:00:00.000Z");
  const id = TurnItemId.make("secret");
  state.secretRequestsAtom = Atom.make<ReadonlyArray<ChildThreadSecretRequest>>([
    {
      thread,
      title: "Compile task",
      item: {
        id,
        threadId: thread.threadId,
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 0,
        status: "waiting",
        title: null,
        startedAt: now,
        completedAt: null,
        updatedAt: now,
        type: "secret_request",
        label: "Demo API token",
        reason: "Needed to call the API",
        secretStatus: "pending",
      },
    },
  ]);
  await using screen = await render(<ChildThreadApprovals threadRef={thread} />);
  await expect
    .element(screen.getByRole("region", { name: "Secret request from Compile task" }))
    .toBeVisible();
  await screen.getByLabelText("Demo API token").fill("token-value");
  await screen.getByRole("button", { name: "Save securely" }).click();
  await vi.waitFor(() =>
    expect(state.respond).toHaveBeenCalledWith({
      environmentId: thread.environmentId,
      input: {
        threadId: thread.threadId,
        turnItemId: id,
        answer: { type: "save", secret: "token-value" },
      },
    }),
  );
});
