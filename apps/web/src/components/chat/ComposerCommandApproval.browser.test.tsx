import {
  EnvironmentId,
  NodeId,
  ProviderSessionId,
  RuntimeRequestId,
  TurnItemId,
  type ProviderRequestKind,
} from "@t3tools/contracts";
import { useRef } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { act, render } from "../../../test/render";
import type { PendingApproval } from "../../session-logic";
import { makeThreadProjectionFixture } from "../../test-fixtures";
import { BackgroundThreadContext, HiddenThreadContext } from "./backgroundThread";
import { ComposerBanner } from "./ComposerBanner";
import { ComposerCommandApproval } from "./ComposerCommandApproval";
import { ComposerPendingApprovalActions } from "./ComposerPendingApprovalActions";
import { usePendingThreadRequests } from "./usePendingThreadRequests";

const { respond } = vi.hoisted(() => ({ respond: vi.fn() }));
vi.mock(import("../../state/use-orchestration-command"), () => ({
  useOrchestrationCommand: () => respond,
  threadTriagePermitted: () => true,
}));
vi.mock(import("../../state/session"), async (importOriginal) => ({
  ...(await importOriginal()),
  readEnvironmentScope: () => true,
}));

const request = (id: string, detail: string, requestKind: ProviderRequestKind = "command") =>
  ({
    requestId: RuntimeRequestId.make(id),
    requestKind,
    createdAt: "2026-10-09T00:00:00.000Z",
    responseCapability: "live",
    detail,
  }) satisfies PendingApproval;

const first = request("first", "printf '%s' sample\ncwd /fixture/project");
const second = request("second", `printf '%s' ${"x".repeat(9100)} --end-of-fixture`);
const file = request("file", "File change still belongs to the timeline", "file-change");

it("shows one live command above the focused composer and follows the shared request state", async () => {
  const onRespond = vi.fn(async () => {});
  const onSubmit = vi.fn((event: React.FormEvent) => event.preventDefault());
  const ui = (
    approvals: PendingApproval[],
    state: {
      responding?: RuntimeRequestId[];
      held?: RuntimeRequestId[];
      background?: boolean;
      hidden?: boolean;
    } = {},
  ) => (
    <BackgroundThreadContext value={state.background ?? false}>
      <HiddenThreadContext value={state.hidden ?? false}>
        <form onSubmit={onSubmit}>
          <ComposerBanner.Dock>
            <ComposerBanner.Column>
              <ComposerCommandApproval
                approvals={approvals}
                heldRequestIds={new Set(state.held)}
                respondingRequestIds={state.responding ?? []}
                canOperateThread
                onRespondToApproval={onRespond}
              />
            </ComposerBanner.Column>
          </ComposerBanner.Dock>
          <textarea aria-label="Message" />
        </form>
      </HiddenThreadContext>
    </BackgroundThreadContext>
  );

  await using screen = await render(ui([]));
  const input = screen.getByRole("textbox", { name: "Message" });
  await input.click();
  await screen.rerender(ui([file, first, second]));
  const card = screen.getByRole("group", { name: "Command approval" });
  await expect
    .element(card.getByLabelText("Command", { exact: true }))
    .toHaveTextContent("printf '%s' sample cwd /fixture/project");
  await expect.element(input).toHaveFocus();
  expect(card.element().getBoundingClientRect().top).toBeLessThan(
    input.element().getBoundingClientRect().top,
  );
  await expect.element(screen.getByRole("dialog")).not.toBeInTheDocument();

  await card.getByRole("button", { name: "More approval options" }).click();
  await page.getByRole("menuitem", { name: "Cancel", exact: true }).click();
  expect(onRespond).toHaveBeenCalledExactlyOnceWith(first.requestId, "cancel");
  expect(onSubmit).not.toHaveBeenCalled();

  // A response from the timeline or another client uses the same request state.
  await screen.rerender(ui([file, first, second], { responding: [first.requestId] }));
  await expect.element(card.getByRole("button", { name: "Approve" })).toBeDisabled();
  await expect.element(card.getByRole("button", { name: "Decline" })).toBeDisabled();
  await screen.rerender(ui([file, second]));
  await expect.element(card.getByText("--end-of-fixture", { exact: false })).toBeVisible();
  await expect.element(card.getByText("cwd", { exact: false })).not.toBeInTheDocument();

  for (const state of [{ background: true }, { hidden: true }, { held: [second.requestId] }]) {
    await screen.rerender(ui([file, second], state));
    await expect.element(card).not.toBeInTheDocument();
  }
  await screen.rerender(ui([file, { ...second, responseCapability: "not_resumable" }]));
  await expect.element(card).not.toBeInTheDocument();
  expect(onRespond).toHaveBeenCalledTimes(1);
});

