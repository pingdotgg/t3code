import type {
  ChildThreadApproval,
  ChildThreadUserInput,
} from "@t3tools/client-runtime/state/thread-requests";
import { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";

const state = vi.hoisted(() => ({
  respond: vi.fn(),
  approvalsAtom: null as unknown,
  userInputsAtom: null as unknown,
}));

vi.mock("../../state/session", async (original) => ({
  ...(await original<typeof import("../../state/session")>()),
  useEnvironmentScope: () => true,
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => state.respond }));
vi.mock("../../state/threads", () => ({
  childThreadApprovalsAtom: () => state.approvalsAtom,
  childThreadUserInputsAtom: () => state.userInputsAtom,
  threadEnvironment: { respondToApproval: {}, respondToUserInput: {} },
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
  state.userInputsAtom = Atom.make<ReadonlyArray<ChildThreadUserInput>>([]);
  return thread;
}

it("shows a failed decision and clears the error when the user retries", async () => {
  const thread = setup();
  await using screen = await render(
    <ChildThreadApprovals threadRef={thread} onOpenThread={() => {}} />,
  );
  await screen.getByRole("button", { name: "Approve", exact: true }).click();
  await expect.element(screen.getByRole("alert")).toHaveTextContent("Child environment offline");
  await screen.getByRole("button", { name: "Approve", exact: true }).click();
  await expect.element(screen.getByRole("alert")).not.toBeInTheDocument();
});

it("surfaces pending child thread user-input questions and submits answers", async () => {
  const thread = setup();
  state.respond.mockReset();
  state.respond.mockResolvedValueOnce(AsyncResult.success(undefined));
  state.approvalsAtom = Atom.make<ReadonlyArray<ChildThreadApproval>>([]);
  state.userInputsAtom = Atom.make<ReadonlyArray<ChildThreadUserInput>>([
    {
      thread,
      title: "Deploy helper",
      userInput: {
        requestId: RuntimeRequestId.make("question-1"),
        createdAt: "2026-11-01T00:00:00.000Z",
        responseCapability: "live",
        dismissible: false,
        questions: [
          {
            id: "env",
            header: "Target",
            question: "Which environment should I deploy to?",
            multiSelect: false,
            options: [
              { label: "Staging", description: "Staging env" },
              { label: "Production", description: "Prod env" },
            ],
          },
        ],
      },
    },
  ]);
  await using screen = await render(
    <ChildThreadApprovals threadRef={thread} onOpenThread={() => {}} />,
  );
  await screen.getByRole("button", { name: "Staging", exact: true }).click();
  await screen.getByRole("button", { name: "Submit", exact: true }).click();
  expect(state.respond).toHaveBeenCalledWith({
    environmentId: thread.environmentId,
    input: {
      threadId: thread.threadId,
      requestId: RuntimeRequestId.make("question-1"),
      answers: { env: "Staging" },
    },
  });
});
