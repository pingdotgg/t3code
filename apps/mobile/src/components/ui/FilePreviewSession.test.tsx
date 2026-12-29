import { it as effectIt } from "@effect/vitest";
import { act, useEffect, useState, type ComponentType, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import {
  AVAILABLE_CONNECTION_STATE,
  EnvironmentRegistry,
  EnvironmentSupervisor,
  type PreparedConnection,
  PrimaryConnectionTarget,
  type SupervisorConnectionState,
} from "@t3tools/client-runtime/connection";
import type { RpcSession } from "@t3tools/client-runtime/rpc";
import { assetImageCacheKey } from "@t3tools/client-runtime/state/asset-image-cache-key";
import {
  AssetUrlMinter,
  assetUrlStateFromResult,
  createAssetEnvironmentAtoms,
  createStoredImageRefusals,
} from "@t3tools/client-runtime/state/assets";
import { executeAtomQuery, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  AssetAttachmentNotFoundError,
  type AssetCreateUrlResult,
  type AssetResource,
  AssetSigningKeyLoadError,
  SOURCE_CONTROL_MEDIA_ASSET,
} from "@t3tools/contracts/assets";
import { AuthFilesystemReadScope } from "@t3tools/contracts/auth";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import type { downloadAttachmentForPreview } from "../../lib/attachmentDownload";
import type { downloadAndShareAttachment } from "../../lib/attachmentDownload";
import type { useMediaActions } from "../../state/mediaActions";

const harness = vi.hoisted(() => ({
  refreshAssetUrl:
    vi.fn<
      (
        environmentId: string,
        resource: { url?: string; attachmentId?: string },
        signal?: AbortSignal,
      ) => Promise<string | null>
    >(),
  readStoredAttachmentImageUri: vi.fn<() => Promise<string | null>>(async () => null),
  alert: vi.fn(),
  share: vi.fn<typeof downloadAndShareAttachment>(),
  download: vi.fn<typeof downloadAttachmentForPreview>(),
  previews: [] as unknown[],
  mounts: 0,
  presentationFinished: false,
}));

vi.mock("../../state/assets", () => ({
  refreshAssetUrl: harness.refreshAssetUrl,
  useRefreshAssetUrl:
    (environmentId: string, resource: { url?: string; attachmentId?: string }) => () =>
      harness.refreshAssetUrl(environmentId, resource),
}));
vi.mock("../../lib/attachmentImage", () => ({
  readStoredAttachmentImageUri: harness.readStoredAttachmentImageUri,
}));
vi.mock("../../lib/localAttachmentPreview", () => ({ loadLocalAttachmentPreview: vi.fn() }));
vi.mock("../../lib/attachmentDownload", () => ({
  downloadAndShareAttachment: harness.share,
  downloadAttachmentForPreview: harness.download,
  nativeViewerErrorMessage: () => "",
  shareLocalAttachment: vi.fn(),
}));
vi.mock("../../lib/previewPresentation", () => ({ usePreviewPresentation: () => {} }));
vi.mock("./Dialog", () => ({ alert: harness.alert }));
vi.mock("./Button", () => ({ Button: () => null }));
vi.mock("./SheetHeader", () => ({ SheetHeader: () => null }));
vi.mock("./AppText", () => ({ AppText: () => null }));
vi.mock("../PdfPreview", () => import("../PdfPreview.android"));
vi.mock("../../features/files/FilePasswordPrompt", () => ({ FilePasswordPrompt: () => null }));
vi.mock("../../features/files/FilePreviewFeedback", () => ({
  FilePreviewLoading: ({ message }: { message: string }) => <p>{message}</p>,
  FilePreviewNotice: ({ title }: { title: string }) => <p>{title}</p>,
}));
vi.mock("./ControlPill", () => ({
  ControlPill: ({ label, onPress }: { label: string; onPress: () => void }) => (
    <button onClick={onPress}>{label}</button>
  ),
}));
vi.mock("../../lib/openExternalUrl", () => ({ tryOpenExternalUrl: vi.fn() }));
vi.mock("react-native-pdf-jsi", () => ({
  default: () => <p>Project manual</p>,
}));
vi.mock("expo-file-system", () => ({
  File: class {
    open() {
      return { readBytes: () => new TextEncoder().encode("%PDF-"), close: () => {} };
    }
  },
  FileMode: { ReadOnly: "r" },
}));
vi.mock("../MediaPreviewHeader", () => ({
  MediaPreviewHeader: ({ media }: { media: ReturnType<typeof useMediaActions> }) =>
    media.actions
      .filter(({ id }) => id === "save" || id === "save-to-library")
      .map(({ id, disabled, run, title }) => (
        <button
          key={id}
          data-action={id === "save" ? "share" : id}
          disabled={disabled}
          onClick={run}
        >
          {title}
        </button>
      )),
}));
vi.mock("@react-navigation/native", () => ({ useNavigation: () => ({ navigate: vi.fn() }) }));
vi.mock("../../state/session", () => ({
  environmentSession: { sessionStateAtom: (environmentId: string) => environmentId },
}));
const grant = { authenticated: true, scopes: [AuthFilesystemReadScope] };
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: () => ({ data: grant, error: null }),
}));
vi.mock("../../state/atom-registry", () => ({
  appAtomRegistry: { get: () => AsyncResult.success(grant) },
}));
vi.mock("expo", () => ({ requireNativeModule: vi.fn() }));
vi.mock("expo-clipboard", () => ({ setStringAsync: vi.fn() }));
vi.mock("expo-haptics", () => ({ notificationAsync: vi.fn() }));
vi.mock("react-native", () => ({
  Modal: ({ children }: { children: ReactNode }) => children,
  Platform: { OS: "android", Version: 35 },
  View: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ top: 0 }) }));
