import { createMemoryHistory } from "@tanstack/react-router";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  AuthAccessWriteScope,
  AuthOrchestrationOperateScope,
  ChatAttachmentId,
  EnvironmentId,
  MessageId,
  NodeId,
  ORCHESTRATION_V2_WS_METHODS,
  OrchestrationV2GetShellSnapshotError,
  ProjectId,
  ProviderInstanceId,
  ProviderSessionId,
  RuntimeRequestId,
  THREAD_MOVE_MESSAGE_NOT_SENT_CODE,
  ThreadHandoffError,
  type ThreadHandoffOption,
  ThreadId,
  threadMoveResendIds,
  threadMoveUserMessageId,
  TurnItemId,
  WS_METHODS,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { expect, it, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
// The route loads ChatView lazily, and its first transform (React Compiler over ~4k lines)
// takes 6-11s; importing it here keeps that out of the test's timeout.
import "~/components/ChatView";
import { composerTargetKey, useComposerDraftStore } from "~/composerDraftStore";
import {
  addPreparingComposerImages,
  cancelPreparingComposerImages,
} from "~/components/chat/preparingComposerImages";
import { AppAtomRegistryProvider, appAtomRegistry } from "~/rpc/atomRegistry";
import { readThreadHandoff, readThreadShell } from "~/state/entities";
import { environmentSession, useEnvironmentsWithScopes } from "~/state/session";
import { MachinePickMenuGroup } from "~/components/BranchToolbar";
import { measureRestingComposerControls } from "~/components/chat/restingComposerControlsMeasurement";
import {
  LINK_ON_SEND_SCOPES,
  type MachinePickControl,
} from "~/components/chat/useComposerMachinePick";
import { Menu, MenuPopup, MenuTrigger } from "~/components/ui/menu";
import {
  DEFAULT_RESOLVED_KEYBINDINGS,
  compileResolvedKeybindingsConfig,
} from "@t3tools/shared/keybindings";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { environmentContextRecord } from "~/lib/composerContextRecords";
import { threadContextRecord } from "@t3tools/shared/composerContextReferences";
import { getRouter } from "~/router";
import { draftSendState } from "~/components/chat/chatViewSend";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  ENVIRONMENT_ID,
  acceptAttachmentUploads,
  answerRpc,
  dispatchedCommands,
  emitThreadEvent,
  installFakeEnvironment,
  rejectPendingCommand,
  setThreadHandoff,
  takeBackMoveMessage,
  threadWithHistory,
  threadWithQuestion,
  updateShellThread,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { render } from "../../test/render";

// The socket is the only fake layer.
vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

vi.mock(import("~/rpc/requestLatencyState"), async (original) => ({
  ...(await original()),
  trackRpcRequestSent: () => {},
}));

const BOX = EnvironmentId.make("environment-box");

const PNG = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  ),
  (char) => char.charCodeAt(0),
);
const box: ThreadHandoffOption = {
  environmentId: BOX,
  label: "Box",
  projectId: ProjectId.make("project-box"),
  reason: null,
  moveWithMessage: true,
};

const CYCLE_HOST_KEYS = "{Control>}{Alt>}j{/Alt}{/Control}";

// Every test serves the same config: the app's subscription to it outlives a test.
const MOVES = {
  acceptCommands: true,
  keybindings: [
    ...DEFAULT_RESOLVED_KEYBINDINGS,
    ...compileResolvedKeybindingsConfig([{ key: "ctrl+alt+j", command: "composer.cycleHost" }]),
  ],
  settings: { linkedEnvironmentsEnabled: true },
  capabilities: { peerLinks: true, threadMoveWithMessage: true, peerLinkUnlessLinked: true },
  // Where a linked machine reaches this one, to link back on send.
  directEndpoints: [{ kind: "tailnet" as const, httpBaseUrl: "https://render.example.ts.net" }],
};

const linkedMachines = () => {
  const names = answerRpc(WS_METHODS.peerLinksNames, () =>
    Effect.succeed({ links: [{ environmentId: BOX, label: "Box" }] }),
  );
  const options = answerRpc(WS_METHODS.threadHandoffOptions, () =>
    Effect.succeed({ options: [box] }),
  );
  return {
    [Symbol.dispose]: () => {
      names[Symbol.dispose]();
      options[Symbol.dispose]();
    },
  };
};

/** Resolves once the composer's send for the thread has finished deciding. */
const sendSettled = (threadId: ThreadId) =>
  vi.waitFor(() =>
    expect(
      draftSendState(scopedThreadKey(scopeThreadRef(ENVIRONMENT_ID, threadId))).sendInFlight
        .current,
    ).toBe(false),
  );

/** A start the server answers by queueing the move with its message, as it does mid-turn. */
const queuedMove = (input: {
  readonly environmentId: EnvironmentId;
  readonly message: { readonly messageId: string; readonly text: string };
}) => ({
  state: "pending" as const,
  handoffId: `handoff-${input.message.messageId}`,
  environmentId: input.environmentId,
  label: "Box",
  message: {
    ...input.message,
    messageId: MessageId.make(input.message.messageId),
    attachments: [],
  },
});

/** Box is linked by name but not offered: it takes no thread from here. */
const boxNotOffered = () => {
  const names = answerRpc(WS_METHODS.peerLinksNames, () =>
    Effect.succeed({ links: [{ environmentId: BOX, label: "Box" }] }),
  );
  const options = answerRpc(WS_METHODS.threadHandoffOptions, () => Effect.succeed({ options: [] }));
  return {
    [Symbol.dispose]: () => {
      names[Symbol.dispose]();
      options[Symbol.dispose]();
    },
  };
};

