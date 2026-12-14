import { EnvironmentId } from "@t3tools/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { Atom, AsyncResult } from "effect/reactivity";
import { appAtomRegistry } from "../rpc/atomRegistry";

import {
  composerFileNeedsReattach,
  DraftId,
  useComposerDraftStore,
  type ComposerFileAttachment,
  type ComposerImageAttachment,
} from "../composerDraftStore";

const mocks = vi.hoisted(() => ({
  checkHttpOrigin: Symbol("check-http-origin"),
  connectionStateAtom: vi.fn(),
  createAssetUrl: vi.fn(),
  createUploadUrl: Symbol("create-upload-url"),
  executeAtomQuery: vi.fn(),
  removeUpload: Symbol("remove-upload"),
  runAtomCommand: vi.fn(),
  readEnvironmentScope: vi.fn(),
  readPreparedConnection: vi.fn(),
  // Verification and minting run as Effects; tests steer them with the settled results above.
  settledEffect: (
    Effect: typeof import("effect/Effect"),
    settle: () => Promise<{
      readonly _tag: string;
      readonly value?: unknown;
      readonly error?: object;
    }>,
  ) =>
    Effect.promise(settle).pipe(
      Effect.flatMap((result) =>
        result._tag === "Success" ? Effect.succeed(result.value) : Effect.fail(result.error),
      ),
    ),
}));

vi.mock("@t3tools/client-runtime/state/runtime", async () => {
  const Effect = await import("effect/Effect");
  return {
    awaitAtomResult: (...args: ReadonlyArray<unknown>) =>
      mocks.settledEffect(Effect, () => mocks.executeAtomQuery(...args)),
    runAtomCommand: mocks.runAtomCommand,
    squashAtomCommandFailure: (result: { readonly error: unknown }) => result.error,
  };
});

vi.mock("../rpc/atomRegistry", async () => {
  const { AtomRegistry } = await import("effect/reactivity");
  return { appAtomRegistry: AtomRegistry.make() };
});

vi.mock("../connection/catalog", () => ({
  environmentCatalog: {
    stateAtom: mocks.connectionStateAtom,
    checkHttpOrigin: mocks.checkHttpOrigin,
  },
}));

vi.mock("../state/assets", () => ({
  assetEnvironment: { createUrl: mocks.createAssetUrl },
}));

vi.mock("../state/attachments", async () => {
  const Effect = await import("effect/Effect");
  return {
    attachmentEnvironment: {
      createUploadUrl: {
        run: (registry: unknown, input: unknown) =>
          mocks.settledEffect(Effect, () =>
            mocks.runAtomCommand(registry, mocks.createUploadUrl, input),
          ),
      },
      remove: mocks.removeUpload,
    },
  };
});

vi.mock("../state/session", () => ({
  readEnvironmentScope: mocks.readEnvironmentScope,
  readPreparedConnection: mocks.readPreparedConnection,
}));

import {
  awaitAttachmentUploads,
  getUploadedAttachments,
  readAttachmentUpload,
  refreshExpiredAttachmentUploads,
  releaseAttachmentUpload,
  releaseDraftAttachments,
  retryAttachmentUpload,
  startAttachmentUpload,
  useAttachmentUploadStore,
} from "./attachmentUploadQueue";

type ProgressListener = (event: {
  readonly lengthComputable: boolean;
  readonly loaded: number;
  readonly total: number;
}) => void;

class TestXmlHttpRequest {
  static requests: TestXmlHttpRequest[] = [];
  static onSend: ((request: TestXmlHttpRequest) => void) | undefined;

  status = 0;
  timeout = 0;
  method: string | null = null;
  url: string | null = null;
  readonly headers = new Map<string, string>();
  readonly listeners = new Map<string, () => void>();
  progressListener: ProgressListener | null = null;

  readonly upload = {
    addEventListener: (_event: string, listener: ProgressListener) => {
      this.progressListener = listener;
    },
  };

  constructor() {
    TestXmlHttpRequest.requests.push(this);
  }

  open(method: string, url: string): void {
    this.method = method;
    this.url = url;
  }

  setRequestHeader(name: string, value: string): void {
    this.headers.set(name, value);
  }

  addEventListener(event: string, listener: () => void): void {
    this.listeners.set(event, listener);
  }