vi.mock("react-native-image-viewing", () => ({
  default: function ImageViewing(props: {
    images: readonly { uri?: string }[];
    imageIndex: number;
    HeaderComponent?: ComponentType<{ imageIndex: number }>;
  }) {
    useState(() => harness.mounts++);
    harness.previews.push({
      kind: "image",
      images: props.images,
      selectedIndex: props.imageIndex,
    });
    const [index, setIndex] = useState(props.imageIndex);
    const Header = props.HeaderComponent;
    if (!Header) return null;
    return (
      <>
        <Header imageIndex={index} />
        {props.images.map(({ uri }, imageIndex) => (
          <button key={uri} data-page={imageIndex} onClick={() => setIndex(imageIndex)} />
        ))}
      </>
    );
  },
}));

import { FilePreviewModal as AndroidFilePreviewModal } from "./FilePreviewModal.android";
import type { FilePreviewItem, FilePreviewViewerProps } from "./FilePreviewModal.types";
import { FilePreviewSession } from "./FilePreviewSession";

function Viewer(props: FilePreviewViewerProps) {
  useState(() => harness.mounts++);
  harness.previews.push(props.source);
  const { onPresent } = props;
  // Stands in for the native presentation starting.
  useEffect(() => onPresent?.(() => harness.presentationFinished), [onPresent]);
  return null;
}

const environmentId = EnvironmentId.make("environment");
const image = (url: string): FilePreviewItem => ({
  kind: "image",
  environmentId,
  resource: { _tag: SOURCE_CONTROL_MEDIA_ASSET, cwd: "/repo", url },
});

async function openGallery(
  selected: FilePreviewItem,
  gallery: readonly FilePreviewItem[],
  progressiveGallery: boolean,
) {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  harness.previews.length = 0;
  harness.mounts = 0;
  harness.alert.mockClear();
  const container = document.createElement("div");
  const root = createRoot(container);
  const onRequestClose = vi.fn();
  const source = { ...selected, gallery };
  await act(async () =>
    root.render(
      progressiveGallery ? (
        <FilePreviewSession
          source={source}
          onRequestClose={onRequestClose}
          progressiveGallery
          Viewer={Viewer}
        />
      ) : (
        <AndroidFilePreviewModal source={source} onRequestClose={onRequestClose} />
      ),
    ),
  );
  return {
    container,
    onRequestClose,
    [Symbol.asyncDispose]: () => act(async () => root.unmount()),
  };
}