const openThread = async (
  threadId: string,
  waitFor: string,
  settings: Partial<typeof DEFAULT_CLIENT_SETTINGS> = {},
) => {
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    ...settings,
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${threadId}`] }),
  );
  await router.load();
  await using stack = new AsyncDisposableStack();
  const app = stack.use(
    await render(<AppRoot router={router} />, {
      // AppRoot brings its own router.
      router: false,
    }),
  );
  await expect.element(page.getByText(waitFor)).toBeVisible();
  stack.move();
  return app;
};

// Its own file: the app's server config subscription outlives a test, and it must offer links.
it("a held machine pick moves the thread with the next message and keeps it when the move fails", async () => {
  const thread = threadWithHistory("thread-machine-pick", 1);
  using _environment = installFakeEnvironment([thread], MOVES);
  using _names = answerRpc(WS_METHODS.peerLinksNames, () =>
    Effect.succeed({ links: [{ environmentId: BOX, label: "Box" }] }),
  );
  // The machines are asked once someone looks; asking fails until they answer again.
  let answering = false;
  let endFirstAsk = () => {};
  const firstAsk = new Promise<void>((resolve) => (endFirstAsk = resolve));
  using _options = answerRpc(WS_METHODS.threadHandoffOptions, () => {
    return !answering
      ? Effect.promise(() => firstAsk).pipe(
          Effect.andThen(
            Effect.fail(
              new ThreadHandoffError({ reason: "failed", message: "Box stopped answering." }),
            ),
          ),
        )
      : Effect.succeed({
          options: [
            box,
            {
              ...box,
              environmentId: EnvironmentId.make("environment-vps"),
              label: "VPS",
              reason: "Not answering right now.",
            },
          ],
        });
  });
  const starts: Array<unknown> = [];
  using _start = answerRpc(WS_METHODS.threadHandoffStart, (input: never) => {
    starts.push(input);
    return Effect.fail(
      new ThreadHandoffError({ reason: "failed", message: "Box refused the bundle." }),
    );
  });
  await using _app = await openThread(thread.id, "Answer 0 for thread-machine-pick.");

  // A failed ask says why and offers to ask again; a machine that cannot take it says why.
  await page.getByRole("combobox", { name: /^Run on/ }).click();
  await expect.element(page.getByText("Asking linked machines…")).toBeVisible();
  endFirstAsk();
  await expect.element(page.getByText("Box stopped answering.")).toBeVisible();
  answering = true;
  await page.getByRole("option", { name: "Retry" }).click();
  await expect
    .element(page.getByRole("option", { name: /VPS/ }))
    .toHaveAttribute("aria-disabled", "true");
  await expect.element(page.getByText("Not answering right now.")).toBeVisible();
  await page.getByRole("option", { name: /Box/ }).click();
  await expect.element(page.getByText("Moves to another machine on next send")).toBeVisible();

  await userEvent.click(page.getByTestId("composer-editor"));
  await userEvent.keyboard("Run the e2e suite there{Enter}");
  await vi.waitFor(() =>
    expect(starts).toEqual([
      expect.objectContaining({
        threadId: thread.id,
        environmentId: BOX,
        projectId: box.projectId,
        message: expect.objectContaining({ text: "Run the e2e suite there" }),
      }),
    ]),
  );
  // The message moves the thread; it never starts a turn here.
  expect(dispatchedCommands().filter((command) => command.type === "message.dispatch")).toEqual([]);

  // Nothing moved, so the message is back in the composer with the pick still set.
  await expect.element(page.getByText("Box refused the bundle.")).toBeVisible();
  await expect
    .element(page.getByTestId("composer-editor"))
    .toHaveTextContent("Run the e2e suite there");
  expect(
    useComposerDraftStore.getState().getComposerDraft(scopeThreadRef(ENVIRONMENT_ID, thread.id))
      ?.machinePick,
  ).toMatchObject({ environmentId: BOX });
});

it("a move whose outcome is uncertain keeps its message with the move, not in the composer", async () => {
  const thread = threadWithHistory("thread-machine-uncertain", 1);
  using _environment = installFakeEnvironment([thread], MOVES);
  using _machines = linkedMachines();
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  // The server took the message and lost the other machine's reply mid-import.
  let answered = false;
  using _start = answerRpc(
    WS_METHODS.threadHandoffStart,
    (input: { readonly message: { readonly messageId: string; readonly text: string } }) =>
      Effect.promise(async () => {
        answered = true;
        await setThreadHandoff(thread.id, {
          state: "departing",
          handoffId: "handoff-uncertain",
          environmentId: BOX,
          label: "Box",
          message: {
            ...input.message,
            messageId: MessageId.make(input.message.messageId),
            attachments: [],
          },
        });
        await vi.waitFor(() =>
          expect(readThreadShell(threadRef)?.handoff?.state).toBe("departing"),
        );
      }).pipe(
        Effect.andThen(
          Effect.fail(
            new ThreadHandoffError({
              reason: "failed",
              message: "The linked environment stopped answering.",
            }),
          ),
        ),
      ),
  );
  await using _app = await openThread(thread.id, "Answer 0 for thread-machine-uncertain.");
  useComposerDraftStore.getState().setMachinePick(threadRef, { environmentId: BOX, label: "Box" });
  await expect.element(page.getByText("Moves to another machine on next send")).toBeVisible();

  await userEvent.click(page.getByTestId("composer-editor"));
  await userEvent.keyboard("Only once, please{Enter}");
  await expect.element(page.getByText("Moving to Box…")).toBeVisible();
  await vi.waitFor(() => expect(answered).toBe(true));
  await sendSettled(thread.id);
  // Restoring it would let the user send it a second time.
  await expect.element(page.getByTestId("composer-editor")).not.toHaveTextContent("Only once");
  await expect
    .element(page.getByText("The linked environment stopped answering."))
    .not.toBeInTheDocument();
});

it("a move that fails while it is sent gives the message back once, from this send", async () => {
  const thread = threadWithHistory("thread-machine-fails-mid-send", 1);
  using _environment = installFakeEnvironment([thread], MOVES);
  using _machines = linkedMachines();
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  // The server records the failure, with the message as it holds it, before the reply arrives.
  using _start = answerRpc(
    WS_METHODS.threadHandoffStart,
    (input: { readonly message: { readonly messageId: string; readonly text: string } }) =>
      Effect.promise(async () => {
        await setThreadHandoff(thread.id, {
          state: "failed",
          handoffId: "handoff-mid-send",
          environmentId: BOX,
          label: "Box",
          lastError: "Box refused the bundle.",
          message: {
            ...input.message,
            messageId: MessageId.make(input.message.messageId),
            attachments: [
              {
                type: "file",
                id: ChatAttachmentId.make("held-there"),
                name: "notes.txt",
                mimeType: "text/plain",
                sizeBytes: 5,
              },
            ],
          },
        });
        await vi.waitFor(() => expect(readThreadShell(threadRef)?.handoff?.state).toBe("failed"));
      }).pipe(
        Effect.andThen(
          Effect.fail(
            new ThreadHandoffError({ reason: "failed", message: "Box refused the bundle." }),
          ),
        ),
      ),
  );
  await using _app = await openThread(thread.id, "Answer 0 for thread-machine-fails-mid-send.");
  useComposerDraftStore.getState().setMachinePick(threadRef, { environmentId: BOX, label: "Box" });
  await expect.element(page.getByText("Moves to another machine on next send")).toBeVisible();

  await userEvent.click(page.getByTestId("composer-editor"));
  await userEvent.keyboard("Ship it there{Enter}");
  await vi.waitFor(() =>
    expect(useComposerDraftStore.getState().getComposerDraft(threadRef)).toMatchObject({
      prompt: "Ship it there",
      returnedMoveMessageIds: [expect.any(String)],
      machinePick: { environmentId: BOX },
    }),
  );
  // This send put back its own draft; the move's copy, whose file stayed there, did not follow.
  await expect.element(page.getByText("Box refused the bundle.").first()).toBeVisible();
  expect(document.body.textContent).not.toContain("Attach the files again");
});

it("a queued move held by Stop resumes from the composer, and editing it brings the message back", async () => {
  const thread = threadWithHistory("thread-machine-queued", 1);
  using _environment = installFakeEnvironment([thread], MOVES);
  using _machines = linkedMachines();
  const cancels: Array<unknown> = [];
  let answerCancel = () => {};
  const cancelAnswered = new Promise<void>((resolve) => (answerCancel = resolve));
  using _cancel = answerRpc(WS_METHODS.threadHandoffCancel, (input: never) => {
    cancels.push(input);
    return Effect.promise(() => cancelAnswered.then(() => setThreadHandoff(thread.id, undefined)));
  });
  await using _app = await openThread(thread.id, "Answer 0 for thread-machine-queued.");
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  // Another device queued it; this one holds no pick.
  await setThreadHandoff(thread.id, {
    state: "pending",
    handoffId: "handoff-queued",
    environmentId: BOX,
    label: "Box",
    projectId: box.projectId!,
    held: true,
    message: {
      messageId: MessageId.make("message-queued"),
      text: "Ultrathink:\nCarry on there",
      attachments: [],
    },
  });
  const row = page.getByRole("region", { name: "Queued message that moves this thread to Box" });
  await expect.element(row).toBeVisible();
  await expect.element(row.getByRole("button", { name: "Resume" })).toBeVisible();

  // Stop held it, so Resume releases it like any queued message, from the composer too.
  await expect.element(page.getByRole("button", { name: "Resume thread" })).toBeVisible();
  await row.getByRole("button", { name: "Resume" }).click();
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({ type: "queue.resume", threadId: thread.id }),
    ),
  );

  // Editing takes it out of the queue and puts what the user wrote back in the composer, after
  // a draft already there and one typed while the removal was on its way, and picks its machine.
  await userEvent.click(page.getByTestId("composer-editor"));
  await userEvent.keyboard("Also the docs");
  await row.getByRole("button", { name: "Edit queued message" }).click();
  await vi.waitFor(() =>
    expect(cancels).toEqual([{ threadId: thread.id, handoffId: "handoff-queued" }]),
  );
  await userEvent.keyboard(" and tests");
  answerCancel();
  await vi.waitFor(() =>
    expect(useComposerDraftStore.getState().getComposerDraft(threadRef)).toMatchObject({
      prompt: "Also the docs and tests\n\nCarry on there",
      machinePick: { environmentId: BOX, label: "Box", projectId: box.projectId },
    }),
  );
  await expect.element(page.getByTestId("composer-editor")).not.toHaveTextContent("Ultrathink");
});

const recordStarts = () => {
  const starts: Array<unknown> = [];
  const answer = answerRpc(
    WS_METHODS.threadHandoffStart,
    (input: Parameters<typeof queuedMove>[0]) => {
      starts.push(input);
      return Effect.succeed(queuedMove(input));
    },
  );
  return { starts, [Symbol.dispose]: () => answer[Symbol.dispose]() };
};

/** Records each cancel; one saying a client took a failed move's message back is applied. */
const recordCancels = () => {
  const cancels: Array<unknown> = [];
  const answer = answerRpc(
    WS_METHODS.threadHandoffCancel,
    (input: Parameters<typeof takeBackMoveMessage>[0]) => {
      cancels.push(input);
      return Effect.promise(() => takeBackMoveMessage(input)).pipe(Effect.as({}));
    },
  );
  return { cancels, [Symbol.dispose]: () => answer[Symbol.dispose]() };
};

const pickedMachine = (threadId: ThreadId) =>
  useComposerDraftStore.getState().getComposerDraft(scopeThreadRef(ENVIRONMENT_ID, threadId))
    ?.machinePick;

/** A thread whose agent asks a question the user may answer in their own words. */
const questionTakingAnyAnswer = (name: string) => {
  const asking = threadWithQuestion(name, "Which file should change?");
  return {
    ...asking,
    items: asking.items.map((item) =>
      item.type === "user_input_request"
        ? {
            ...item,
            questions: item.questions.map((question) => ({ ...question, allowCustomAnswer: true })),
          }
        : item,
    ),
  };
};

it("with a held pick, an answer to the agent's question still answers it here", async () => {
  const thread = questionTakingAnyAnswer("thread-machine-answer");
  using _environment = installFakeEnvironment([thread], MOVES);
  using _machines = linkedMachines();
  using moves = recordStarts();
  await using _app = await openThread(thread.id, "Which file should change?");
  useComposerDraftStore.getState().setMachinePick(scopeThreadRef(ENVIRONMENT_ID, thread.id), {
    environmentId: BOX,
    label: "Box",
  });
  await expect.element(page.getByText("Moves to another machine on next send")).toBeVisible();

  await userEvent.click(page.getByTestId("composer-editor"));
  await userEvent.keyboard("The sidebar{Enter}");
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({ type: "runtime-request.respond", threadId: thread.id }),
    ),
  );
  expect(moves.starts).toEqual([]);
  expect(pickedMachine(thread.id)).toMatchObject({ environmentId: BOX });
});

it("with a held pick, saving a queued message's edit keeps it queued here", async () => {
  const history = threadWithHistory("thread-machine-queued-edit", 2);
  const queued = { ...history.runs[1]!, status: "queued" as const, completedAt: null };
  const thread = { ...history, runs: [history.runs[0]!, queued] };
  using _environment = installFakeEnvironment([thread], MOVES);
  using _machines = linkedMachines();
  using moves = recordStarts();
  await using _app = await openThread(thread.id, "Answer 0 for thread-machine-queued-edit.");
  useComposerDraftStore.getState().setMachinePick(scopeThreadRef(ENVIRONMENT_ID, thread.id), {
    environmentId: BOX,
    label: "Box",
  });
  await expect.element(page.getByText("Moves to another machine on next send")).toBeVisible();

  await page.getByRole("button", { name: "Edit queued message" }).click();
  await expect.element(page.getByRole("button", { name: "Update queued message" })).toBeVisible();
  await userEvent.click(page.getByTestId("composer-editor"));
  await userEvent.keyboard("{ControlOrMeta>}a{/ControlOrMeta}Only the docs{Enter}");
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({ type: "queued-run.edit", runId: queued.id, text: "Only the docs" }),
    ),
  );
  expect(moves.starts).toEqual([]);
  expect(pickedMachine(thread.id)).toMatchObject({ environmentId: BOX });
});

it("a pick that links on send to a machine this app cannot reach links nothing and keeps the draft", async () => {
  const thread = threadWithHistory("thread-machine-link-unknown", 1);
  using _environment = installFakeEnvironment([thread], MOVES);
  using _machines = boxNotOffered();
  using moves = recordStarts();
  const links: Array<unknown> = [];
  using _link = answerRpc(WS_METHODS.peerLinksLink, (input: never) => {
    links.push(input);
    return Effect.never;
  });
  await using _app = await openThread(thread.id, "Answer 0 for thread-machine-link-unknown.");
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  // Linking reads and writes Box's own links, and this app has no connection to Box, nor does
  // Box offer to take the thread.
  useComposerDraftStore
    .getState()
    .setMachinePick(threadRef, { environmentId: BOX, label: "Box", linksOnSend: true });
  const machine = environmentContextRecord(BOX, "Box");
  useComposerDraftStore.getState().addEnvironmentContexts(threadRef, [machine]);
  await expect.element(page.getByText("Moves to another machine on next send")).toBeVisible();
  // The next send makes full-access links both ways, so the notice says so.
  await expect
    .element(page.getByText("· links both machines with full access", { exact: false }))
    .toBeVisible();

  await userEvent.click(page.getByTestId("composer-editor"));
  await userEvent.keyboard("Deploy from there{Enter}");
  await expect.element(page.getByText("Box can no longer take this thread.")).toBeVisible();
  await sendSettled(thread.id);
  expect(useComposerDraftStore.getState().getComposerDraft(threadRef)).toMatchObject({
    prompt: expect.stringContaining("Deploy from there"),
    environmentContexts: [machine],
    machinePick: { environmentId: BOX, linksOnSend: true },
  });
  expect(links).toEqual([]);
  expect(moves.starts).toEqual([]);
});

it("removing a queued move keeps the pick and leaves the composer empty", async () => {
  const thread = threadWithHistory("thread-machine-remove", 1);
  using _environment = installFakeEnvironment([thread], MOVES);
  using _machines = linkedMachines();
  const cancels: Array<unknown> = [];
  let answerCancel = () => {};
  const cancelAnswered = new Promise<void>((resolve) => (answerCancel = resolve));
  using _cancel = answerRpc(WS_METHODS.threadHandoffCancel, (input: never) => {
    cancels.push(input);
    return Effect.promise(() => cancelAnswered);
  });
  await using _app = await openThread(thread.id, "Answer 0 for thread-machine-remove.");
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  useComposerDraftStore.getState().setMachinePick(threadRef, { environmentId: BOX, label: "Box" });
  await setThreadHandoff(thread.id, {
    state: "pending",
    handoffId: "handoff-remove",
    environmentId: BOX,
    label: "Box",
    message: {
      messageId: MessageId.make("message-remove"),
      text: "Carry on there",
      attachments: [],
    },
  });
  const row = page.getByRole("region", { name: "Queued message that moves this thread to Box" });
  const remove = row.getByRole("button", { name: "Remove queued message" });
  await remove.click();
  await vi.waitFor(() =>
    expect(cancels).toEqual([{ threadId: thread.id, handoffId: "handoff-remove" }]),
  );
  await expect.element(remove).toBeDisabled();
  answerCancel();
  // Settled once it takes clicks again: the message went with the move, not into the composer.
  await expect.element(remove).toBeEnabled();
  const draft = useComposerDraftStore.getState().getComposerDraft(threadRef);
  expect(draft?.prompt ?? "").toBe("");
  expect(draft?.machinePick).toMatchObject({ environmentId: BOX });

  await setThreadHandoff(thread.id, undefined);
  await expect.element(row).not.toBeInTheDocument();
  await expect.element(page.getByText("Moves to another machine on next send")).toBeVisible();
  await expect.element(page.getByTestId("composer-editor")).not.toHaveTextContent("Carry on");
});

it("a held pick that can no longer go says why and sends nothing", async () => {
  const thread = threadWithHistory("thread-machine-blocked", 1);
  using _environment = installFakeEnvironment([thread], MOVES);
  using _machines = linkedMachines();
  using moves = recordStarts();
  await using _app = await openThread(thread.id, "Answer 0 for thread-machine-blocked.");
  useComposerDraftStore.getState().setMachinePick(scopeThreadRef(ENVIRONMENT_ID, thread.id), {
    environmentId: BOX,
    label: "Box",
  });
  // Another move failed, and its notice is still open.
  await setThreadHandoff(thread.id, {
    state: "failed",
    handoffId: "handoff-other",
    environmentId: BOX,
    label: "Box",
    lastError: "Box refused the bundle.",
  });

  await userEvent.click(page.getByTestId("composer-editor"));
  await userEvent.keyboard("Try it there{Enter}");
  await expect
    .element(page.getByText("Dismiss the notice of the move that failed first."))
    .toBeVisible();

  // Another move waits, such as one an agent asked for and the user accepted.
  await setThreadHandoff(thread.id, {
    state: "pending",
    handoffId: "handoff-agent",
    environmentId: BOX,
    label: "Box",
    acceptedAt: "2026-01-01T00:00:00.000Z",
  });
  await userEvent.keyboard("{Enter}");
  await expect.element(page.getByText("A move to Box is already waiting.")).toBeVisible();
  expect(moves.starts).toEqual([]);
  expect(dispatchedCommands().filter((command) => command.type === "message.dispatch")).toEqual([]);
  await expect.element(page.getByTestId("composer-editor")).toHaveTextContent("Try it there");
});

it("a pick blocked by a machine that was off goes with one send once the machine answers again", async () => {
  const thread = threadWithHistory("thread-machine-back", 1);
  using _environment = installFakeEnvironment([thread], MOVES);
  using _names = answerRpc(WS_METHODS.peerLinksNames, () =>
    Effect.succeed({ links: [{ environmentId: BOX, label: "Box" }] }),
  );
  let answering = false;
  using _options = answerRpc(WS_METHODS.threadHandoffOptions, () =>
    Effect.succeed({ options: [answering ? box : { ...box, reason: "Not answering right now." }] }),
  );
  using moves = recordStarts();
  await using _app = await openThread(thread.id, "Answer 0 for thread-machine-back.");
  useComposerDraftStore.getState().setMachinePick(scopeThreadRef(ENVIRONMENT_ID, thread.id), {
    environmentId: BOX,
    label: "Box",
  });

  await userEvent.click(page.getByTestId("composer-editor"));
  await userEvent.keyboard("Try it there{Enter}");
  await expect.element(page.getByText("Not answering right now.")).toBeVisible();
  await sendSettled(thread.id);
  expect(moves.starts).toEqual([]);

  // Box is back. The answer this app holds still says it is off, so the send asks again first.
  answering = true;
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() =>
    expect(moves.starts).toEqual([expect.objectContaining({ environmentId: BOX })]),
  );
});

/** Box is off; once `comeBack` is called, each ask waits until the test releases its answer. */
const boxOffThenWaiting = () => {
  let back: { asked: number; answer: Promise<void>; release: () => void } | null = null;
  const names = answerRpc(WS_METHODS.peerLinksNames, () =>
    Effect.succeed({ links: [{ environmentId: BOX, label: "Box" }] }),
  );
  const options = answerRpc(WS_METHODS.threadHandoffOptions, () => {
    const waiting = back;
    if (waiting === null) {
      return Effect.succeed({ options: [{ ...box, reason: "Not answering right now." }] });
    }
    waiting.asked += 1;
    return Effect.promise(() => waiting.answer).pipe(Effect.as({ options: [box] }));
  });
  return {
    comeBack: () => {
      let release = () => {};
      const answer = new Promise<void>((resolve) => {
        release = resolve;
      });
      back = { asked: 0, answer, release };
      return back;
    },
    [Symbol.dispose]: () => {
      names[Symbol.dispose]();
      options[Symbol.dispose]();
    },
  };
};

it.each([
  { name: "a message edited", change: "text" as const },
  { name: "a message given an image still being prepared", change: "image" as const },
  { name: "a pick cleared", change: "pick" as const },
])("$name while the machines are asked again is not sent", async ({ change }) => {
  const thread = threadWithHistory(`thread-machine-wait-${change}`, 1);
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  const imagesKey = composerTargetKey(threadRef);
  using _environment = installFakeEnvironment([thread], MOVES);
  using machines = boxOffThenWaiting();
  using moves = recordStarts();
  using _images = { [Symbol.dispose]: () => cancelPreparingComposerImages(imagesKey) };
  await using _app = await openThread(thread.id, `Answer 0 for ${thread.id}.`);
  useComposerDraftStore.getState().setMachinePick(threadRef, { environmentId: BOX, label: "Box" });

  await userEvent.click(page.getByTestId("composer-editor"));
  await userEvent.keyboard("Try it there{Enter}");
  await expect.element(page.getByText("Not answering right now.")).toBeVisible();
  await sendSettled(thread.id);

  // The send took its message before it asked the machines again; what changes while it
  // waits is not what it holds.
  const back = machines.comeBack();
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(back.asked).toBeGreaterThan(0));
  if (change === "pick") useComposerDraftStore.getState().setMachinePick(threadRef, null);
  else if (change === "text") await userEvent.keyboard(" plus a correction");
  else {
    // A pasted image is compressed before it joins the draft; the draft itself has not changed.
    addPreparingComposerImages(imagesKey, [
      { id: "pasted", name: "pasted.png", file: new File(["png"], "pasted.png"), hidden: false },
    ]);
  }
  back.release();
  await sendSettled(thread.id);

  expect(moves.starts).toEqual([]);
  expect(dispatchedCommands().filter((command) => command.type === "message.dispatch")).toEqual([]);
  await expect
    .element(page.getByTestId("composer-editor"))
    .toHaveTextContent(change === "text" ? "Try it there plus a correction" : "Try it there");
  const changed = page.getByText(
    "Draft changed while preparing this message. Review it and send again.",
  );
  // An edit is told why nothing went; a cleared pick has nothing left to say.
  if (change === "pick") {
    await expect.element(changed).not.toBeInTheDocument();
    await expect.element(page.getByText("Not answering right now.")).not.toBeInTheDocument();
  } else await expect.element(changed).toBeVisible();
});

it("reopening the picker asks the machines again", async () => {
  const thread = threadWithHistory("thread-machine-reopen", 1);
  using _environment = installFakeEnvironment([thread], MOVES);
  using _names = answerRpc(WS_METHODS.peerLinksNames, () =>
    Effect.succeed({ links: [{ environmentId: BOX, label: "Box" }] }),
  );
  let answering = false;
  using _options = answerRpc(WS_METHODS.threadHandoffOptions, () =>
    Effect.succeed({ options: [answering ? box : { ...box, reason: "Not answering right now." }] }),
  );
  await using _app = await openThread(thread.id, "Answer 0 for thread-machine-reopen.");
  const picker = page.getByRole("combobox", { name: /^Run on/ });
  const boxRow = page.getByRole("option", { name: /Box/ });

  await picker.click();
  await expect.element(boxRow).toHaveAttribute("aria-disabled", "true");
  await userEvent.keyboard("{Escape}");
  await expect.element(boxRow).not.toBeInTheDocument();

  answering = true;
  await picker.click();
  await expect.element(page.getByText("Not answering right now.")).not.toBeInTheDocument();
  await expect.element(boxRow).not.toHaveAttribute("aria-disabled", "true");
});

it("a move's message that comes back during another send is taken back once that send settles", async () => {
  const thread = threadWithHistory("thread-machine-back-during-send", 1);
  using _environment = installFakeEnvironment([thread], {
    ...MOVES,
    holdCommand: (command) => command.type === "message.dispatch",
  });
  using _machines = linkedMachines();
  using acks = recordCancels();
  await using _app = await openThread(thread.id, "Answer 0 for thread-machine-back-during-send.");

  await userEvent.click(page.getByTestId("composer-editor"));
  await userEvent.keyboard("Plain message{Enter}");
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({ type: "message.dispatch" }),
    ),
  );
  // Another device's move failed and handed its message back while this send waits.
  await setThreadHandoff(
    thread.id,
    failedMove("handoff-elsewhere", {
      message: { messageId: "message-elsewhere", text: "From the other device" },
    }),
  );
  await expect.element(page.getByText("Box refused handoff-elsewhere.")).toBeVisible();
  expect(acks.cancels).toEqual([]);

  await rejectPendingCommand("The server said no.");
  await vi.waitFor(() =>
    expect(draftOf(thread.id)?.prompt ?? "").toContain("From the other device"),
  );
  expect(acks.cancels).toEqual([
    { threadId: thread.id, handoffId: "handoff-elsewhere", messageId: "message-elsewhere" },
  ]);
});

it("a start that answers with a failed move gives the whole draft back and sending again retries", async () => {
  const thread = threadWithHistory("thread-machine-start-failed", 1);
  using _environment = installFakeEnvironment([thread], MOVES);
  using _machines = linkedMachines();
  using _acks = recordCancels();
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  const starts: Array<unknown> = [];
  // The move failed before the start answered, so the start answers with the failed move.
  using _start = answerRpc(
    WS_METHODS.threadHandoffStart,
    (input: { readonly message: { readonly messageId: string; readonly text: string } }) =>
      Effect.promise(async () => {
        starts.push(input);
        const failed = {
          state: "failed" as const,
          handoffId: "handoff-start-failed",
          environmentId: BOX,
          label: "Box",
          lastError: "Background subagents are still working in this thread.",
          message: {
            ...input.message,
            messageId: MessageId.make(input.message.messageId),
            attachments: [],
          },
        };
        await setThreadHandoff(thread.id, failed);
        return failed;
      }),
  );
  await using _app = await openThread(thread.id, "Answer 0 for thread-machine-start-failed.");
  useComposerDraftStore.getState().setMachinePick(threadRef, { environmentId: BOX, label: "Box" });
  await expect.element(page.getByText("Moves to another machine on next send")).toBeVisible();

  await userEvent.click(page.getByTestId("composer-editor"));
  await userEvent.keyboard("Wrap it up there{Enter}");
  await vi.waitFor(() =>
    expect(useComposerDraftStore.getState().getComposerDraft(threadRef)).toMatchObject({
      prompt: "Wrap it up there",
      returnedMoveMessageIds: [expect.any(String)],
      machinePick: { environmentId: BOX },
    }),
  );
  // The thread let the message go and says it carried one; Enter sends it again at once.
  await vi.waitFor(() =>
    expect(readThreadShell(threadRef)?.handoff).toMatchObject({ messageReturned: true }),
  );
  await expect.element(page.getByRole("button", { name: "Try again" })).not.toBeInTheDocument();
  await userEvent.click(page.getByTestId("composer-editor"));
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() =>
    expect(starts).toEqual([
      expect.anything(),
      expect.objectContaining({
        environmentId: BOX,
        message: expect.objectContaining({ text: "Wrap it up there" }),
      }),
    ]),
  );
});

it("a start that fails while the server holds its message leaves the message with the move", async () => {
  const thread = threadWithHistory("thread-machine-error-first", 1);
  using _environment = installFakeEnvironment([thread], MOVES);
  using _machines = linkedMachines();
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  // The server queued the move with the message, and its reply is lost before the shell says so.
  let answered = false;
  using _start = answerRpc(
    WS_METHODS.threadHandoffStart,
    (input: { readonly message: { readonly messageId: string; readonly text: string } }) =>
      Effect.sync(() => (answered = true)).pipe(
        Effect.andThen(
          Effect.promise(() =>
            setThreadHandoff(
              thread.id,
              {
                state: "pending",
                handoffId: "handoff-error-first",
                environmentId: BOX,
                label: "Box",
                message: {
                  ...input.message,
                  messageId: MessageId.make(input.message.messageId),
                  attachments: [],
                },
              },
              { deliver: false },
            ),
          ),
        ),
        Effect.andThen(
          Effect.fail(
            new ThreadHandoffError({
              reason: "failed",
              message: "The connection dropped.",
            }),
          ),
        ),
      ),
  );
  await using _app = await openThread(thread.id, "Answer 0 for thread-machine-error-first.");
  useComposerDraftStore.getState().setMachinePick(threadRef, { environmentId: BOX, label: "Box" });
  await expect.element(page.getByText("Moves to another machine on next send")).toBeVisible();

  await userEvent.click(page.getByTestId("composer-editor"));
  await userEvent.keyboard("Just once{Enter}");
  await vi.waitFor(() => expect(answered).toBe(true));
  await sendSettled(thread.id);
  expect(readThreadShell(threadRef)?.handoff?.state).toBeUndefined();
  // The shell has not caught up, yet the message stays with the move: sending it again here
  // would send it twice.
  await expect.element(page.getByText("The connection dropped.")).not.toBeInTheDocument();
  await expect.element(page.getByTestId("composer-editor")).not.toHaveTextContent("Just once");
  expect(useComposerDraftStore.getState().getComposerDraft(threadRef)?.prompt ?? "").toBe("");
});

it("a failed move's message comes back on a device that did not send it, beside its draft", async () => {
  const thread = threadWithHistory("thread-machine-follow", 1);
  using _environment = installFakeEnvironment([thread], MOVES);
  using _machines = linkedMachines();
  using acks = recordCancels();
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  await using _app = await openThread(thread.id, "Answer 0 for thread-machine-follow.");
  await userEvent.click(page.getByTestId("composer-editor"));
  await userEvent.keyboard("My own draft");
  const followed = {
    state: "failed" as const,
    handoffId: "handoff-follow",
    environmentId: BOX,
    label: "Box",
    lastError: "Box refused the bundle.",
    projectId: box.projectId!,
    message: {
      messageId: MessageId.make("message-follow"),
      text: "Run it there",
      attachments: [
        {
          type: "file" as const,
          id: ChatAttachmentId.make("held-there"),
          name: "notes.txt",
          mimeType: "text/plain",
          sizeBytes: 5,
        },
      ],
    },
  };
  await setThreadHandoff(thread.id, followed);
  await vi.waitFor(() =>
    expect(useComposerDraftStore.getState().getComposerDraft(threadRef)).toMatchObject({
      prompt: "My own draft\n\nRun it there",
      returnedMoveMessageIds: ["message-follow"],
      machinePick: { environmentId: BOX, label: "Box", projectId: box.projectId },
    }),
  );
  await expect.element(page.getByText("Attach the files again")).toBeVisible();
  // Taken back here, so the thread can let it go.
  await vi.waitFor(() =>
    expect(acks.cancels).toContainEqual({
      threadId: thread.id,
      handoffId: "handoff-follow",
      messageId: "message-follow",
    }),
  );

  // Let go, the move still says it carried a message: sending retries it, not "Try again".
  await vi.waitFor(() =>
    expect(readThreadShell(threadRef)?.handoff).toMatchObject({ messageReturned: true }),
  );
  await expect.element(page.getByText("Box refused the bundle.")).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Try again" })).not.toBeInTheDocument();
  // A view that shows the message again brings back nothing.
  await setThreadHandoff(thread.id, followed);
  await deliverProbe(thread.id);
  expect(useComposerDraftStore.getState().getComposerDraft(threadRef)).toMatchObject({
    prompt: "My own draft\n\nRun it there\n\nPROBE",
    returnedMoveMessageIds: ["message-follow", "message-probe"],
  });
  expect(pickedMachine(thread.id)).toMatchObject({ environmentId: BOX });

  // The thread moved from elsewhere: this device's pick goes.
  await setThreadHandoff(thread.id, {
    state: "departed",
    handoffId: "handoff-follow-2",
    environmentId: BOX,
    label: "Box",
    threadId: thread.id,
  });
  await vi.waitFor(() => expect(pickedMachine(thread.id)).toBeUndefined());
  expect(
    useComposerDraftStore.getState().getComposerDraft(threadRef)?.returnedMoveMessageIds,
  ).toBeUndefined();
});

it("the machine chip is the composer's one machine control, just before the model picker", async () => {
  const thread = threadWithHistory("thread-machine-footer", 1);
  using _environment = installFakeEnvironment([thread], MOVES);
  using _machines = linkedMachines();
  // The strip under the composer shows too, so a machine control left in it would be counted.
  await using _app = await openThread(thread.id, "Answer 0 for thread-machine-footer.", {
    persistComposerContextStrip: true,
  });
  const chip = page.getByRole("combobox", { name: "Run on: Render scenarios" });
  await expect.element(chip).toBeVisible();
  await expect
    .element(page.elementLocator(document.querySelector('[data-slot="composer-context-strip"]')!))
    .toBeVisible();
  const footer = document.querySelector('[data-chat-composer-footer-controls="true"]');
  const model = footer?.querySelector('[data-composer-shortcut~="composer.effort"]');
  expect(footer?.contains(chip.element())).toBe(true);
  expect(model).toBeTruthy();
  expect(chip.element().compareDocumentPosition(model!) & Node.DOCUMENT_POSITION_FOLLOWING).toBe(
    Node.DOCUMENT_POSITION_FOLLOWING,
  );
  // Nothing under the composer names the machine a second time.
  expect(document.querySelectorAll('[data-composer-shortcut~="composer.host"]')).toHaveLength(1);
  // The footer's controls collapse with the chip counted beside the model picker.
  const controls = footer as HTMLElement;
  const measured = measureRestingComposerControls(controls)!;
  expect(measured.naturalFixedWidth).toBeGreaterThanOrEqual(
    chip.element().getBoundingClientRect().width +
      (model as HTMLElement).getBoundingClientRect().width,
  );
  // The chip never shrinks below its icon and padding.
  expect((chip.element() as HTMLElement).classList).toContain("min-w-8");
});

it("a crushed machine chip still counts at its whole name, and at least its icon", () => {
  // Styled inline: the browser tests load no Tailwind, so the chip's classes are not applied.
  const controls = document.createElement("div");
  controls.style.cssText = "display:flex;column-gap:4px;width:200px";
  controls.innerHTML = `
    <button data-composer-machine-control style="display:inline-flex;min-width:32px;max-width:48px;padding:0 8px;flex-shrink:1">
      <span data-composer-control-label style="display:block;overflow:hidden;white-space:nowrap;max-width:160px">Render scenarios box</span>
    </button>
    <button data-chat-provider-model-picker style="min-width:52px;width:100px;flex-shrink:0">Model</button>`;
  document.body.append(controls);
  try {
    const machine = controls.querySelector<HTMLElement>("[data-composer-machine-control]")!;
    const label = machine.querySelector<HTMLElement>("[data-composer-control-label]")!;
    const measured = measureRestingComposerControls(controls)!;
    // Natural: the crushed chip plus what its name lost; minimum: only its icon and padding.
    expect(measured.naturalFixedWidth).toBeCloseTo(
      machine.getBoundingClientRect().width + label.scrollWidth - label.clientWidth + 4 + 100,
      0,
    );
    expect(measured.minimumFixedWidth).toBe(32 + 4 + 52);
  } finally {
    controls.remove();
  }
});

it("Keep it here and picking this machine both clear the pick", async () => {
  const thread = threadWithHistory("thread-machine-keep", 1);
  using _environment = installFakeEnvironment([thread], MOVES);
  using _machines = linkedMachines();
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  await using _app = await openThread(thread.id, "Answer 0 for thread-machine-keep.");
  useComposerDraftStore.getState().setMachinePick(threadRef, { environmentId: BOX, label: "Box" });
  await page.getByRole("button", { name: "Keep it here" }).click();
  await vi.waitFor(() => expect(pickedMachine(thread.id)).toBeUndefined());
  await expect
    .element(page.getByText("Moves to another machine on next send"))
    .not.toBeInTheDocument();

  useComposerDraftStore.getState().setMachinePick(threadRef, { environmentId: BOX, label: "Box" });
  await page.getByRole("combobox", { name: /^Run on/ }).click();
  await page.getByRole("option", { name: "Render scenarios" }).click();
  await vi.waitFor(() => expect(pickedMachine(thread.id)).toBeUndefined());
});

it("with a held pick, chips are checked against what the machine can read, as far as this app can tell", async () => {
  const thread = threadWithHistory("thread-machine-chips", 1);
  using _environment = installFakeEnvironment([thread], MOVES);
  using _machines = boxNotOffered();
  using moves = recordStarts();
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  await using _app = await openThread(thread.id, "Answer 0 for thread-machine-chips.");
  useComposerDraftStore
    .getState()
    .addThreadContexts(threadRef, [
      threadContextRecord(
        scopeThreadRef(ENVIRONMENT_ID, ThreadId.make("thread-other")),
        "Other work",
      ),
    ]);
  // This app is connected only to the thread's machine, so it cannot read Box's links. A thread
  // on the thread's own machine is let through: the send gets past the chip to the pick itself,
  // which Box cannot take.
  useComposerDraftStore.getState().setMachinePick(threadRef, { environmentId: BOX, label: "Box" });
  await userEvent.click(page.getByTestId("composer-editor"));
  await userEvent.keyboard("Compare with it{Enter}");
  await expect.element(page.getByText("Box can no longer take this thread.")).toBeVisible();
  await expect
    .element(page.getByText("Attached thread is on another machine"))
    .not.toBeInTheDocument();
  await sendSettled(thread.id);

  // A thread on a third machine cannot be checked from here, so it is refused before anything.
  useComposerDraftStore
    .getState()
    .addThreadContexts(threadRef, [
      threadContextRecord(
        scopeThreadRef(EnvironmentId.make("environment-vps"), ThreadId.make("thread-vps")),
        "VPS work",
      ),
    ]);
  await userEvent.keyboard("{Enter}");
  await expect.element(page.getByText("Attached thread is on another machine")).toBeVisible();
  await expect
    .element(
      page.getByText('This app can\'t check whether Box can read "VPS work". Remove it to send.'),
    )
    .toBeVisible();
  expect(moves.starts).toEqual([]);
});

it("the queued move offers Edit and Remove only to who may move the thread, and Resume only to who may run it", async () => {
  const thread = threadWithHistory("thread-machine-queued-viewer", 1);
  using _environment = installFakeEnvironment([thread], MOVES);
  using _machines = linkedMachines();
  const fakeFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const response = await fakeFetch(input, init);
    if (
      new URL(input instanceof Request ? input.url : String(input), window.location.href)
        .pathname !== "/api/auth/session"
    ) {
      return response;
    }
    const session = await response.json();
    return Response.json({
      ...session,
      scopes: session.scopes.filter((scope: string) => scope !== AuthOrchestrationOperateScope),
    });
  };
  using _session = {
    [Symbol.dispose]: () => {
      globalThis.fetch = fakeFetch;
      refreshSession();
    },
  };
  await using _app = await openThread(thread.id, "Answer 0 for thread-machine-queued-viewer.");
  refreshSession();
  await setThreadHandoff(thread.id, {
    state: "pending",
    handoffId: "handoff-viewer",
    environmentId: BOX,
    label: "Box",
    held: true,
    message: {
      messageId: MessageId.make("message-viewer"),
      text: "Carry on there",
      attachments: [],
    },
  });
  const row = page.getByRole("region", { name: "Queued message that moves this thread to Box" });
  await expect.element(row).toBeVisible();
  await expect.element(row.getByText("Carry on there")).toBeVisible();
  for (const name of ["Resume", "Edit queued message", "Remove queued message"]) {
    await expect.element(row.getByRole("button", { name })).not.toBeInTheDocument();
  }
});

it("a viewer who may not move the thread gets no failed move's message back and lets nothing go", async () => {
  const thread = threadWithHistory("thread-machine-follow-viewer", 1);
  using _environment = installFakeEnvironment([thread], MOVES);
  using _machines = linkedMachines();
  using acks = recordCancels();
  const fakeFetch = globalThis.fetch;
  let dropped: string | null = AuthOrchestrationOperateScope;
  globalThis.fetch = async (input, init) => {
    const response = await fakeFetch(input, init);
    if (
      new URL(input instanceof Request ? input.url : String(input), window.location.href)
        .pathname !== "/api/auth/session"
    ) {
      return response;
    }
    const session = await response.json();
    return Response.json({
      ...session,
      scopes: session.scopes.filter((scope: string) => scope !== dropped),
    });
  };
  using _session = {
    [Symbol.dispose]: () => {
      globalThis.fetch = fakeFetch;
      refreshSession();
    },
  };
  await using _app = await openThread(thread.id, "Answer 0 for thread-machine-follow-viewer.");
  refreshSession();
  // The machine control goes once the session says this viewer may not move the thread.
  await expect.element(page.getByRole("combobox", { name: /^Run on/ })).not.toBeInTheDocument();
  await setThreadHandoff(
    thread.id,
    failedMove("handoff-viewer-a", { message: { messageId: "message-viewer-a", text: "First" } }),
  );
  await expect.element(page.getByText("Box refused handoff-viewer-a.")).toBeVisible();
  // A later move rendered means the follower has run for the first.
  await setThreadHandoff(
    thread.id,
    failedMove("handoff-viewer-b", { message: { messageId: "message-viewer-b", text: "Second" } }),
  );
  await expect.element(page.getByText("Box refused handoff-viewer-b.")).toBeVisible();
  expect(draftOf(thread.id)?.prompt ?? "").toBe("");
  expect(draftOf(thread.id)?.returnedMoveMessageIds).toBeUndefined();
  expect(pickedMachine(thread.id)).toBeUndefined();
  expect(acks.cancels).toEqual([]);

  // Given the right to move it, the same viewer takes the message back.
  dropped = null;
  refreshSession();
  await vi.waitFor(() => expect(draftOf(thread.id)?.prompt).toBe("Second"));
  await vi.waitFor(() =>
    expect(acks.cancels).toEqual([
      { threadId: thread.id, handoffId: "handoff-viewer-b", messageId: "message-viewer-b" },
    ]),
  );
});

it("the draft's permission mode is set on the thread before its message moves it", async () => {
  const thread = threadWithHistory("thread-machine-mode", 1);
  using _environment = installFakeEnvironment([thread], MOVES);
  using _machines = linkedMachines();
  const commandsAtStart: Array<ReadonlyArray<string>> = [];
  using _start = answerRpc(
    WS_METHODS.threadHandoffStart,
    (input: Parameters<typeof queuedMove>[0]) => {
      commandsAtStart.push(dispatchedCommands().map((command) => command.type));
      return Effect.succeed(queuedMove(input));
    },
  );
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  await using _app = await openThread(thread.id, "Answer 0 for thread-machine-mode.");
  refreshSession();
  const drafts = useComposerDraftStore.getState();
  drafts.setMachinePick(threadRef, { environmentId: BOX, label: "Box" });
  await expect.element(page.getByText("Moves to another machine on next send")).toBeVisible();
  drafts.setRuntimeMode(threadRef, "approval-required");
  await vi.waitFor(() =>
    expect(useComposerDraftStore.getState().getComposerDraft(threadRef)?.runtimeMode).toBe(
      "approval-required",
    ),
  );
  await userEvent.click(page.getByTestId("composer-editor"));
  await userEvent.keyboard("Ask before editing there{Enter}");
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({
        type: "thread.runtime-mode.set",
        threadId: thread.id,
        runtimeMode: "approval-required",
      }),
    ),
  );
  // The mode is the thread's before the move starts, so it moves with it.
  await vi.waitFor(() => expect(commandsAtStart).toHaveLength(1));
  expect(commandsAtStart[0]).toContain("thread.runtime-mode.set");
});

/** A thread the move reached whose message could not start there, as the import records it. */
const notSentThread = (name: string) => {
  const thread = { ...threadWithHistory(name, 1), runs: [] };
  const messageId = threadMoveUserMessageId(thread.id);
  const at = thread.items[0]!.updatedAt;
  const item = {
    threadId: thread.id,
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    title: null,
    startedAt: at,
    completedAt: at,
    updatedAt: at,
    status: "failed" as const,
  };
  const deliver = async () => {
    await emitThreadEvent(thread.id, {
      type: "message.updated",
      payload: {
        createdBy: "user",
        creationSource: "mcp",
        id: messageId,
        threadId: thread.id,
        runId: null,
        nodeId: null,
        role: "user",
        text: "Run the e2e suite there",
        attachments: [],
        streaming: false,
        createdAt: at,
        updatedAt: at,
      },
    });
    // The message's own row, failed, as the import writes it before the error.
    await emitThreadEvent(thread.id, {
      type: "turn-item.updated",
      payload: {
        ...item,
        id: TurnItemId.make(`${name}:message`),
        ordinal: 10,
        createdBy: "user",
        creationSource: "mcp",
        type: "user_message",
        messageId,
        inputIntent: "turn_start",
        text: "Run the e2e suite there",
        attachments: [],
      },
    });
    await emitThreadEvent(thread.id, {
      type: "turn-item.updated",
      payload: {
        ...item,
        id: TurnItemId.make(`${name}:not-sent`),
        ordinal: 11,
        type: "error",
        failure: {
          class: "validation_error",
          message: "Not sent: GPT-5.4 is not available here.",
          code: THREAD_MOVE_MESSAGE_NOT_SENT_CODE,
          retryable: true,
        },
      },
    });
  };
  return { thread, deliver };
};

// The session's grants are kept between renders; ask for them again.
const refreshSession = () =>
  appAtomRegistry.refresh(environmentSession.sessionStateAtom(ENVIRONMENT_ID));

it("Send again sends the moved message with the composer's model, given the right to start turns", async () => {
  // Without the right to start turns, there is no Send again.
  {
    const { thread, deliver } = notSentThread("thread-machine-resend-denied");
    using _environment = installFakeEnvironment([thread], MOVES);
    const fakeFetch = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const response = await fakeFetch(input, init);
      if (
        new URL(input instanceof Request ? input.url : String(input), window.location.href)
          .pathname !== "/api/auth/session"
      ) {
        return response;
      }
      const session = await response.json();
      return Response.json({
        ...session,
        scopes: session.scopes.filter((scope: string) => scope !== AuthOrchestrationOperateScope),
      });
    };
    using _session = {
      [Symbol.dispose]: () => {
        globalThis.fetch = fakeFetch;
        refreshSession();
      },
    };
    await using _app = await openThread(thread.id, "Answer 0 for thread-machine-resend-denied.");
    refreshSession();
    await deliver();
    await expect.element(page.getByText(/GPT-5.4 is not available here/)).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Send again" })).not.toBeInTheDocument();
  }

  const { thread, deliver } = notSentThread("thread-machine-resend");
  using _environment = installFakeEnvironment([thread], MOVES);
  await using _app = await openThread(thread.id, "Answer 0 for thread-machine-resend.");
  refreshSession();
  await deliver();
  // The thread's model is the one that failed; the user picked another in the composer.
  const picked = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.5" };
  useComposerDraftStore
    .getState()
    .setModelSelection(scopeThreadRef(ENVIRONMENT_ID, thread.id), picked, { explicit: true });
  await page.getByRole("button", { name: "Send again" }).click();
  // Every device derives the same ids, so a second device's try replays this one.
  const resend = threadMoveResendIds(thread.id, picked);
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({
        type: "message.dispatch",
        threadId: thread.id,
        commandId: resend.commandId,
        messageId: resend.messageId,
        text: "Run the e2e suite there",
        modelSelection: expect.objectContaining({ model: "gpt-5.5" }),
      }),
    ),
  );
});

/** The failed move the server records for a start, with the message as it holds it. */
const failedMove = (
  handoffId: string,
  input: { readonly message: { readonly messageId: string; readonly text: string } },
) => ({
  state: "failed" as const,
  handoffId,
  environmentId: BOX,
  label: "Box",
  lastError: `Box refused ${handoffId}.`,
  message: {
    ...input.message,
    messageId: MessageId.make(input.message.messageId),
    attachments: [],
  },
});

const draftOf = (threadId: ThreadId) =>
  useComposerDraftStore.getState().getComposerDraft(scopeThreadRef(ENVIRONMENT_ID, threadId));

/**
 * Delivers one more failed move whose message is a probe, and waits for it in the draft: React
 * runs the effects of every earlier update before this one, so the draft has followed them all.
 */
const deliverProbe = async (threadId: ThreadId) => {
  await setThreadHandoff(
    threadId,
    failedMove("handoff-probe", { message: { messageId: "message-probe", text: "PROBE" } }),
  );
  await vi.waitFor(() => expect(draftOf(threadId)?.prompt ?? "").toMatch(/PROBE$/));
};

/** Delivers the thread's failed move as the server holds it, then a probe after it. */
const deliverMove = async (threadId: ThreadId, handoff: ReturnType<typeof failedMove>) => {
  await setThreadHandoff(threadId, handoff);
  await expect.element(page.getByText(handoff.lastError)).toBeVisible();
  await deliverProbe(threadId);
};

it("a start that answers with a failed move before the thread hears of it gives the message back once", async () => {
  const thread = threadWithHistory("thread-race-one", 1);
  using _environment = installFakeEnvironment([thread], MOVES);
  using _machines = linkedMachines();
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  let failed: ReturnType<typeof failedMove> | undefined;
  using _start = answerRpc(
    WS_METHODS.threadHandoffStart,
    (input: Parameters<typeof failedMove>[1]) =>
      Effect.promise(async () => {
        failed = failedMove("handoff-race-one", input);
        // The answer beats the thread's update.
        await setThreadHandoff(thread.id, failed, { deliver: false });
        return failed;
      }),
  );
  await using _app = await openThread(thread.id, "Answer 0 for thread-race-one.");
  useComposerDraftStore.getState().setMachinePick(threadRef, { environmentId: BOX, label: "Box" });
  await expect.element(page.getByText("Moves to another machine on next send")).toBeVisible();
  await userEvent.click(page.getByTestId("composer-editor"));
  await userEvent.keyboard("Wrap it up there{Enter}");
  await vi.waitFor(() => expect(failed).toBeDefined());
  await sendSettled(thread.id);
  await deliverMove(thread.id, failed!);
  expect(draftOf(thread.id)).toMatchObject({
    prompt: "Wrap it up there\n\nPROBE",
    returnedMoveMessageIds: [failed!.message.messageId, "message-probe"],
  });
});

it("a start that errors while the server already failed the move gives the message back once", async () => {
  const thread = threadWithHistory("thread-race-two", 1);
  using _environment = installFakeEnvironment([thread], MOVES);
  using _machines = linkedMachines();
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  let failed: ReturnType<typeof failedMove> | undefined;
  using _start = answerRpc(
    WS_METHODS.threadHandoffStart,
    (input: Parameters<typeof failedMove>[1]) =>
      Effect.promise(async () => {
        failed = failedMove("handoff-race-two", input);
        await setThreadHandoff(thread.id, failed, { deliver: false });
      }).pipe(
        Effect.andThen(
          Effect.fail(
            new ThreadHandoffError({ reason: "failed", message: "Box refused the bundle." }),
          ),
        ),
      ),
  );
  await using _app = await openThread(thread.id, "Answer 0 for thread-race-two.");
  useComposerDraftStore.getState().setMachinePick(threadRef, { environmentId: BOX, label: "Box" });
  await expect.element(page.getByText("Moves to another machine on next send")).toBeVisible();
  await userEvent.click(page.getByTestId("composer-editor"));
  await userEvent.keyboard("Ship it there{Enter}");
  await vi.waitFor(() => expect(failed).toBeDefined());
  await sendSettled(thread.id);
  await deliverMove(thread.id, failed!);
  expect(draftOf(thread.id)?.prompt).toBe("Ship it there\n\nPROBE");
});

it("retrying a returned message whose retry fails before the thread hears of it keeps one copy", async () => {
  const thread = threadWithHistory("thread-race-three", 1);
  using _environment = installFakeEnvironment([thread], MOVES);
  using _machines = linkedMachines();
  await using _app = await openThread(thread.id, "Answer 0 for thread-race-three.");
  // An earlier move failed and its message came back here.
  await setThreadHandoff(thread.id, {
    ...failedMove("handoff-first", { message: { messageId: "message-first", text: "First try" } }),
  });
  await vi.waitFor(() =>
    expect(draftOf(thread.id)).toMatchObject({
      prompt: "First try",
      returnedMoveMessageIds: ["message-first"],
    }),
  );
  let failed: ReturnType<typeof failedMove> | undefined;
  using _start = answerRpc(
    WS_METHODS.threadHandoffStart,
    (input: Parameters<typeof failedMove>[1]) =>
      Effect.promise(async () => {
        failed = failedMove("handoff-second", input);
        await setThreadHandoff(thread.id, failed, { deliver: false });
        return failed;
      }),
  );
  await userEvent.click(page.getByTestId("composer-editor"));
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(failed).toBeDefined());
  await sendSettled(thread.id);
  await deliverMove(thread.id, failed!);
  expect(draftOf(thread.id)?.prompt).toBe("First try\n\nPROBE");
});

it("Keep it here acts only when the thread's own read shows the same move as its shell", async () => {
  const thread = threadWithHistory("thread-machine-banner-mismatch", 1);
  using _environment = installFakeEnvironment([thread], MOVES);
  using _machines = linkedMachines();
  const cancels: Array<unknown> = [];
  using _cancel = answerRpc(WS_METHODS.threadHandoffCancel, (input: never) => {
    cancels.push(input);
    return Effect.promise(() => setThreadHandoff(thread.id, undefined));
  });
  await using _app = await openThread(thread.id, "Answer 0 for thread-machine-banner-mismatch.");
  const pendingMove = (handoffId: string, text: string) => ({
    state: "pending" as const,
    handoffId,
    environmentId: BOX,
    label: "Box",
    message: { messageId: MessageId.make(`message-${handoffId}`), text, attachments: [] },
  });
  await setThreadHandoff(thread.id, pendingMove("handoff-older", "Older message"));
  // The shell has moved on to a newer move; the thread's own read still shows the older one.
  await setThreadHandoff(thread.id, pendingMove("handoff-newer", "Newer message"), {
    deliver: false,
  });
  await updateShellThread(thread.id, {});
  const banner = page.getByRole("button", { name: "Keep it here" });
  await expect.element(banner).toBeDisabled();
  expect(cancels).toEqual([]);

  // Once both show the newer move, it cancels that one and brings its message back.
  await setThreadHandoff(thread.id, pendingMove("handoff-newer", "Newer message"));
  await expect.element(banner).toBeEnabled();
  await banner.click();
  await vi.waitFor(() =>
    expect(cancels).toEqual([{ threadId: thread.id, handoffId: "handoff-newer" }]),
  );
  await vi.waitFor(() => expect(draftOf(thread.id)?.prompt).toBe("Newer message"));
});

it("with a held pick, /clear starts a fresh session here and moves nothing", async () => {
  const thread = threadWithHistory("thread-machine-clear", 1);
  using _environment = installFakeEnvironment([thread], MOVES);
  using _machines = linkedMachines();
  using moves = recordStarts();
  await using _app = await openThread(thread.id, "Answer 0 for thread-machine-clear.");
  refreshSession();
  useComposerDraftStore.getState().setMachinePick(scopeThreadRef(ENVIRONMENT_ID, thread.id), {
    environmentId: BOX,
    label: "Box",
  });
  await expect.element(page.getByText("Moves to another machine on next send")).toBeVisible();
  await userEvent.click(page.getByTestId("composer-editor"));
  await cdp().send("Input.insertText", { text: "/clear " });
  await userEvent.keyboard("{Enter}");
  await expect.element(page.getByText("Your next message starts a fresh session")).toBeVisible();
  await sendSettled(thread.id);
  expect(moves.starts).toEqual([]);
  expect(pickedMachine(thread.id)).toMatchObject({ environmentId: BOX });
});

// A waiting approval leaves `/clear` no fresh session to arm, so it reaches the send as a message.
it("with a held pick, /clear while an approval waits stays here and moves nothing", async () => {
  const asking = threadWithHistory("thread-machine-clear-approval", 1);
  const thread = {
    ...asking,
    runtimeRequests: [
      {
        id: RuntimeRequestId.make("thread-machine-clear-approval-request"),
        nodeId: NodeId.make("thread-machine-clear-approval-node"),
        providerTurnId: null,
        nativeRequestRef: null,
        kind: "command" as const,
        status: "pending" as const,
        responseCapability: {
          type: "live" as const,
          providerSessionId: ProviderSessionId.make("thread-machine-clear-approval-session"),
        },
        createdAt: DateTime.makeUnsafe("2026-03-17T19:12:28.000Z"),
        resolvedAt: null,
      },
    ],
  };
  using _environment = installFakeEnvironment([thread], MOVES);
  using _machines = linkedMachines();
  using moves = recordStarts();
  await using _app = await openThread(thread.id, "Answer 0 for thread-machine-clear-approval.");
  refreshSession();
  useComposerDraftStore.getState().setMachinePick(scopeThreadRef(ENVIRONMENT_ID, thread.id), {
    environmentId: BOX,
    label: "Box",
  });
  await expect.element(page.getByText("Moves to another machine on next send")).toBeVisible();
  await userEvent.click(page.getByTestId("composer-editor"));
  await cdp().send("Input.insertText", { text: "/clear " });
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({ type: "message.dispatch", threadId: thread.id }),
    ),
  );
  await sendSettled(thread.id);
  expect(moves.starts).toEqual([]);
  expect(pickedMachine(thread.id)).toMatchObject({ environmentId: BOX });
});

it("an Edit whose cancel went through with its answer lost brings the message back once", async () => {
  const thread = threadWithHistory("thread-machine-edit-lost", 1);
  using _environment = installFakeEnvironment([thread], MOVES);
  using _machines = linkedMachines();
  // The server cancels the move; its answer never arrives.
  using _cancel = answerRpc(WS_METHODS.threadHandoffCancel, () =>
    Effect.promise(() => setThreadHandoff(thread.id, undefined, { deliver: false })).pipe(
      Effect.andThen(
        Effect.fail(new ThreadHandoffError({ reason: "failed", message: "The answer was lost." })),
      ),
    ),
  );
  await using _app = await openThread(thread.id, "Answer 0 for thread-machine-edit-lost.");
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  await setThreadHandoff(thread.id, {
    state: "pending",
    handoffId: "handoff-edit-lost",
    environmentId: BOX,
    label: "Box",
    message: {
      messageId: MessageId.make("message-edit-lost"),
      text: "Carry on there",
      attachments: [],
    },
  });
  const row = page.getByRole("region", { name: "Queued message that moves this thread to Box" });
  await row.getByRole("button", { name: "Edit queued message" }).click();
  await vi.waitFor(() =>
    expect(useComposerDraftStore.getState().getComposerDraft(threadRef)).toMatchObject({
      prompt: "Carry on there",
      returnedMoveMessageIds: ["message-edit-lost"],
      machinePick: { environmentId: BOX, label: "Box" },
    }),
  );
  // The thread hears of the cancel late; nothing more comes back.
  await setThreadHandoff(thread.id, undefined);
  await expect.element(row).not.toBeInTheDocument();
  expect(useComposerDraftStore.getState().getComposerDraft(threadRef)?.prompt).toBe(
    "Carry on there",
  );
  expect(document.body.textContent).not.toContain("Could not remove the queued message");
});

it("an Edit whose cancel and the read after it both go unanswered brings the message back once", async () => {
  const thread = threadWithHistory("thread-machine-edit-unknown", 1);
  using _environment = installFakeEnvironment([thread], MOVES);
  using _machines = linkedMachines();
  // The server cancels the move, its answer never arrives, and the thread cannot be read.
  using _cancel = answerRpc(WS_METHODS.threadHandoffCancel, () =>
    Effect.promise(() => setThreadHandoff(thread.id, undefined, { deliver: false })).pipe(
      Effect.andThen(
        Effect.fail(new ThreadHandoffError({ reason: "failed", message: "The answer was lost." })),
      ),
    ),
  );
  await using _app = await openThread(thread.id, "Answer 0 for thread-machine-edit-unknown.");
  using _read = answerRpc(ORCHESTRATION_V2_WS_METHODS.getThreadFamily, () =>
    Effect.fail(new OrchestrationV2GetShellSnapshotError({ message: "Not answering." })),
  );
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  await setThreadHandoff(thread.id, {
    state: "pending",
    handoffId: "handoff-edit-unknown",
    environmentId: BOX,
    label: "Box",
    message: {
      messageId: MessageId.make("message-edit-unknown"),
      text: "Carry on there",
      attachments: [],
    },
  });
  const row = page.getByRole("region", { name: "Queued message that moves this thread to Box" });
  await row.getByRole("button", { name: "Edit queued message" }).click();
  await expect
    .element(page.getByText("The move may still be queued", { exact: false }))
    .toBeVisible();
  expect(useComposerDraftStore.getState().getComposerDraft(threadRef)).toMatchObject({
    prompt: "Carry on there",
    returnedMoveMessageIds: ["message-edit-unknown"],
  });
  // The thread hears of the cancel late; nothing more comes back.
  await setThreadHandoff(thread.id, undefined);
  await expect.element(row).not.toBeInTheDocument();
  expect(useComposerDraftStore.getState().getComposerDraft(threadRef)?.prompt).toBe(
    "Carry on there",
  );
});

it("a move the thread reports failed before its start answers gives this send's whole draft back", async () => {
  const thread = threadWithHistory("thread-machine-failed-before-answer", 1);
  using _environment = installFakeEnvironment([thread], MOVES);
  using _machines = linkedMachines();
  using acks = recordCancels();
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  // The move is queued, then fails, and the thread hears of the failure before the start's answer.
  using _start = answerRpc(
    WS_METHODS.threadHandoffStart,
    (input: Parameters<typeof queuedMove>[0]) =>
      Effect.promise(async () => {
        const queued = queuedMove(input);
        await setThreadHandoff(thread.id, {
          state: "failed",
          handoffId: queued.handoffId,
          environmentId: BOX,
          label: "Box",
          lastError: "Box refused the bundle.",
          message: {
            ...queued.message,
            attachments: [
              {
                type: "file",
                id: ChatAttachmentId.make("held-there"),
                name: "notes.txt",
                mimeType: "text/plain",
                sizeBytes: 5,
              },
            ],
          },
        });
        await vi.waitFor(() => expect(readThreadHandoff(threadRef)?.state).toBe("failed"));
        return queued;
      }),
  );
  await using _app = await openThread(
    thread.id,
    "Answer 0 for thread-machine-failed-before-answer.",
  );
  useComposerDraftStore.getState().setMachinePick(threadRef, { environmentId: BOX, label: "Box" });
  await expect.element(page.getByText("Moves to another machine on next send")).toBeVisible();

  await userEvent.click(page.getByTestId("composer-editor"));
  await userEvent.keyboard("Ship it there{Enter}");
  await sendSettled(thread.id);
  await vi.waitFor(() =>
    expect(useComposerDraftStore.getState().getComposerDraft(threadRef)).toMatchObject({
      prompt: "Ship it there",
      returnedMoveMessageIds: [expect.any(String)],
      machinePick: { environmentId: BOX },
    }),
  );
  const [messageId] =
    useComposerDraftStore.getState().getComposerDraft(threadRef)?.returnedMoveMessageIds ?? [];
  expect(acks.cancels).toContainEqual({
    threadId: thread.id,
    handoffId: `handoff-${messageId}`,
    messageId,
  });
  // The draft came back from this send, not as the move's copy whose file stayed there.
  expect(document.body.textContent).not.toContain("Attach the files again");
});

it("a project asked for on one thread is not asked for on the next thread shown", async () => {
  const thread = threadWithHistory("thread-machine-project-a", 1);
  const other = threadWithHistory("thread-machine-project-b", 1);
  using _environment = installFakeEnvironment([thread, other], MOVES);
  using _names = answerRpc(WS_METHODS.peerLinksNames, () =>
    Effect.succeed({ links: [{ environmentId: BOX, label: "Box" }] }),
  );
  using _options = answerRpc(WS_METHODS.threadHandoffOptions, () =>
    Effect.succeed({
      options: [{ ...box, projectId: null, projectSelectionRequired: true, projectChoices: [] }],
    }),
  );
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText("Answer 0 for thread-machine-project-a.")).toBeVisible();
  await page.getByRole("combobox", { name: /^Run on/ }).click();
  await page.getByRole("option", { name: /Box/ }).click();
  await expect.element(page.getByText("Move to Box on next send")).toBeVisible();

  const show = (threadId: ThreadId) =>
    router.navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: ENVIRONMENT_ID, threadId },
    });
  await show(other.id);
  await expect.element(page.getByText("Answer 0 for thread-machine-project-b.")).toBeVisible();
  await expect.element(page.getByText("Move to Box on next send")).not.toBeInTheDocument();
  await show(thread.id);
  await expect.element(page.getByText("Answer 0 for thread-machine-project-a.")).toBeVisible();
  await expect.element(page.getByText("Move to Box on next send")).not.toBeInTheDocument();
  expect(pickedMachine(thread.id)).toBeUndefined();
  expect(pickedMachine(other.id)).toBeUndefined();
});

it("the cycle-host shortcut on a freshly opened thread steps the pick once the machines answer", async () => {
  const thread = threadWithHistory("thread-machine-cycle", 1);
  using _environment = installFakeEnvironment([thread], MOVES);
  using _names = answerRpc(WS_METHODS.peerLinksNames, () =>
    Effect.succeed({ links: [{ environmentId: BOX, label: "Box" }] }),
  );
  // The machines answer only after the shortcut was pressed.
  let answer = () => {};
  const answered = new Promise<void>((resolve) => (answer = resolve));
  using _options = answerRpc(WS_METHODS.threadHandoffOptions, () =>
    Effect.promise(() => answered).pipe(Effect.as({ options: [box] })),
  );
  await using _app = await openThread(thread.id, "Answer 0 for thread-machine-cycle.");
  await userEvent.click(page.getByTestId("composer-editor"));
  await userEvent.keyboard(CYCLE_HOST_KEYS);
  await expect.element(page.getByText("Asking linked machines…")).toBeVisible();
  expect(pickedMachine(thread.id)).toBeUndefined();
  answer();
  await vi.waitFor(() => expect(pickedMachine(thread.id)).toMatchObject({ environmentId: BOX }));
});

it("choosing a project for a machine that has several sets the pick with it", async () => {
  const thread = threadWithHistory("thread-machine-project", 1);
  using _environment = installFakeEnvironment([thread], MOVES);
  using _names = answerRpc(WS_METHODS.peerLinksNames, () =>
    Effect.succeed({ links: [{ environmentId: BOX, label: "Box" }] }),
  );
  using _options = answerRpc(WS_METHODS.threadHandoffOptions, () =>
    Effect.succeed({
      options: [
        {
          ...box,
          projectId: null,
          projectSelectionRequired: true,
          projectChoices: [
            { id: ProjectId.make("project-app"), title: "App", workspaceRoot: "/srv/app" },
            { id: ProjectId.make("project-api"), title: "Api", workspaceRoot: "/srv/api" },
          ],
        },
      ],
    }),
  );
  await using _app = await openThread(thread.id, "Answer 0 for thread-machine-project.");
  await page.getByRole("combobox", { name: /^Run on/ }).click();
  await page.getByRole("option", { name: /Box/ }).click();
  await expect.element(page.getByText("Move to Box on next send")).toBeVisible();
  expect(pickedMachine(thread.id)).toBeUndefined();
  await page.getByRole("combobox", { name: "Choose a project" }).click();
  await page.getByRole("option", { name: "Api · /srv/api" }).click();
  await expect
    .element(page.getByRole("combobox", { name: "Choose a project" }))
    .toHaveTextContent("Api");
  // This file renders without the app's stylesheet, so base-ui's unstyled inert layer lies over
  // the dialog for the pointer; the keyboard reaches the button as it does in the app.
  page.getByRole("button", { name: "Use Box" }).element().focus();
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() =>
    expect(pickedMachine(thread.id)).toEqual({
      environmentId: BOX,
      label: "Box",
      projectId: ProjectId.make("project-api"),
    }),
  );
});

it("a message with a file attached carries the file and its context record into the move", async () => {
  const thread = threadWithHistory("thread-machine-file", 1);
  using _environment = installFakeEnvironment([thread], MOVES);
  using _machines = linkedMachines();
  using _uploads = acceptAttachmentUploads();
  using moves = recordStarts();
  await using _app = await openThread(thread.id, "Answer 0 for thread-machine-file.");
  useComposerDraftStore.getState().setMachinePick(scopeThreadRef(ENVIRONMENT_ID, thread.id), {
    environmentId: BOX,
    label: "Box",
  });
  await expect.element(page.getByText("Moves to another machine on next send")).toBeVisible();
  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  const clipboardData = new DataTransfer();
  clipboardData.items.add(new File([PNG], "shot.png", { type: "image/png" }));
  editor
    .element()
    .dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
  await expect.element(page.getByRole("img", { name: "shot.png" })).toBeVisible();
  await userEvent.keyboard("Look at this there{Enter}");
  await vi.waitFor(() => expect(moves.starts).toHaveLength(1));
  const [start] = moves.starts as ReadonlyArray<{
    readonly message: {
      readonly attachments: ReadonlyArray<{ readonly id: string; readonly name: string }>;
      readonly context?: { readonly records: ReadonlyArray<Record<string, unknown>> };
    };
  }>;
  expect(start!.message.attachments).toEqual([
    expect.objectContaining({ id: "upload-1", name: "shot.png" }),
  ]);
  expect(start!.message.context?.records).toContainEqual(
    expect.objectContaining({ kind: "image", attachmentId: "upload-1" }),
  );
});

it("the compact run-context menu lists the machines a started thread can move to, and retries", async () => {
  const retried = vi.fn();
  const picked = vi.fn();
  const asking: MachinePickControl = {
    rows: null,
    error: "Box stopped answering.",
    retry: retried,
    picked: null,
    pickedLabel: null,
    onOpenChange: () => {},
    onPick: picked,
    onKeepHere: () => {},
    cycle: () => {},
  };
  const current = {
    environmentId: ENVIRONMENT_ID,
    projectId: null,
    label: "Render scenarios",
    isPrimary: true,
    machine: "server" as const,
  };
  const menu = (control: MachinePickControl) => (
    <Menu>
      <MenuTrigger>Run context</MenuTrigger>
      <MenuPopup>
        <MachinePickMenuGroup control={control} current={current} />
      </MenuPopup>
    </Menu>
  );
  await using screen = await render(menu(asking));
  await page.getByRole("button", { name: "Run context" }).click();
  await expect.element(page.getByText("Box stopped answering.")).toBeVisible();
  await page.getByRole("menuitem", { name: "Retry" }).click();
  expect(retried).toHaveBeenCalledTimes(1);

  await screen.rerender(
    menu({
      ...asking,
      error: null,
      rows: [
        {
          environmentId: BOX,
          label: "Box",
          machine: "server",
          current: false,
          linksOnSend: false,
          reason: null,
          projectId: box.projectId,
          projectSelectionRequired: false,
        },
      ],
    }),
  );
  await expect.element(page.getByRole("menuitem", { name: "Retry" })).not.toBeInTheDocument();
  await page.getByRole("menuitemradio", { name: /Box/ }).click();
  expect(picked).toHaveBeenCalledWith(BOX);
});

it("a device whose session lacks one full-access scope cannot link machines on send", async () => {
  const thread = threadWithHistory("thread-machine-scopes", 1);
  using _environment = installFakeEnvironment([thread], MOVES);
  const fakeFetch = globalThis.fetch;
  let dropped: string | null = null;
  globalThis.fetch = async (input, init) => {
    const response = await fakeFetch(input, init);
    if (
      new URL(input instanceof Request ? input.url : String(input), window.location.href)
        .pathname !== "/api/auth/session"
    ) {
      return response;
    }
    const session = await response.json();
    return Response.json({
      ...session,
      scopes: session.scopes.filter((scope: string) => scope !== dropped),
    });
  };
  // The session's grants outlive the test; the next one starts from the full set.
  using _session = {
    [Symbol.dispose]: () => {
      globalThis.fetch = fakeFetch;
      refreshSession();
    },
  };
  const Writable = () => {
    const writable = useEnvironmentsWithScopes(
      [{ environmentId: ENVIRONMENT_ID }],
      LINK_ON_SEND_SCOPES,
    );
    return <p>{writable.has(ENVIRONMENT_ID) ? "Can link" : "Cannot link"}</p>;
  };
  await using _app = await openThread(thread.id, "Answer 0 for thread-machine-scopes.");
  await using _screen = await render(
    <AppAtomRegistryProvider>
      <Writable />
    </AppAtomRegistryProvider>,
  );
  await expect.element(page.getByText("Can link")).toBeVisible();
  // Writing links alone is not enough: linking with full access grants every full-access scope.
  expect(LINK_ON_SEND_SCOPES).toContain(AuthAccessWriteScope);
  dropped = AuthOrchestrationOperateScope;
  refreshSession();
  await expect.element(page.getByText("Cannot link")).toBeVisible();
});

it("a pick made to link on send moves as a linked one once its machine is linked", async () => {
  const thread = threadWithHistory("thread-machine-linked-since", 1);
  using _environment = installFakeEnvironment([thread], MOVES);
  // Box is linked since the pick was made.
  using _machines = linkedMachines();
  using moves = recordStarts();
  const links: Array<unknown> = [];
  using _link = answerRpc(WS_METHODS.peerLinksLink, (input: never) => {
    links.push(input);
    return Effect.never;
  });
  await using _app = await openThread(thread.id, "Answer 0 for thread-machine-linked-since.");
  refreshSession();
  useComposerDraftStore.getState().setMachinePick(scopeThreadRef(ENVIRONMENT_ID, thread.id), {
    environmentId: BOX,
    label: "Box",
    linksOnSend: true,
  });
  await expect.element(page.getByText("Moves to another machine on next send")).toBeVisible();
  // Linked already, so the send links nothing and the notice no longer says it will.
  await expect
    .element(page.getByText("links both machines with full access", { exact: false }))
    .not.toBeInTheDocument();
  await userEvent.click(page.getByTestId("composer-editor"));
  await userEvent.keyboard("Carry on there{Enter}");
  await vi.waitFor(() =>
    expect(moves.starts).toEqual([expect.objectContaining({ environmentId: BOX })]),
  );
  expect(links).toEqual([]);
});