  send(): void {
    const onSend = TestXmlHttpRequest.onSend;
    TestXmlHttpRequest.onSend = undefined;
    onSend?.(this);
  }

  abort(): void {
    this.listeners.get("abort")?.();
  }

  progress(loaded: number, total: number): void {
    this.progressListener?.({ lengthComputable: true, loaded, total });
  }

  complete(status = 204): void {
    this.status = status;
    this.listeners.get("load")?.();
  }

  fail(): void {
    this.listeners.get("error")?.();
  }
}

const firstEnvironment = EnvironmentId.make("environment-1");
const secondEnvironment = EnvironmentId.make("environment-2");

function makeImage(id: string): ComposerImageAttachment {
  const file = new File([new Uint8Array([1, 2, 3])], `${id}.png`, { type: "image/png" });
  return {
    type: "image",
    id,
    name: file.name,
    mimeType: file.type,
    sizeBytes: file.size,
    previewUrl: `blob:${id}`,
    file,
  };
}

function makeFile(id: string): ComposerFileAttachment {
  const file = new File([new Uint8Array([1, 2, 3])], `${id}.pdf`, {
    type: "application/pdf",
  });
  return {
    type: "file",
    id,
    name: file.name,
    mimeType: file.type,
    sizeBytes: file.size,
    file,
  };
}

const connectionStates = Atom.family((_environmentId: EnvironmentId) =>
  Atom.make(AsyncResult.success({ phase: "connected" })),
);

function setConnected(environmentId: EnvironmentId, connected: boolean) {
  appAtomRegistry.set(
    connectionStates(environmentId),
    AsyncResult.success({ phase: connected ? "connected" : "backoff" }),
  );
}