it.each([true, false])(
  "keeps the gallery stable while a sibling is still resolving (progressive: %s)",
  async (progressiveGallery) => {
    const slow = Promise.withResolvers<string>();
    harness.refreshAssetUrl.mockImplementation(async (_environmentId, resource) =>
      resource.url?.endsWith("slow.png") ? slow.promise : "https://signed.test/a.png",
    );
    const selected = image("https://github.com/a.png");
    await using _preview = await openGallery(
      selected,
      [image("https://github.com/slow.png"), selected],
      progressiveGallery,
    );

    if (progressiveGallery) {
      expect(harness.previews.at(-1)).toMatchObject({
        kind: "image",
        selectedIndex: 1,
        images: [
          expect.not.objectContaining({ uri: expect.anything() }),
          { uri: "https://signed.test/a.png" },
        ],
      });
    } else {
      expect(harness.previews).toEqual([]);
    }
    await act(async () => slow.resolve("https://signed.test/slow.png"));
    expect(harness.previews.at(-1)).toMatchObject({
      selectedIndex: 1,
      images: [{ uri: "https://signed.test/slow.png" }, { uri: "https://signed.test/a.png" }],
    });
    expect(harness.mounts).toBe(1);
  },
);

it.each([
  // The progressive viewer already gave the missing image a page; a viewer that waits opens without it.
  [
    true,
    1,
    [{ failed: true }, { uri: "https://signed.test/a.png" }, { uri: "https://signed.test/c.png" }],
  ],
  [false, 0, [{ uri: "https://signed.test/a.png" }, { uri: "https://signed.test/c.png" }]],
])(
  "opens the gallery when a sibling cannot be resolved (progressive: %s)",
  async (progressiveGallery, selectedIndex, images) => {
    harness.refreshAssetUrl.mockImplementation(async (_environmentId, resource) => {
      if (resource.url?.endsWith("missing.png")) throw new Error("not found");
      return `https://signed.test/${resource.url?.split("/").pop()}`;
    });
    const selected = image("https://github.com/a.png");
    await using preview = await openGallery(
      selected,
      [image("https://github.com/missing.png"), selected, image("https://github.com/c.png")],
      progressiveGallery,
    );

    expect(preview.onRequestClose).not.toHaveBeenCalled();
    expect(harness.alert).not.toHaveBeenCalled();
    expect(harness.previews.at(-1)).toEqual({
      kind: "image",
      selectedIndex,
      images: images.map((page) => expect.objectContaining(page)),
    });
  },
);

it("closes the preview when the selected image cannot be resolved", async () => {
  harness.refreshAssetUrl.mockImplementation(async (_environmentId, resource) => {
    if (resource.url?.endsWith("missing.png")) throw new Error("not found");
    return `https://signed.test/${resource.url?.split("/").pop()}`;
  });
  const selected = image("https://github.com/missing.png");
  await using preview = await openGallery(
    selected,
    [image("https://github.com/a.png"), selected],
    true,
  );

  expect(preview.onRequestClose).toHaveBeenCalledOnce();
  expect(harness.alert).toHaveBeenCalledOnce();
});

it.each([true, false])(
  "opens a cached offline attachment photo instead of alerting and closing (progressive: %s)",
  async (progressiveGallery) => {
    harness.refreshAssetUrl.mockResolvedValue(null);
    harness.readStoredAttachmentImageUri.mockResolvedValue("file:///cache/photo.jpg");
    const resource = {
      _tag: "attachment",
      attachmentId: "att-1",
      fileName: "photo.jpg",
      mimeType: "image/jpeg",
    } as const;
    const selected: FilePreviewItem = {
      kind: "image",
      name: "photo.jpg",
      environmentId,
      resource,
      actionsSource: { name: "photo.jpg", mimeType: "image/jpeg", environmentId, resource },
    };
    await using preview = await openGallery(selected, [selected], progressiveGallery);

    expect(preview.onRequestClose).not.toHaveBeenCalled();
    expect(harness.alert).not.toHaveBeenCalled();
    expect(harness.previews.at(-1)).toMatchObject({
      kind: "image",
      selectedIndex: 0,
      images: [{ uri: "file:///cache/photo.jpg" }],
    });
  },
);