it("uses the same decision options as the timeline without submitting the composer", async () => {
  const rpc = Promise.withResolvers<{ readonly _tag: "Success" }>();
  respond.mockReset().mockReturnValueOnce(rpc.promise);
  const onSubmit = vi.fn((event: React.FormEvent) => event.preventDefault());
  const command = {
    ...first,
    options: [
      { decision: "accept", label: "Allow once" },
      { decision: "decline", label: "Deny command" },
    ],
  } satisfies PendingApproval;
  const base = makeThreadProjectionFixture();
  const environmentId = EnvironmentId.make("approval-env");
  const threadId = base.thread.id;
  const nodeId = NodeId.make("command-node");
  function Requests({ pending }: { pending: boolean }) {
    const promptRef = useRef("");
    const composerRef = useRef(null);
    const state = usePendingThreadRequests({
      environmentId,
      activeThreadId: threadId,
      serverProjection: {
        ...base,
        runtimeRequests: pending
          ? [
              {
                id: command.requestId,
                nodeId,
                providerTurnId: null,
                nativeRequestRef: null,
                kind: "command",
                status: "pending",
                responseCapability: {
                  type: "live",
                  providerSessionId: ProviderSessionId.make("session"),
                },
                createdAt: base.updatedAt,
                resolvedAt: null,
              },
            ]
          : [],
        turnItems: [
          {
            id: TurnItemId.make("command-item"),
            threadId,
            nodeId,
            runId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 0,
            status: "waiting",
            title: null,
            startedAt: base.updatedAt,
            completedAt: null,
            updatedAt: base.updatedAt,
            type: "approval_request",
            requestKind: "command",
            requestId: command.requestId,
            prompt: command.detail,
            options: command.options,
          },
        ],
      },
      supportsQuestionAttachments: false,
      composerDraftTarget: { environmentId, threadId },
      setComposerDraftPrompt: () => {},
      promptRef,
      composerRef,
      setThreadError: () => {},
    });
    return (
      <form onSubmit={onSubmit}>
        <ComposerCommandApproval
          approvals={state.pendingApprovals}
          heldRequestIds={new Set()}
          respondingRequestIds={state.respondingRequestIds}
          canOperateThread
          onRespondToApproval={state.onRespondToApproval}
        />
        <div role="group" aria-label="Timeline approval">
          <ComposerPendingApprovalActions
            presentation="inline"
            requestId={command.requestId}
            isResponding={state.respondingRequestIds.includes(command.requestId)}
            canRespond={pending}
            options={command.options}
            onRespondToApproval={state.onRespondToApproval}
          />
        </div>
      </form>
    );
  }
  await using screen = await render(<Requests pending />);
  const actions = screen.getByRole("group", { name: "Command approval" });
  await expect.element(actions.getByRole("button", { name: "Deny command" })).toBeEnabled();
  const timeline = screen.getByRole("group", { name: "Timeline approval" });
  await act(() => {
    (actions.getByRole("button", { name: "Allow once" }).element() as HTMLElement).click();
    (timeline.getByRole("button", { name: "Deny command" }).element() as HTMLElement).click();
  });
  expect(respond).toHaveBeenCalledExactlyOnceWith({
    environmentId,
    input: { threadId, requestId: command.requestId, decision: "accept" },
  });
  await expect.element(timeline.getByRole("button", { name: "Deny command" })).toBeDisabled();
  await screen.rerender(<Requests pending={false} />);
  await expect.element(actions).not.toBeInTheDocument();
  await act(() => rpc.resolve({ _tag: "Success" }));
  expect(onSubmit).not.toHaveBeenCalled();
});