describe("attachmentUploadQueue", () => {
  beforeEach(() => {
    mocks.connectionStateAtom.mockImplementation(connectionStates);
    setConnected(firstEnvironment, true);
    setConnected(secondEnvironment, true);
    TestXmlHttpRequest.requests = [];
    TestXmlHttpRequest.onSend = undefined;
    mocks.createAssetUrl.mockReset();
    mocks.createAssetUrl.mockImplementation((target: unknown) => target);
    mocks.executeAtomQuery.mockReset();
    mocks.executeAtomQuery.mockResolvedValue({ _tag: "Success", value: {} });
    mocks.runAtomCommand.mockReset();
    mocks.readEnvironmentScope.mockReset().mockReturnValue(true);
    mocks.readPreparedConnection.mockReset();
    mocks.readPreparedConnection.mockReturnValue({ httpBaseUrl: "https://environment.test/" });
    mocks.runAtomCommand.mockImplementation(
      async (
        _registry: unknown,
        command: unknown,
        target: {
          readonly environmentId: EnvironmentId;
          readonly input: { readonly name?: string };
        },
      ) => {
        if (command === mocks.createUploadUrl) {
          const attachmentId = `pending-${target.environmentId}-${target.input.name}`;
          return {
            _tag: "Success",
            value: {
              attachmentId,
              relativeUrl: `/api/attachments/upload/${attachmentId}`,
              expiresAt: 1,
            },
          };
        }
        return { _tag: "Success", value: undefined };
      },
    );
    vi.stubGlobal("XMLHttpRequest", TestXmlHttpRequest);
  });

  afterEach(() => {
    for (const imageId of Object.keys(useAttachmentUploadStore.getState().uploadsByImageId)) {
      releaseAttachmentUpload(imageId);
    }
    vi.unstubAllGlobals();
  });

  it("reuploads a size-mismatched image before sending, keeping the other upload", async () => {
    const images = [makeImage("first"), makeImage("second")].map((image) => ({
      ...image,
      name: "image.png",
    }));
    useAttachmentUploadStore.setState({
      uploadsByImageId: {
        first: { status: "ready", environmentId: firstEnvironment, attachmentId: "pending-first" },
        second: {
          status: "ready",
          environmentId: firstEnvironment,
          attachmentId: "pending-second",
        },
      },
    });
    mocks.executeAtomQuery.mockImplementation(
      async (_registry, target: { input: { resource: { attachmentId: string } } }) => ({
        _tag: "Success",
        value: { sizeBytes: target.input.resource.attachmentId === "pending-first" ? 4 : 3 },
      }),
    );
    const refresh = refreshExpiredAttachmentUploads({ environmentId: firstEnvironment, images });
    await vi.waitFor(() => expect(TestXmlHttpRequest.requests).toHaveLength(1));
    TestXmlHttpRequest.requests[0]!.complete();
    await refresh;
    const uploaded = getUploadedAttachments({ environmentId: firstEnvironment, images });
    expect(uploaded?.[0]?.id).not.toBe("pending-first");
    expect(uploaded?.[1]?.id).toBe("pending-second");
  });

  it.each([
    ["damaged", { _tag: "Success", value: { sizeBytes: 4 } }],
    ["expired", { _tag: "Failure", error: { _tag: "AssetAttachmentNotFoundError" } }],
  ])(
    "keeps the %s upload failed when write access is revoked during verification",
    async (kind, result) => {
      const image = makeImage("revoke-during-verification");
      useAttachmentUploadStore.setState({
        uploadsByImageId: {
          [image.id]: {
            status: "ready",
            environmentId: firstEnvironment,
            attachmentId: "pending-original",
          },
        },
      });
      mocks.executeAtomQuery.mockImplementationOnce(async () => {
        mocks.readEnvironmentScope.mockImplementation(
          (_environmentId, scope) => scope === "orchestration:read",
        );
        return result;
      });

      await refreshExpiredAttachmentUploads({ environmentId: firstEnvironment, images: [image] });

      expect(readAttachmentUpload(image.id)).toMatchObject({
        status: "failed",
        reason: "This connection cannot upload attachments.",
      });
      expect(
        getUploadedAttachments({ environmentId: firstEnvironment, images: [image] }),
      ).toBeNull();
      expect(mocks.runAtomCommand).not.toHaveBeenCalled();
      expect(TestXmlHttpRequest.requests).toHaveLength(0);

      mocks.readEnvironmentScope.mockReturnValue(true);
      const started = Promise.withResolvers<TestXmlHttpRequest>();
      TestXmlHttpRequest.onSend = started.resolve;
      retryAttachmentUpload({ environmentId: firstEnvironment, image });
      const settled = awaitAttachmentUploads([image.id]);
      const request = await Promise.race([started.promise, settled.then(() => undefined)]);
      expect(TestXmlHttpRequest.requests).toHaveLength(1);
      expect(request).toBeDefined();
      request?.complete();
      await settled;
      const removedIds = mocks.runAtomCommand.mock.calls.flatMap(([, command, target]) =>
        command === mocks.removeUpload ? [target.input.attachmentId] : [],
      );
      expect(removedIds).toEqual(kind === "damaged" ? ["pending-original"] : []);
      expect(
        getUploadedAttachments({ environmentId: firstEnvironment, images: [image] }),
      ).toMatchObject([{ id: "pending-environment-1-revoke-during-verification.png" }]);
    },
  );

  it("releases a damaged document upload and retries its failed replacement using local bytes", async () => {
    const file = {
      ...makeFile("document-reupload-failure"),
      uploadEnvironmentId: firstEnvironment,
      uploadedAttachmentId: "pending-original",
    };
    useAttachmentUploadStore.setState({
      uploadsByImageId: {
        [file.id]: {
          status: "ready",
          environmentId: firstEnvironment,
          attachmentId: "pending-original",
        },
      },
    });
    mocks.executeAtomQuery
      .mockResolvedValue({ _tag: "Failure", error: new Error("offline") })
      .mockResolvedValueOnce({ _tag: "Success", value: { sizeBytes: 4 } });
    const replacementStarted = Promise.withResolvers<TestXmlHttpRequest>();
    TestXmlHttpRequest.onSend = replacementStarted.resolve;
    const refresh = refreshExpiredAttachmentUploads({
      environmentId: firstEnvironment,
      images: [file],
    });
    const replacement = await Promise.race([
      replacementStarted.promise,
      refresh.then(() => undefined),
    ]);
    expect(replacement).toBeDefined();
    replacement?.complete(500);
    await refresh;
    expect(readAttachmentUpload(file.id)).toMatchObject({ status: "failed" });
    expect(getUploadedAttachments({ environmentId: firstEnvironment, images: [file] })).toBeNull();
    expect(mocks.runAtomCommand).toHaveBeenCalledWith(
      expect.anything(),
      mocks.removeUpload,
      { environmentId: firstEnvironment, input: { attachmentId: "pending-original" } },
      expect.anything(),
    );

    const retryStarted = Promise.withResolvers<TestXmlHttpRequest>();
    TestXmlHttpRequest.onSend = retryStarted.resolve;
    retryAttachmentUpload({ environmentId: firstEnvironment, image: file });
    const settled = awaitAttachmentUploads([file.id]);
    const retry = await Promise.race([retryStarted.promise, settled.then(() => undefined)]);
    expect(retry).toBeDefined();
    retry?.complete();
    await settled;
    expect(mocks.executeAtomQuery).toHaveBeenCalledTimes(1);
    expect(
      getUploadedAttachments({ environmentId: firstEnvironment, images: [file] }),
    ).toMatchObject([{ id: "pending-environment-1-document-reupload-failure.pdf" }]);
  });

  it.each(["refresh", "restore"])(
    "keeps a damaged document failed after %s without local bytes",
    async (entry) => {
      const file = {
        ...makeFile("restored-damaged"),
        file: null,
        uploadEnvironmentId: firstEnvironment,
        uploadedAttachmentId: "pending-original",
      };
      mocks.executeAtomQuery.mockResolvedValue({ _tag: "Success", value: { sizeBytes: 4 } });
      if (entry === "refresh") {
        useAttachmentUploadStore.setState({
          uploadsByImageId: {
            [file.id]: {
              status: "ready",
              environmentId: firstEnvironment,
              attachmentId: "pending-original",
            },
          },
        });
        await refreshExpiredAttachmentUploads({ environmentId: firstEnvironment, images: [file] });
      } else {
        startAttachmentUpload({ environmentId: firstEnvironment, image: file });
        await awaitAttachmentUploads([file.id]);
      }
      const failed = readAttachmentUpload(file.id);
      expect(failed).toMatchObject({
        status: "failed",
        reason: "Uploaded attachment is damaged. Remove it and attach it again.",
      });

      retryAttachmentUpload({ environmentId: firstEnvironment, image: file });
      await awaitAttachmentUploads([file.id]);

      expect(readAttachmentUpload(file.id)).toBe(failed);
      expect(
        getUploadedAttachments({ environmentId: firstEnvironment, images: [file] }),
      ).toBeNull();
      expect(mocks.executeAtomQuery).toHaveBeenCalledTimes(1);
      expect(TestXmlHttpRequest.requests).toHaveLength(0);
    },
  );

  it("retries a stamped document with local bytes when the connection only grants write access", async () => {
    const file = {
      ...makeFile("operate-only-retry"),
      uploadEnvironmentId: firstEnvironment,
      uploadedAttachmentId: "pending-original",
    };
    mocks.executeAtomQuery.mockResolvedValueOnce({ _tag: "Failure", error: new Error("offline") });
    startAttachmentUpload({ environmentId: firstEnvironment, image: file });
    await awaitAttachmentUploads([file.id]);
    expect(readAttachmentUpload(file.id)?.status).toBe("failed");

    mocks.readEnvironmentScope.mockImplementation(
      (_environmentId, scope) => scope !== "orchestration:read",
    );
    const started = Promise.withResolvers<TestXmlHttpRequest>();
    TestXmlHttpRequest.onSend = started.resolve;
    retryAttachmentUpload({ environmentId: firstEnvironment, image: file });
    const settled = awaitAttachmentUploads([file.id]);
    const request = await Promise.race([started.promise, settled.then(() => undefined)]);
    expect(TestXmlHttpRequest.requests).toHaveLength(1);
    expect(request).toBeDefined();
    request?.complete();
    await settled;

    expect(
      getUploadedAttachments({ environmentId: firstEnvironment, images: [file] }),
    ).toMatchObject([{ id: "pending-environment-1-operate-only-retry.pdf" }]);
    expect(mocks.executeAtomQuery).toHaveBeenCalledTimes(1);
  });

  it("reuploads an expired image while retaining other ready images", async () => {
    const images = [makeImage("first"), makeImage("second")].map((image) => ({
      ...image,
      name: "image.png",
    }));
    let minted = 0;
    mocks.runAtomCommand.mockImplementation(async (_registry, command) => {
      if (command !== mocks.createUploadUrl) return { _tag: "Success", value: undefined };
      const attachmentId = `pending-test-${++minted}`;
      return {
        _tag: "Success",
        value: {
          attachmentId,
          relativeUrl: `/api/attachments/upload/${attachmentId}`,
          expiresAt: 1,
        },
      };
    });
    for (const image of images) startAttachmentUpload({ environmentId: firstEnvironment, image });
    await Promise.resolve();
    const initial = awaitAttachmentUploads(images.map((image) => image.id));
    TestXmlHttpRequest.requests.forEach((request) => request.complete());
    await initial;
    mocks.executeAtomQuery.mockImplementation(
      async (_registry, target: { input: { resource: { attachmentId: string } } }) =>
        target.input.resource.attachmentId === "pending-test-1"
          ? { _tag: "Failure", error: { _tag: "AssetAttachmentNotFoundError" } }
          : { _tag: "Success", value: {} },
    );
    const refreshing = refreshExpiredAttachmentUploads({ environmentId: firstEnvironment, images });
    await vi.waitFor(() => expect(TestXmlHttpRequest.requests).toHaveLength(3));
    TestXmlHttpRequest.requests[2]!.complete();
    await refreshing;
    expect(
      getUploadedAttachments({ environmentId: firstEnvironment, images })?.map((image) => image.id),
    ).toEqual(["pending-test-3", "pending-test-2"]);
    expect(TestXmlHttpRequest.requests).toHaveLength(3);
  });

  it("deletes a damaged draft upload only once when removed after access returns", () => {
    const file = {
      ...makeFile("remove-damaged"),
      uploadEnvironmentId: firstEnvironment,
      uploadedAttachmentId: "pending-original",
    };
    useAttachmentUploadStore.setState({
      uploadsByImageId: {
        [file.id]: {
          status: "failed",
          environmentId: firstEnvironment,
          attachmentId: "pending-original",
          reason: "This connection cannot upload attachments.",
          retryMode: "replace",
        },
      },
    });

    releaseDraftAttachments([file]);

    expect(readAttachmentUpload(file.id)).toBeUndefined();
    expect(mocks.runAtomCommand).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      mocks.removeUpload,
      { environmentId: firstEnvironment, input: { attachmentId: "pending-original" } },
      expect.anything(),
    );
  });

  it("uploads images immediately and sends attachment references", async () => {
    const image = {
      ...makeImage("image-1"),
      source: {
        kind: "snap-shot" as const,
        capturedAt: "2026-08-24T11:00:00.000Z",
        appName: "Terminal",
        windowTitle: "Tests",
      },
    };
    startAttachmentUpload({ environmentId: firstEnvironment, image });
    await Promise.resolve();

    const request = TestXmlHttpRequest.requests[0]!;
    expect(request.method).toBe("POST");
    expect(request.url).toBe(
      "https://environment.test/api/attachments/upload/pending-environment-1-image-1.png",
    );
    request.progress(1, 3);
    expect(readAttachmentUpload(image.id)).toMatchObject({ status: "uploading", progress: 1 / 3 });

    const settled = awaitAttachmentUploads([image.id]);
    request.complete();
    await settled;

    expect(getUploadedAttachments({ environmentId: firstEnvironment, images: [image] })).toEqual([
      {
        type: "image",
        id: "pending-environment-1-image-1.png",
        name: "image-1.png",
        mimeType: "image/png",
        sizeBytes: 3,
        source: {
          kind: "snap-shot",
          capturedAt: "2026-08-24T11:00:00.000Z",
          appName: "Terminal",
          windowTitle: "Tests",
        },
      },
    ]);

    releaseDraftAttachments([image]);
    expect(readAttachmentUpload(image.id)).toBeUndefined();
    expect(mocks.runAtomCommand).toHaveBeenCalledWith(
      expect.anything(),
      mocks.removeUpload,
      {
        environmentId: firstEnvironment,
        input: { attachmentId: "pending-environment-1-image-1.png" },
      },
      expect.anything(),
    );
  });

  it("persists a background completion's ids to the draft with no composer mounted", async () => {
    const draftId = DraftId.make("draft-background-upload");
    const file = makeFile("background");
    const draftStore = useComposerDraftStore.getState();
    draftStore.addFiles(draftId, [file]);
    try {
      startAttachmentUpload({
        environmentId: firstEnvironment,
        image: file,
        draftTarget: draftId,
      });
      await Promise.resolve();

      const settled = awaitAttachmentUploads([file.id]);
      TestXmlHttpRequest.requests[0]!.complete();
      await settled;

      expect(useComposerDraftStore.getState().getComposerDraft(draftId)?.files).toMatchObject([
        {
          id: file.id,
          uploadedAttachmentId: "pending-environment-1-background.pdf",
          uploadEnvironmentId: firstEnvironment,
        },
      ]);
    } finally {
      useComposerDraftStore.getState().clearComposerContent(draftId);
    }
  });

  it("turns an expired persisted file into a marker that a re-pick can replace", async () => {
    const draftId = DraftId.make("draft-expired-upload");
    const file: ComposerFileAttachment = {
      ...makeFile("expired"),
      file: null,
      uploadedAttachmentId: "pending-expired-pdf",
      uploadEnvironmentId: firstEnvironment,
    };
    mocks.executeAtomQuery.mockResolvedValueOnce({
      _tag: "Failure",
      error: { _tag: "AssetAttachmentNotFoundError" },
    });
    useComposerDraftStore.getState().addFiles(draftId, [file]);

    try {
      startAttachmentUpload({
        environmentId: firstEnvironment,
        image: file,
        draftTarget: draftId,
      });
      await awaitAttachmentUploads([file.id]);

      const marker = useComposerDraftStore.getState().getComposerDraft(draftId)?.files[0];
      expect(readAttachmentUpload(file.id)).toBeUndefined();
      expect(marker?.uploadedAttachmentId).toBeUndefined();
      expect(marker?.uploadEnvironmentId).toBeUndefined();
      expect(marker && composerFileNeedsReattach(marker)).toBe(true);

      const replacementBytes = new File([new Uint8Array([1, 2, 3])], file.name, {
        type: file.mimeType,
      });
      const replacement: ComposerFileAttachment = {
        type: "file",
        id: "expired-repicked",
        name: file.name,
        mimeType: file.mimeType,
        sizeBytes: file.sizeBytes,
        file: replacementBytes,
      };
      useComposerDraftStore.getState().addFiles(draftId, [replacement]);
      expect(useComposerDraftStore.getState().getComposerDraft(draftId)?.files).toMatchObject([
        { id: replacement.id, file: replacementBytes },
      ]);

      startAttachmentUpload({
        environmentId: firstEnvironment,
        image: replacement,
        draftTarget: draftId,
      });
      await Promise.resolve();
      const settled = awaitAttachmentUploads([replacement.id]);
      TestXmlHttpRequest.requests[0]!.complete();
      await settled;

      expect(useComposerDraftStore.getState().getComposerDraft(draftId)?.files).toMatchObject([
        {
          id: replacement.id,
          uploadedAttachmentId: "pending-environment-1-expired.pdf",
          uploadEnvironmentId: firstEnvironment,
        },
      ]);
      const removeCalls = mocks.runAtomCommand.mock.calls.filter(
        ([, command]) => command === mocks.removeUpload,
      );
      expect(removeCalls).toEqual([]);
    } finally {
      useComposerDraftStore.getState().clearComposerContent(draftId);
    }
  });

  it("keeps the persisted upload when retrying after a transient verification failure", async () => {
    const draftId = DraftId.make("draft-transient-verification");
    const file: ComposerFileAttachment = {
      ...makeFile("flaky"),
      file: null,
      uploadedAttachmentId: "pending-flaky-pdf",
      uploadEnvironmentId: firstEnvironment,
    };
    mocks.executeAtomQuery.mockResolvedValueOnce({
      _tag: "Failure",
      error: new Error("socket closed"),
    });
    useComposerDraftStore.getState().addFiles(draftId, [file]);

    try {
      startAttachmentUpload({
        environmentId: firstEnvironment,
        image: file,
        draftTarget: draftId,
      });
      await awaitAttachmentUploads([file.id]);
      expect(readAttachmentUpload(file.id)).toMatchObject({
        status: "failed",
        reason: "Uploaded file could not be verified. Retry when the server reconnects.",
      });
      expect(useComposerDraftStore.getState().getComposerDraft(draftId)?.files).toMatchObject([
        {
          uploadedAttachmentId: "pending-flaky-pdf",
          uploadEnvironmentId: firstEnvironment,
        },
      ]);

      retryAttachmentUpload({
        environmentId: firstEnvironment,
        image: file,
        draftTarget: draftId,
      });
      await awaitAttachmentUploads([file.id]);

      expect(readAttachmentUpload(file.id)).toEqual({
        status: "ready",
        environmentId: firstEnvironment,
        attachmentId: "pending-flaky-pdf",
      });
      expect(useComposerDraftStore.getState().getComposerDraft(draftId)?.files).toMatchObject([
        {
          uploadedAttachmentId: "pending-flaky-pdf",
          uploadEnvironmentId: firstEnvironment,
        },
      ]);
      const removeCalls = mocks.runAtomCommand.mock.calls.filter(
        ([, command]) => command === mocks.removeUpload,
      );
      expect(removeCalls).toEqual([]);
    } finally {
      useComposerDraftStore.getState().clearComposerContent(draftId);
    }
  });

  it("does not let stalled uploads block another environment", async () => {
    const images = ["image-a", "image-b", "image-c", "image-d"].map(makeImage);
    for (const image of images) {
      startAttachmentUpload({ environmentId: firstEnvironment, image });
    }
    const otherEnvironmentImage = makeImage("image-other");
    startAttachmentUpload({ environmentId: secondEnvironment, image: otherEnvironmentImage });
    await Promise.resolve();

    expect(TestXmlHttpRequest.requests).toHaveLength(4);
    const otherRequest = TestXmlHttpRequest.requests.find((request) =>
      request.url?.includes("environment-2"),
    );
    expect(otherRequest).toBeDefined();

    for (const request of TestXmlHttpRequest.requests) {
      request.complete();
    }
    await Promise.all([
      ...images.slice(0, 3).map((image) => awaitAttachmentUploads([image.id])),
      awaitAttachmentUploads([otherEnvironmentImage.id]),
    ]);
    await Promise.resolve();
    TestXmlHttpRequest.requests[4]!.complete();
    await awaitAttachmentUploads([images[3]!.id]);
  });

  it("checks the HTTP origin on transport error and auto-retries after route failover, not on HTTP status rejection", async () => {
    const image = makeImage("image-stale-dns");
    const statusImage = makeImage("image-http-500");

    startAttachmentUpload({ environmentId: firstEnvironment, image: statusImage });
    await Promise.resolve();
    const statusSettled = awaitAttachmentUploads([statusImage.id]);
    TestXmlHttpRequest.requests[0]!.complete(500);
    await statusSettled;
    expect(mocks.runAtomCommand).not.toHaveBeenCalledWith(
      expect.anything(),
      mocks.checkHttpOrigin,
      expect.anything(),
      expect.anything(),
    );
    releaseAttachmentUpload(statusImage.id);

    startAttachmentUpload({ environmentId: firstEnvironment, image });
    await Promise.resolve();
    const failedSettled = awaitAttachmentUploads([image.id]);
    TestXmlHttpRequest.requests[1]!.fail();
    await failedSettled;

    expect(readAttachmentUpload(image.id)).toMatchObject({
      status: "failed",
      environmentId: firstEnvironment,
    });
    expect(mocks.runAtomCommand).toHaveBeenCalledWith(
      expect.anything(),
      mocks.checkHttpOrigin,
      firstEnvironment,
      { reportFailure: false, reportDefect: false },
    );

    // Simulates supervisor switching to a working route (connected -> connecting -> connected).
    mocks.readPreparedConnection.mockReturnValue({ httpBaseUrl: "https://renamed.test/" });
    setConnected(firstEnvironment, false);
    setConnected(firstEnvironment, true);
    await vi.waitFor(() => expect(TestXmlHttpRequest.requests).toHaveLength(3));
    expect(TestXmlHttpRequest.requests[2]!.url).toContain("https://renamed.test/");
    const retriedSettled = awaitAttachmentUploads([image.id]);
    TestXmlHttpRequest.requests[2]!.complete();
    await retriedSettled;
    expect(readAttachmentUpload(image.id)).toMatchObject({
      status: "ready",
      environmentId: firstEnvironment,
    });
  });
});
