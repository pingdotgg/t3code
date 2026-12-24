import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { DraftId } from "../../composerDraftStore";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import {
  canQueueSandboxPrompt,
  readSandboxDispatchState,
  type SandboxComposerSendPayload,
  type SandboxWakeSendPayload,
} from "./sandboxDispatchStore";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const mocks = vi.hoisted(() => ({
  wakeExistingSandboxEnvironment: vi.fn(),
  runAtomCommand: vi.fn(),
  readEnvironmentProviders: vi.fn(),
  readEnvironmentScope: vi.fn(),
  getComposerDraft: vi.fn(),
  getDraftIdByRef: vi.fn(),
  getDraftSession: vi.fn(),
  setDraftThreadContext: vi.fn(),
  setDraftSandboxTarget: vi.fn(),
  markDraftThreadPromoting: vi.fn(),
  finalizePromotedDraftThread: vi.fn(),
  streamSandboxEnsure: vi.fn(),
  connectAndPrepareSandboxEnvironment: vi.fn(),
  tryReuseConnectedSandboxWorkspace: vi.fn(),
  readSandboxDefaultProfileOverride: vi.fn(),
  retargetDraftWorkspace: vi.fn(),
  seedDraftModelSelection: vi.fn(),
}));

vi.mock("@effect/atom-react", async (original) => ({
  ...(await original<typeof import("@effect/atom-react")>()),
  useAtomValue: (atom: unknown, select?: (value: unknown) => unknown) => {
    const value = appAtomRegistry.get(atom as never);
    return select ? select(value) : value;
  },
}));
vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useLayoutEffect: () => {},
}));
vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => vi.fn(async () => {}),
}));
vi.mock("gt-react", async (original) => {
  const actual = await original<typeof import("gt-react")>();
  return { ...actual, useMessages: () => actual.mSource };
});
vi.mock("@t3tools/client-runtime/state/runtime", async (original) => ({
  ...(await original<typeof import("@t3tools/client-runtime/state/runtime")>()),
  runAtomCommand: (...args: unknown[]) => mocks.runAtomCommand(...args),
}));
vi.mock("../../composerDraftStore", async (original) => ({
  ...(await original<typeof import("../../composerDraftStore")>()),
  useComposerDraftStore: {
    getState: () => ({
      getComposerDraft: (...args: unknown[]) => mocks.getComposerDraft(...args),
      getDraftIdByRef: (...args: unknown[]) => mocks.getDraftIdByRef(...args),
      getDraftSession: (...args: unknown[]) => mocks.getDraftSession(...args),
      setDraftThreadContext: (...args: unknown[]) => mocks.setDraftThreadContext(...args),
      setDraftSandboxTarget: (...args: unknown[]) => mocks.setDraftSandboxTarget(...args),
      markDraftThreadPromoting: (...args: unknown[]) => mocks.markDraftThreadPromoting(...args),
      finalizePromotedDraftThread: (...args: unknown[]) =>
        mocks.finalizePromotedDraftThread(...args),
    }),
  },
}));
vi.mock("../../state/sandbox", async (original) => ({
  ...(await original<typeof import("../../state/sandbox")>()),
  wakeExistingSandboxEnvironment: (...args: unknown[]) =>
    mocks.wakeExistingSandboxEnvironment(...args),
  waitForSandboxProvidersSettled: vi.fn(async () => []),
  streamSandboxEnsure: (...args: unknown[]) => mocks.streamSandboxEnsure(...args),
  connectAndPrepareSandboxEnvironment: (...args: unknown[]) =>
    mocks.connectAndPrepareSandboxEnvironment(...args),
  tryReuseConnectedSandboxWorkspace: (...args: unknown[]) =>
    mocks.tryReuseConnectedSandboxWorkspace(...args),
  readSandboxDefaultProfileOverride: (...args: unknown[]) =>
    mocks.readSandboxDefaultProfileOverride(...args),
}));
vi.mock("../../lib/retargetDraftWorkspace", () => ({
  retargetDraftWorkspace: (...args: unknown[]) => mocks.retargetDraftWorkspace(...args),
}));
vi.mock("../../lib/seedDraftModelSelection", () => ({
  seedDraftModelSelection: (...args: unknown[]) => mocks.seedDraftModelSelection(...args),
}));
vi.mock("../ui/toast", () => ({
  stackedThreadToast: (toast: unknown) => toast,
  toastManager: { add: vi.fn() },
}));
vi.mock("../../state/server", async (original) => {
  const { Atom } = await import("effect/reactivity");
  const config = { environment: { capabilities: { requiredWorktreeBootstrap: true } } };
  return {
    ...(await original<typeof import("../../state/server")>()),
    environmentServerConfigsAtom: Atom.make(
      new Map([
        ["sbx-env", config],
        ["second-env", config],
      ]),
    ),
  };
});
vi.mock("../../state/environments", async (original) => ({
  ...(await original<typeof import("../../state/environments")>()),
  readEnvironmentProviders: (...args: unknown[]) => mocks.readEnvironmentProviders(...args),
}));
vi.mock("../../state/session", async (original) => ({
  ...(await original<typeof import("../../state/session")>()),
  readEnvironmentScope: (...args: unknown[]) => mocks.readEnvironmentScope(...args),
}));
vi.mock("../../lib/sharedThreadContextBridge", () => ({
  resolveSharedThreadContextsForEnvironment: vi.fn(async () => []),
}));
vi.mock("../../lib/composerDraftUploads", () => ({
  awaitAttachmentUploads: vi.fn(async () => {}),
  readAttachmentUpload: vi.fn(() => null),
  releaseDraftAttachments: vi.fn(),
  startAttachmentUpload: vi.fn(),
}));