it("does not fall back to stored cache for an aborted sibling attachment", async () => {
  harness.readStoredAttachmentImageUri.mockClear();
  const siblingAbort = Promise.withResolvers<void>();
  harness.refreshAssetUrl.mockImplementation(async (_environmentId, resource, signal) => {
    if (resource.attachmentId === "att-selected") throw new Error("not found");
    return new Promise<string | null>((_resolve, reject) => {
      signal?.addEventListener("abort", () => {
        siblingAbort.resolve();
        reject(new Error("aborted"));
      });
    });
  });
  harness.readStoredAttachmentImageUri.mockResolvedValue(null);
  const selected: FilePreviewItem = {
    kind: "image",
    name: "selected.jpg",
    environmentId,
    resource: { _tag: "attachment", attachmentId: "att-selected" },
  };
  const sibling: FilePreviewItem = {
    kind: "image",
    name: "sibling.jpg",
    environmentId,
    resource: { _tag: "attachment", attachmentId: "att-sibling" },
  };
  await using _preview = await openGallery(selected, [selected, sibling], true);
  await siblingAbort.promise;
  await act(async () => {});

  expect(harness.readStoredAttachmentImageUri).toHaveBeenCalledTimes(1);
  expect(harness.readStoredAttachmentImageUri).toHaveBeenCalledWith(
    environmentId,
    selected.resource,
  );
});

effectIt.effect(
  "records an explicit preview refusal via observeAuthorization before consulting stored cache, and ignores operational errors",
  () =>
    Effect.gen(function* () {
      const resource: AssetResource = { _tag: "attachment", attachmentId: "att-refused" };
      const cacheKey = assetImageCacheKey(environmentId, resource)!;
      const selected: FilePreviewItem = {
        kind: "image",
        name: "refused.jpg",
        environmentId,
        resource,
      };
      let mode: "not-found" | "signing-error" | "ok" = "not-found";
      const session = {
        client: {
          [WS_METHODS.assetsCreateUrl]: ({ resource: requested }: { resource: AssetResource }) =>
            Effect.suspend(
              (): Effect.Effect<
                AssetCreateUrlResult,
                AssetAttachmentNotFoundError | AssetSigningKeyLoadError
              > => {
                if (mode === "not-found") {
                  return Effect.fail(new AssetAttachmentNotFoundError({ resource: requested }));
                }
                if (mode === "signing-error") {
                  return Effect.fail(
                    new AssetSigningKeyLoadError({ resource: requested, cause: new Error("EIO") }),
                  );
                }
                return Effect.succeed({
                  relativeUrl: "/api/assets/t/refused.jpg",
                  expiresAt: 4_000_000_000_000,
                });
              },
            ),
        },
      } as unknown as RpcSession;
      const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
        target: new PrimaryConnectionTarget({
          environmentId,
          label: environmentId,
          httpBaseUrl: "https://signed.test",
          wsBaseUrl: "wss://signed.test",
        }),
        state: yield* SubscriptionRef.make<SupervisorConnectionState>({
          ...AVAILABLE_CONNECTION_STATE,
          desired: true,
          network: "online",
          phase: "connected",
          attempt: 1,
          generation: 1,
        }),
        session: yield* SubscriptionRef.make(Option.some(session)),
        prepared: yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(Option.none()),
        connect: Effect.void,
        disconnect: Effect.void,
        retryNow: Effect.void,
      } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
      type Registry = EnvironmentRegistry.EnvironmentRegistry["Service"];
      const run: Registry["run"] = (_id, effect) =>
        Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
      const followStream: Registry["followStream"] = (_id, stream) =>
        Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
      const environmentRegistry = EnvironmentRegistry.EnvironmentRegistry.of({
        run,
        followStream,
      } as unknown as Registry);
      const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (value) =>
        Effect.sync(() => value.dispose()),
      );
      const refusals = createStoredImageRefusals();
      const atoms = createAssetEnvironmentAtoms(
        Atom.runtime(
          AssetUrlMinter.layer.pipe(
            Layer.provideMerge(
              Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environmentRegistry),
            ),
          ),
        ),
        undefined,
        { observeAuthorization: refusals.observe },
      );
      harness.refreshAssetUrl.mockImplementation(async (envId, itemResource, signal) => {
        const atom = atoms.createUrl({
          environmentId: EnvironmentId.make(envId),
          input: { resource: itemResource as AssetResource },
        });
        const result = await executeAtomQuery(registry, atom, {
          refresh: true,
          reportFailure: false,
          ...(signal ? { signal } : {}),
        });
        if (result._tag === "Failure") throw squashAtomCommandFailure(result);
        const state = assetUrlStateFromResult(result, "https://signed.test");
        return state._tag === "Success" ? state.url : null;
      });

      yield* Effect.promise(async () => {
        // 1. Operational signing-key failure must NOT record a refusal before cache lookup.
        mode = "signing-error";
        const observedBeforeRead: Array<boolean> = [];
        harness.readStoredAttachmentImageUri.mockImplementation(async () => {
          observedBeforeRead.push(refusals.isRefused(cacheKey));
          return null;
        });
        await using operationalPreview = await openGallery(selected, [selected], true);
        expect(operationalPreview.onRequestClose).toHaveBeenCalledOnce();
        expect(observedBeforeRead).toEqual([false]);

        // 2. Explicit refusal records in observeAuthorization BEFORE readStoredAttachmentImageUri runs.
        mode = "not-found";
        await using refusedPreview = await openGallery(selected, [selected], true);
        expect(refusedPreview.onRequestClose).toHaveBeenCalledOnce();
        expect(observedBeforeRead).toEqual([false, true]);
        expect(refusals.isRefused(cacheKey)).toBe(true);

        // 3. Fresh authorized refresh clears the prior refusal and opens the live URL.
        mode = "ok";
        await using authorizedPreview = await openGallery(selected, [selected], true);
        expect(authorizedPreview.onRequestClose).not.toHaveBeenCalled();
        expect(refusals.isRefused(cacheKey)).toBe(false);
        expect(harness.previews.at(-1)).toMatchObject({
          kind: "image",
          selectedIndex: 0,
          images: [{ uri: "https://signed.test/api/assets/t/refused.jpg" }],
        });
      });
    }),
);

