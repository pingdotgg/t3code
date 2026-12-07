import { act } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { AttachPreviewFile } from "../../lib/mediaActionsSource";

const nativeControls = vi.hoisted(() => ({
  presentFile: vi.fn(),
  presentFiles: vi.fn(),
  updateFile: vi.fn().mockResolvedValue(undefined),
  dismissFile: vi.fn().mockResolvedValue(undefined),
  isFilePreviewFinished: vi.fn().mockReturnValue(false),
  deleteTemporaryFile: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("expo", () => ({
  requireNativeModule: () => nativeControls,
}));
vi.mock("./Dialog", () => ({ alert: vi.fn() }));
vi.mock("../../lib/previewPresentation", () => ({ usePreviewPresentation: () => {} }));
vi.mock("../../lib/localAttachmentPreview", () => ({ loadLocalAttachmentPreview: vi.fn() }));
vi.mock("../../lib/attachmentDownload", () => ({
  downloadAndShareAttachment: vi.fn(),
  nativeViewerErrorMessage: () => "",
  shareLocalAttachment: vi.fn(),
}));
vi.mock("../../state/assets", () => ({ refreshAssetUrl: vi.fn() }));

import { FilePreviewModal } from "./FilePreviewModal";
import type { FilePreviewSource } from "./FilePreviewModal.types";

describe("FilePreviewModal (iOS native bridge)", () => {
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.clearAllMocks();
    nativeControls.updateFile.mockResolvedValue(undefined);
    nativeControls.dismissFile.mockResolvedValue(undefined);
    nativeControls.deleteTemporaryFile.mockResolvedValue(undefined);
    nativeControls.isFilePreviewFinished.mockReturnValue(false);
  });

  it("passes canAttachToChat=true and forwards annotated images to onAttachFile with cleanup", async () => {
    const deferred = Promise.withResolvers<{
      uri: string;
      name: string;
      mimeType: string;
    } | null>();
    nativeControls.presentFiles.mockReturnValue(deferred.promise);

    const onRequestClose = vi.fn();
    let disposed = false;
    const attachedFiles: { uri: string; name: string; mimeType: string }[] = [];
    const onAttachFile: AttachPreviewFile = async (loadFile) => {
      const file = await loadFile(new AbortController().signal);
      if (!file) return;
      attachedFiles.push({ uri: file.uri, name: file.name, mimeType: file.mimeType });
      file.dispose();
      disposed = true;
    };

    const source: FilePreviewSource = {
      kind: "image",
      uri: "https://example.com/a.png",
      name: "a.png",
      gallery: [
        { kind: "image", uri: "https://example.com/a.png", name: "a.png" },
        { kind: "image", uri: "https://example.com/b.png", name: "b.png" },
      ],
    };

    const container = document.createElement("div");
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <FilePreviewModal
          source={source}
          onRequestClose={onRequestClose}
          onAttachFile={onAttachFile}
        />,
      );
    });

    expect(nativeControls.presentFiles).toHaveBeenCalledOnce();
    const call = nativeControls.presentFiles.mock.calls[0]!;
    expect(call[0]).toEqual(["https://example.com/a.png", "https://example.com/b.png"]);
    expect(call[1]).toEqual(["a.png", "b.png"]);
    expect(call[2]).toBe(0);
    expect(call[5]).toBe(true);

    await act(async () => {
      deferred.resolve({
        uri: "file:///tmp/t3-markup-123/a-annotated.png",
        name: "a-annotated.png",
        mimeType: "image/png",
      });
      await Promise.resolve();
    });

    expect(attachedFiles).toEqual([
      {
        uri: "file:///tmp/t3-markup-123/a-annotated.png",
        name: "a-annotated.png",
        mimeType: "image/png",
      },
    ]);
    expect(disposed).toBe(true);
    expect(nativeControls.deleteTemporaryFile).toHaveBeenCalledWith(
      "file:///tmp/t3-markup-123/a-annotated.png",
    );
    expect(onRequestClose).toHaveBeenCalledOnce();

    await act(async () => root.unmount());
  });

  it("passes canAttachToChat=false when onAttachFile is omitted and closes cleanly on null", async () => {
    const deferred = Promise.withResolvers<{
      uri: string;
      name: string;
      mimeType: string;
    } | null>();
    nativeControls.presentFiles.mockReturnValue(deferred.promise);
    const onRequestClose = vi.fn();

    const container = document.createElement("div");
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <FilePreviewModal
          source={{ kind: "image", uri: "https://example.com/only.png", name: "only.png" }}
          onRequestClose={onRequestClose}
        />,
      );
    });

    expect(nativeControls.presentFiles.mock.calls[0]?.[5]).toBe(false);

    await act(async () => {
      deferred.resolve(null);
      await Promise.resolve();
    });

    expect(nativeControls.deleteTemporaryFile).not.toHaveBeenCalled();
    expect(onRequestClose).toHaveBeenCalledOnce();

    await act(async () => root.unmount());
  });

  it("cleans up the temporary annotated image if unmounted before resolution", async () => {
    const deferred = Promise.withResolvers<{
      uri: string;
      name: string;
      mimeType: string;
    } | null>();
    nativeControls.presentFiles.mockReturnValue(deferred.promise);
    const onAttachFile = vi.fn<AttachPreviewFile>();

    const container = document.createElement("div");
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <FilePreviewModal
          source={{ kind: "image", uri: "https://example.com/a.png", name: "a.png" }}
          onRequestClose={vi.fn()}
          onAttachFile={onAttachFile}
        />,
      );
    });

    await act(async () => root.unmount());

    await act(async () => {
      deferred.resolve({
        uri: "file:///tmp/t3-markup-456/a-annotated.png",
        name: "a-annotated.png",
        mimeType: "image/png",
      });
      await Promise.resolve();
    });

    expect(onAttachFile).not.toHaveBeenCalled();
    expect(nativeControls.deleteTemporaryFile).toHaveBeenCalledWith(
      "file:///tmp/t3-markup-456/a-annotated.png",
    );
  });
});