import { draftFanoutSelectionsAtom } from "./chatViewSend";
import { useSandboxDispatch } from "./useSandboxDispatch";

const hostEnvironmentId = EnvironmentId.make("host-env");
const sandboxEnvironmentId = EnvironmentId.make("sbx-env");
const threadId = ThreadId.make("thread-1");
const draftTarget = { environmentId: sandboxEnvironmentId, threadId };
const ownerKey = `${sandboxEnvironmentId}:${threadId}`;

function makeWakePayload(
  overrides: Partial<SandboxWakeSendPayload> = {},
): SandboxWakeSendPayload & {
  readonly clearSpy: ReturnType<typeof vi.fn>;
  readonly restoreSpy: ReturnType<typeof vi.fn>;
} {
  const clearSpy = vi.fn();
  const restoreSpy = vi.fn();
  const rawMessageText = overrides.rawMessageText ?? "fix the sleeping queue";
  return {
    threadId,
    rawMessageText,
    outgoingMessageText: overrides.outgoingMessageText ?? rawMessageText,
    title: overrides.title ?? rawMessageText,
    attachments: [],
    files: [],
    queuedAttachmentCount: 0,
    threadContexts: [],
    buildOutgoingMessageContext: () => undefined,
    selectedModelSelection: {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5.4",
    },
    selectedProviderDriverKind: ProviderDriverKind.make("codex"),
    runtimeMode: "full-access",
    interactionMode: "default",
    dispatchMode: "auto",
    composerClearOnSuccess: clearSpy,
    restoreDraft: restoreSpy,
    clearSpy,
    restoreSpy,
    ...overrides,
  };
}

function createDispatch() {
  return useSandboxDispatch({
    environmentId: hostEnvironmentId,
    sourceProject: null,
    draftTarget,
    currentBranch: "main",
    repoUrl: undefined,
    isCurrentRouteOwner: () => true,
  });
}

