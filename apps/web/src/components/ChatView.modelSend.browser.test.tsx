import { createMemoryHistory } from "@tanstack/react-router";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { modelAnnotationUrl } from "@t3tools/client-runtime/model-preview/annotations";
import { WS_METHODS } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { use, type ContextType } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
// The route loads ChatView lazily; importing it here keeps its first transform out of the timeout.
import "~/components/ChatView";
import { ModelNotesTargetContext, sendModelAnnotation } from "~/components/files/modelNotes";
import { countPreparingComposerImages } from "~/components/chat/preparingComposerImages";
import { composerTargetKey, useComposerDraftStore } from "~/composerDraftStore";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { useRightPanelStore } from "~/rightPanelStore";
import { getRouter } from "~/router";
import {
  ENVIRONMENT_ID,
  answerRpc,
  dispatchedCommands,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { act, render } from "../../test/render";

const PNG = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  ),
  (char) => char.charCodeAt(0),
);

/** The send the open file panel's model viewer would call, read from the real panel context. */
const viewer = vi.hoisted(() => ({
  target: null as ContextType<typeof ModelNotesTargetContext>,
}));
vi.mock(import("~/components/files/FilePreviewPanel"), () => ({
  default: () => {
    viewer.target = use(ModelNotesTargetContext);
    return <></>;
  },
}));

vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});
const compression = vi.hoisted(() => ({ gate: null as Promise<void> | null }));
vi.mock(import("~/lib/imageCompression"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    prepareImageForAttachment: async (...args) => {
      await compression.gate;
      return actual.prepareImageForAttachment(...args);
    },
  };
});
vi.mock(import("~/rpc/requestLatencyState"), async (original) => ({
  ...(await original()),
  trackRpcRequestSent: () => {},
}));

/** Accepts every attachment upload without sending its bytes, until disposed. */
function acceptAttachmentUploads(): Disposable {
  const mint = answerRpc(WS_METHODS.attachmentsCreateUploadUrl, () =>
    Effect.succeed({ attachmentId: "upload-1", relativeUrl: "/upload", expiresAt: 0 }),
  );
  const verify = answerRpc(WS_METHODS.assetsCreateUrl, () =>
    Effect.succeed({ relativeUrl: "/upload-1", expiresAt: 0 }),
  );
  const status = vi.spyOn(XMLHttpRequest.prototype, "status", "get").mockReturnValue(200);
  const send = vi.spyOn(XMLHttpRequest.prototype, "send").mockImplementation(function (
    this: XMLHttpRequest,
  ) {
    queueMicrotask(() => this.dispatchEvent(new ProgressEvent("load")));
  });
  return {
    [Symbol.dispose]: () => {
      send.mockRestore();
      status.mockRestore();
      mint[Symbol.dispose]();
      verify[Symbol.dispose]();
    },
  };
}

it("a dock send held for a preparing image still sends from its own thread after a switch", async () => {
  const origin = threadWithHistory("model-send-origin", 1);
  const other = threadWithHistory("model-send-other", 1);
  using _environment = installFakeEnvironment([origin, other], { acceptCommands: true });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${origin.id}`] }),
  );
  // Wide enough for the docked right panel, as on a desktop window.
  await page.viewport(1600, 1000);
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  const compressed = Promise.withResolvers<void>();
  compression.gate = compressed.promise;
  using _compression = { [Symbol.dispose]: () => (compression.gate = null) };
  using _uploads = acceptAttachmentUploads();
  const originRef = scopeThreadRef(ENVIRONMENT_ID, origin.id);
  const otherRef = scopeThreadRef(ENVIRONMENT_ID, other.id);
  await expect.element(page.getByText(`Answer 0 for ${origin.id}.`)).toBeVisible();

  viewer.target = null;
  await act(() => useRightPanelStore.getState().openFile(originRef, "assets/bracket.stl"));
  await vi.waitFor(() => expect(viewer.target).not.toBeNull());
  const view = { position: [3, 4, 5], target: [0, 0, 0] } as const;
  await act(() =>
    useComposerDraftStore.getState().addPreviewAnnotation(originRef, {
      id: "bracket-notes",
      pageUrl: modelAnnotationUrl({ name: "bracket.stl", path: "assets/bracket.stl", view }),
      pageTitle: "bracket.stl",
      comment: "1. Lift the clamp 3 mm (at model point 1, 2, 3)",
      elements: [],
      regions: [],
      strokes: [],
      styleChanges: [],
      screenshot: null,
      createdAt: "2026-01-01T00:00:00.000Z",
    }),
  );

  // A large pasted image is still preparing when the dock's Send to chat is clicked.
  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  const clipboardData = new DataTransfer();
  clipboardData.items.add(new File([PNG], "shot.png", { type: "image/png" }));
  editor
    .element()
    .dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
  await vi.waitFor(() =>
    expect(countPreparingComposerImages(composerTargetKey(originRef))).toBe(1),
  );
  const onSend = viewer.target!.onSend;
  await act(() => sendModelAnnotation(originRef, "bracket-notes", onSend));

  await router.navigate({ to: `/${ENVIRONMENT_ID}/${other.id}` });
  await expect.element(page.getByText(`Answer 0 for ${other.id}.`)).toBeVisible();
  await act(() => useComposerDraftStore.getState().setPrompt(otherRef, "Other thread draft"));

  compressed.resolve();
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({
        type: "message.dispatch",
        threadId: origin.id,
        attachments: [expect.objectContaining({ type: "image", id: "upload-1" })],
      }),
    ),
  );
  const sent = dispatchedCommands().filter((command) => command.type === "message.dispatch");
  expect(sent).toHaveLength(1);
  expect(JSON.stringify(sent[0])).toContain("bracket.stl");
  expect(useComposerDraftStore.getState().getComposerDraft(otherRef)?.prompt).toBe(
    "Other thread draft",
  );
});
