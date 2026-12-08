import {
  AuthOrchestrationOperateScope,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { appAtomRegistry } from "../../rpc/atomRegistry";
import { readSandboxDispatchState, type SandboxWakeSendPayload } from "./sandboxDispatchStore";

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
vi.mock("@t3tools/client-runtime/state/runtime", async (original) => ({
  ...(await original<typeof import("@t3tools/client-runtime/state/runtime")>()),
  runAtomCommand: (...args: unknown[]) => mocks.runAtomCommand(...args),
}));
vi.mock("../../composerDraftStore", async (original) => ({
  ...(await original<typeof import("../../composerDraftStore")>()),
  useComposerDraftStore: {
    getState: () => ({
      getComposerDraft: (...args: unknown[]) => mocks.getComposerDraft(...args),
      setDraftSandboxTarget: vi.fn(),
    }),
  },
}));
vi.mock("../../state/sandbox", async (original) => ({
  ...(await original<typeof import("../../state/sandbox")>()),
  wakeExistingSandboxEnvironment: (...args: unknown[]) =>
    mocks.wakeExistingSandboxEnvironment(...args),
  waitForSandboxProvidersSettled: vi.fn(async () => []),
}));
vi.mock("../../state/entities", async (original) => ({
  ...(await original<typeof import("../../state/entities")>()),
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
    projectCwd: "/repo",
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