describe("useSandboxDispatch sleeping sandbox wake queue", () => {
  beforeEach(() => {
    mocks.wakeExistingSandboxEnvironment.mockReset();
    mocks.runAtomCommand.mockReset();
    mocks.readEnvironmentProviders.mockReset().mockReturnValue([
      {
        instanceId: ProviderInstanceId.make("codex"),
        driver: "codex",
        displayName: "Codex",
        enabled: true,
        status: "ready",
        models: [{ slug: "gpt-5.4", name: "GPT-5.4" }],
      },
    ]);
    mocks.readEnvironmentScope
      .mockReset()
      .mockImplementation(
        (_envId: string, scope: string) => scope === AuthOrchestrationOperateScope,
      );
    mocks.getComposerDraft.mockReset().mockReturnValue(null);
  });

  it("clears the composer immediately, shows the actual message in the queue preview, and dispatches after waking", async () => {
    const wakeGate = deferred<void>();
    mocks.wakeExistingSandboxEnvironment.mockReturnValueOnce(wakeGate.promise);
    mocks.runAtomCommand.mockResolvedValueOnce(AsyncResult.success(undefined));

    const dispatch = createDispatch();
    const payload = makeWakePayload();
    const wakePromise = dispatch.wakeExistingSandbox({
      sandboxName: "sbx-1",
      sandboxEnvironmentId,
      payload,
    });

    expect(payload.clearSpy).toHaveBeenCalledOnce();
    expect(readSandboxDispatchState(ownerKey)).toMatchObject({
      phase: "ensuring",
      mode: "wake",
      sandboxName: "sbx-1",
      hasQueuedPrompt: true,
      queuedPromptPreview: "fix the sleeping queue",
      queuedAttachmentCount: 0,
    });

    wakeGate.resolve();
    const ok = await wakePromise;

    expect(ok).toBe(true);
    expect(mocks.runAtomCommand).toHaveBeenCalledOnce();
    expect(mocks.runAtomCommand.mock.calls[0]?.[2]).toMatchObject({
      environmentId: sandboxEnvironmentId,
      input: {
        threadId,
        message: expect.objectContaining({
          role: "user",
          text: "fix the sleeping queue",
        }),
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5.4",
        },
      },
    });
    expect(readSandboxDispatchState(ownerKey).phase).toBe("idle");
    expect(payload.restoreSpy).not.toHaveBeenCalled();
  });

  it("restores the queued message back to the composer when Edit is clicked while waking", async () => {
    const wakeGate = deferred<void>();
    mocks.wakeExistingSandboxEnvironment.mockReturnValueOnce(wakeGate.promise);

    const dispatch = createDispatch();
    const payload = makeWakePayload({ rawMessageText: "edit me before send" });
    const wakePromise = dispatch.wakeExistingSandbox({
      sandboxName: "sbx-1",
      sandboxEnvironmentId,
      payload,
    });

    expect(payload.clearSpy).toHaveBeenCalledOnce();
    expect(readSandboxDispatchState(ownerKey).queuedPromptPreview).toBe("edit me before send");

    dispatch.editQueuedPrompt();

    expect(payload.restoreSpy).toHaveBeenCalledOnce();
    expect(readSandboxDispatchState(ownerKey)).toMatchObject({
      phase: "ensuring",
      hasQueuedPrompt: false,
      queuedPromptPreview: null,
    });

    wakeGate.resolve();
    const ok = await wakePromise;

    expect(ok).toBe(true);
    expect(mocks.runAtomCommand).not.toHaveBeenCalled();
    expect(readSandboxDispatchState(ownerKey).phase).toBe("idle");
  });

  it("queues a message onto an already-waking sandbox and dispatches it when wake completes", async () => {
    const wakeGate = deferred<void>();
    mocks.wakeExistingSandboxEnvironment.mockReturnValueOnce(wakeGate.promise);
    mocks.runAtomCommand.mockResolvedValueOnce(AsyncResult.success(undefined));

    const dispatch = createDispatch();
    const wakePromise = dispatch.wakeExistingSandbox({
      sandboxName: "sbx-1",
      sandboxEnvironmentId,
    });
    expect(readSandboxDispatchState(ownerKey).hasQueuedPrompt).toBe(false);

    const payload = makeWakePayload({ rawMessageText: "queued while waking" });
    const queued = await dispatch.wakeExistingSandbox({
      sandboxName: "sbx-1",
      sandboxEnvironmentId,
      payload,
    });

    expect(queued).toBe(true);
    expect(payload.clearSpy).toHaveBeenCalledOnce();
    expect(readSandboxDispatchState(ownerKey)).toMatchObject({
      hasQueuedPrompt: true,
      queuedPromptPreview: "queued while waking",
    });

    wakeGate.resolve();
    await wakePromise;

    expect(mocks.runAtomCommand).toHaveBeenCalledOnce();
    expect(mocks.runAtomCommand.mock.calls[0]?.[2]).toMatchObject({
      environmentId: sandboxEnvironmentId,
      input: {
        threadId,
        message: expect.objectContaining({ text: "queued while waking" }),
      },
    });
  });

  it("restores the queued message if waking fails", async () => {
    mocks.wakeExistingSandboxEnvironment.mockRejectedValueOnce(new Error("sandbox unreachable"));

    const dispatch = createDispatch();
    const payload = makeWakePayload({ rawMessageText: "do not lose me" });
    const ok = await dispatch.wakeExistingSandbox({
      sandboxName: "sbx-1",
      sandboxEnvironmentId,
      payload,
    });

    expect(ok).toBe(false);
    expect(payload.clearSpy).toHaveBeenCalledOnce();
    expect(payload.restoreSpy).toHaveBeenCalledOnce();
    expect(readSandboxDispatchState(ownerKey)).toMatchObject({
      phase: "error",
      hasQueuedPrompt: false,
      queuedPromptPreview: null,
      error: "sandbox unreachable",
    });
  });
});