it("still alerts and closes when an offline attachment has no cached copy", async () => {
  harness.refreshAssetUrl.mockResolvedValue(null);
  harness.readStoredAttachmentImageUri.mockResolvedValue(null);
  const selected: FilePreviewItem = {
    kind: "image",
    name: "missing.jpg",
    environmentId,
    resource: { _tag: "attachment", attachmentId: "att-missing" },
  };
  await using preview = await openGallery(selected, [selected], true);

  expect(preview.onRequestClose).toHaveBeenCalledOnce();
  expect(harness.alert).toHaveBeenCalledOnce();
});

it("loads a workspace PDF when retried after reconnecting through a new address", async () => {
  const unavailableUrl = "https://previous.test/manual.pdf";
  const currentUrl = "https://reconnected.test/manual.pdf";
  const localPdf = "file:///cache/manual.pdf";
  const resource = {
    _tag: "workspace-file",
    threadId: ThreadId.make("thread"),
    path: "/repo/manual.pdf",
  } as const;
  const pdf = {
    kind: "pdf",
    name: "manual.pdf",
    uri: unavailableUrl,
    actionsSource: { name: "manual.pdf", mimeType: "application/pdf", environmentId, resource },
  } as const;
  let reachableUrl: string | null = null;
  harness.refreshAssetUrl.mockImplementation(async () => reachableUrl);
  harness.download.mockImplementation(async ({ url }) => {
    if (url !== reachableUrl) throw new Error("Address unreachable");
    return { uri: localPdf, share: async () => {}, dispose: () => {} };
  });
  await using preview = await openGallery(pdf, [], false);
  expect(preview.container.textContent).toContain("Could not load PDF");

  reachableUrl = currentUrl;
  const retry = [...preview.container.querySelectorAll("button")].find(
    (button) => button.textContent === "Try again",
  )!;
  await act(async () => retry.click());
  expect(preview.container.textContent).toBe("Project manual");
});