function makeSendPayload(
  overrides: Partial<SandboxComposerSendPayload> = {},
): SandboxComposerSendPayload & {
  readonly clearSpy: ReturnType<typeof vi.fn>;
  readonly restoreSpy: ReturnType<typeof vi.fn>;
} {
  const clearSpy = vi.fn();
  const restoreSpy = vi.fn();
  const rawMessageText = overrides.rawMessageText ?? "run after warm-up";
  return {
    sandboxTarget: overrides.sandboxTarget ?? { mode: "new", profile: "default" },
    draftBeforeSend: null,
    rawMessageText,
    outgoingMessageText: overrides.outgoingMessageText ?? rawMessageText,
    title: overrides.title ?? rawMessageText,
    attachments: [],
    files: [],
    queuedAttachmentCount: 0,
    threadContexts: [],
    buildOutgoingMessageContext: () => undefined as never,
    selectedModelSelection: {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5.4",
    },
    selectedProviderDriverKind: ProviderDriverKind.make("codex"),
    runtimeMode: "full-access",
    interactionMode: "default",
    envMode: "local",
    startFromOrigin: false,
    sandboxBranch: null,
    composerClearOnSuccess: clearSpy,
    restoreDraft: restoreSpy,
    clearSpy,
    restoreSpy,
    ...overrides,
  };
}

describe("useSandboxDispatch manual launch warm-up and queueing", () => {
  const sandboxProjectId = ProjectId.make("sbx-project-1");
  const preparedWorkspace = {
    environmentId: sandboxEnvironmentId,
    sandboxName: "warm-box",
    project: {
      id: sandboxProjectId,
      environmentId: sandboxEnvironmentId,
      name: "repo",
      workspaceRoot: "/workspace/repo",
      defaultBranch: "main",
      scripts: [],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
  };

  beforeEach(() => {
    mocks.runAtomCommand.mockReset().mockResolvedValue(AsyncResult.success(undefined));
    mocks.readEnvironmentProviders.mockReset().mockReturnValue([
      {
        instanceId: ProviderInstanceId.make("codex"),
        driver: "codex",
        displayName: "Codex",
        enabled: true,
        status: "ready",
        models: [{ slug: "gpt-5.4", name: "GPT-5.4" }],
      },
    ]);
    mocks.readEnvironmentScope
      .mockReset()
      .mockImplementation(
        (_envId: string, scope: string) => scope === AuthOrchestrationOperateScope,
      );
    mocks.getComposerDraft.mockReset().mockReturnValue(null);
    mocks.getDraftIdByRef.mockReset().mockReturnValue(null);
    mocks.getDraftSession.mockReset().mockImplementation((id: string) => ({
      id,
      environmentId: hostEnvironmentId,
      threadId,
      envMode: "local",
      promotedTo: null,
    }));
    mocks.setDraftThreadContext.mockReset();
    mocks.setDraftSandboxTarget.mockReset();
    mocks.markDraftThreadPromoting.mockReset();
    mocks.finalizePromotedDraftThread.mockReset();
    mocks.streamSandboxEnsure.mockReset();
    mocks.connectAndPrepareSandboxEnvironment.mockReset().mockResolvedValue(preparedWorkspace);
    mocks.tryReuseConnectedSandboxWorkspace.mockReset().mockResolvedValue(null);
    mocks.readSandboxDefaultProfileOverride.mockReset().mockReturnValue(null);
    mocks.retargetDraftWorkspace.mockReset().mockResolvedValue({});
    mocks.seedDraftModelSelection.mockReset();
  });

  it.each([
    { fresh: false, missing: false },
    { fresh: true, missing: false },
    { fresh: true, missing: true },
  ])(
    "starts one worktree per model and restores only unsent models (fresh=$fresh, missing=$missing)",
    async ({ fresh, missing }) => {
      const draftId = DraftId.make(`draft-batch-${fresh}-${missing}`);
      const ensureGate = deferred<{ sandboxName: string; connection: Record<string, unknown> }>();
      mocks.streamSandboxEnsure.mockReturnValueOnce(ensureGate.promise).mockResolvedValueOnce({
        sandboxName: "second-box",
        connection: {},
      });
      const secondId = EnvironmentId.make("second-env");
      mocks.connectAndPrepareSandboxEnvironment
        .mockResolvedValueOnce(preparedWorkspace)
        .mockResolvedValueOnce({
          ...preparedWorkspace,
          environmentId: secondId,
          sandboxName: "second-box",
        });
      mocks.runAtomCommand.mockResolvedValue(AsyncResult.success({ refs: [], refName: "main" }));
      const models = ["gpt-5.4", "gpt-5.5"];
      mocks.readEnvironmentProviders.mockReturnValue([
        {
          enabled: true,
          driver: "codex",
          instanceId: "sandbox-codex",
          status: "ready",
          models: models.slice(0, missing ? 1 : 2).map((slug) => ({ slug, name: slug })),
        },
      ]);
      const targets = models.map((model) => ({
        selection: { instanceId: ProviderInstanceId.make("codex"), model },
        driver: ProviderDriverKind.make("codex"),
        text: "compare these approaches",
      }));
      const payload = makeSendPayload({
        envMode: "worktree",
        multiple: { targets, fresh, routeKey: draftId },
      });
      const dispatch = useSandboxDispatch({
        environmentId: hostEnvironmentId,
        sourceProject: null,
        draftTarget: draftId,
        currentBranch: "main",
        repoUrl: undefined,
        isCurrentRouteOwner: () => true,
      });
      const launch = dispatch.launchSandboxNow({ mode: "new", profile: "default" });
      await dispatch.dispatchPromptToSandbox(payload);
      ensureGate.resolve({ sandboxName: "warm-box", connection: {} });
      expect(await launch).toBe(!missing);
      expect(mocks.streamSandboxEnsure).toHaveBeenCalledTimes(fresh ? 2 : 1);
      if (fresh) {
        const seeds = mocks.streamSandboxEnsure.mock.calls.map(
          ([request]) => request.rpcInput.nameSeed,
        );
        expect(new Set(seeds).size).toBe(2);
      }
      const starts = mocks.runAtomCommand.mock.calls
        .map((call) => call[2])
        .filter((call) => call.input.message);
      expect(starts).toHaveLength(missing ? 1 : 2);
      expect(new Set(starts.map((call) => call.input.threadId)).size).toBe(starts.length);
      for (const [index, start] of starts.entries()) {
        expect(start).toMatchObject({
          environmentId: fresh && index === 1 ? secondId : sandboxEnvironmentId,
          input: {
            modelSelection: { instanceId: "sandbox-codex", model: models[index] },
            message: { text: "compare these approaches" },
            bootstrap: { prepareWorktree: { requireWorktree: true, baseBranch: "main" } },
          },
        });
      }
      expect(payload.restoreSpy).toHaveBeenCalledTimes(missing ? 1 : 0);
      if (missing)
        expect(appAtomRegistry.get(draftFanoutSelectionsAtom(draftId))).toEqual([
          targets[1]?.selection,
        ]);
    },
  );

  it("warms up a sandbox without auto-sending and retargets the draft in-place when ready", async () => {
    const draftId = DraftId.make("draft-launch-idle");
    const ensureGate = deferred<{ sandboxName: string; connection: Record<string, unknown> }>();
    mocks.streamSandboxEnsure.mockReturnValueOnce(ensureGate.promise);

    const dispatch = useSandboxDispatch({
      environmentId: hostEnvironmentId,
      sourceProject: null,
      draftTarget: draftId,
      currentBranch: "main",
      repoUrl: undefined,
      isCurrentRouteOwner: () => true,
    });

    const launchPromise = dispatch.launchSandboxNow({ mode: "new", profile: "default" });

    const warmingState = readSandboxDispatchState(draftId);
    expect(warmingState).toMatchObject({
      phase: "ensuring",
      mode: "new",
      hasQueuedPrompt: false,
    });
    expect(canQueueSandboxPrompt(warmingState)).toBe(true);
    expect(mocks.runAtomCommand).not.toHaveBeenCalled();

    ensureGate.resolve({ sandboxName: "warm-box", connection: {} });
    const ok = await launchPromise;

    expect(ok).toBe(true);
    expect(mocks.runAtomCommand).not.toHaveBeenCalled();
    expect(mocks.setDraftThreadContext).toHaveBeenCalledWith(
      draftId,
      expect.objectContaining({
        projectRef: { environmentId: sandboxEnvironmentId, projectId: sandboxProjectId },
        environmentSelection: "manual",
        sandboxTarget: null,
      }),
    );
    expect(mocks.seedDraftModelSelection).toHaveBeenCalledWith(draftId, {
      environmentId: sandboxEnvironmentId,
      projectId: sandboxProjectId,
    });
    expect(readSandboxDispatchState(draftId).phase).toBe("idle");
  });

  it("queues a prompt sent while warming up and dispatches it once the sandbox is ready", async () => {
    const draftId = DraftId.make("draft-launch-queued");
    const ensureGate = deferred<{ sandboxName: string; connection: Record<string, unknown> }>();
    mocks.streamSandboxEnsure.mockReturnValueOnce(ensureGate.promise);

    const dispatch = useSandboxDispatch({
      environmentId: hostEnvironmentId,
      sourceProject: null,
      draftTarget: draftId,
      currentBranch: "main",
      repoUrl: undefined,
      isCurrentRouteOwner: () => true,
    });

    const launchPromise = dispatch.launchSandboxNow({ mode: "new", profile: "default" });
    expect(canQueueSandboxPrompt(readSandboxDispatchState(draftId))).toBe(true);

    const payload = makeSendPayload({ rawMessageText: "queue while warming up" });
    const queued = await dispatch.dispatchPromptToSandbox(payload);

    expect(queued).toBe(true);
    expect(payload.clearSpy).toHaveBeenCalledOnce();
    expect(readSandboxDispatchState(draftId)).toMatchObject({
      phase: "ensuring",
      hasQueuedPrompt: true,
      queuedPromptPreview: "queue while warming up",
    });

    ensureGate.resolve({ sandboxName: "warm-box", connection: {} });
    const ok = await launchPromise;

    expect(ok).toBe(true);
    expect(mocks.setDraftThreadContext).not.toHaveBeenCalled();
    expect(mocks.markDraftThreadPromoting).toHaveBeenCalledWith(draftId, {
      environmentId: sandboxEnvironmentId,
      threadId: expect.any(String),
    });
    expect(mocks.finalizePromotedDraftThread).toHaveBeenCalledWith(draftId, {
      transferComposer: false,
    });
    expect(mocks.runAtomCommand).toHaveBeenCalledOnce();
    expect(mocks.runAtomCommand.mock.calls[0]?.[2]).toMatchObject({
      environmentId: sandboxEnvironmentId,
      input: {
        message: expect.objectContaining({
          role: "user",
          text: "queue while warming up",
        }),
      },
    });
    expect(readSandboxDispatchState(draftId).phase).toBe("idle");
  });
});
