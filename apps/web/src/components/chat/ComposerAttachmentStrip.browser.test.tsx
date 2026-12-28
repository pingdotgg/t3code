import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { expect, it, vi } from "vite-plus/test";
import { cdp, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { getSyntaxHighlighterPromise } from "~/lib/syntaxHighlighting";
import { isPreviewFocused } from "~/lib/previewFocus";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { primaryServerKeybindingsAtom } from "~/state/server";
import { render } from "../../../test/render";
import type { ComposerFileAttachment, ComposerImageAttachment } from "../../composerDraftStore";
import { DraftId } from "../../composerDraftStore";
import {
  ComposerAttachmentFileList,
  ComposerAttachmentMediaRow,
  ComposerFilePreviewDialog,
} from "./ComposerAttachmentStrip";
import { useChatShortcuts } from "./useChatShortcuts";

it("lays a right-to-left attached file name out right to left", async () => {
  const name = "تقرير المبيعات للربع الأول من السنة المالية الحالية.pdf";
  const file = {
    type: "file",
    id: "file-1",
    name,
    mimeType: "application/pdf",
    sizeBytes: 5,
    file: new File(["%PDF-"], name, { type: "application/pdf" }),
  } satisfies ComposerFileAttachment;
  await using screen = await render(
    <ComposerAttachmentFileList
      files={[file]}
      resolvedTheme="light"
      supportsAttachmentUploads={false}
      maxFileAttachmentBytes={null}
      fileStagingLimit={null}
      environmentId={EnvironmentId.make("environment")}
      attachmentDraftTarget={DraftId.make("draft")}
      canOperateThread
      onPreviewFile={() => {}}
      onRemoveFile={() => {}}
    />,
  );
  await expect.element(screen.getByText(name, { exact: true })).toHaveAttribute("dir", "rtl");
});

it("opens a picture tapped in the middle on touch screens instead of removing it", async () => {
  await using _touch = {
    [Symbol.asyncDispose]: async () => {
      await cdp().send("Emulation.setTouchEmulationEnabled", { enabled: false });
    },
  };
  await cdp().send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
  const image: ComposerImageAttachment = {
    type: "image",
    id: "image-1",
    name: "picture.png",
    mimeType: "image/png",
    sizeBytes: 1,
    previewUrl: "data:image/png;base64,AAAA",
    file: new File(["image"], "picture.png", { type: "image/png" }),
  };
  await using screen = await render(
    <ComposerAttachmentMediaRow
      images={[image]}
      expandedImages={[image]}
      preparingImages={[]}
      videos={[]}
      pendingSnapShotAnimations={[]}
      pendingSnapShotIds={[]}
      uncommittedSnapShotIds={[]}
      nonPersistedImageIds={[]}
      snapShotAnimations={false}
      supportsAttachmentUploads={false}
      maxFileAttachmentBytes={null}
      environmentId={EnvironmentId.make("environment")}
      attachmentDraftTarget={DraftId.make("draft")}
      canOperateThread
      onCopySnapshot={async () => {}}
      onSaveImageEdit={async () => null}
      onExpandImage={() => {}}
      onFileOpen={() => {}}
      onRemoveImage={() => {}}
      onRemoveFile={() => {}}
    />,
  );
  const preview = screen.getByRole("button", { name: "Preview picture.png" }).element();
  const remove = screen.getByRole("button", { name: "Remove picture.png" }).element();
  const buttonAtCenterOf = (element: Element) => {
    const box = element.getBoundingClientRect();
    return document
      .elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)
      ?.closest("button");
  };
  expect(buttonAtCenterOf(preview)).toBe(preview);
  expect(buttonAtCenterOf(remove)).toBe(remove);
});

it("searches an attached code file on mod+f instead of opening thread find, and Escape closes search before the dialog", async () => {
  await getSyntaxHighlighterPromise("typescript");
  const keybindings = appAtomRegistry.get(primaryServerKeybindingsAtom);
  const onThreadFind = vi.fn();
  const onPreviewFileIdChange = vi.fn();
  const file = {
    type: "file",
    id: "file-code",
    name: "example.ts",
    mimeType: "text/typescript",
    sizeBytes: 31,
    file: new File(['export const needle = "findme";\n'], "example.ts", {
      type: "text/typescript",
    }),
  } satisfies ComposerFileAttachment;

  function Host() {
    useChatShortcuts({
      enabled: true,
      keybindings,
      scriptKeybindings: [],
      getShortcutContext: () => ({
        terminalFocus: false,
        terminalOpen: false,
        previewFocus: isPreviewFocused(),
        previewOpen: false,
        isWeb: true,
        isDesktop: false,
        modelPickerOpen: false,
      }),
      threadFindActive: false,
      composerRef: { current: null },
      branchToolbarRef: { current: null },
      closeThreadFind: () => {},
      commands: { "chat.find": () => void onThreadFind() },
      fallback: () => undefined,
    });
    return (
      <ComposerFilePreviewDialog
        file={file}
        onRemove={() => {}}
        onPreviewFileIdChange={onPreviewFileIdChange}
      />
    );
  }

  await using _screen = await render(<Host />);
  await vi.waitFor(() => {
    const root = document.querySelector("diffs-container")?.shadowRoot;
    expect(root?.querySelector("[data-line]")?.textContent).toContain("needle");
  });

  await userEvent.keyboard("{ControlOrMeta>}f{/ControlOrMeta}");
  expect(onThreadFind).not.toHaveBeenCalled();

  await vi.waitFor(() => {
    let active = document.activeElement;
    while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
    expect(active).toBeInstanceOf(HTMLInputElement);
    expect(document.querySelector("[data-search-panel]")).not.toBeNull();
  });

  await userEvent.keyboard("findme");
  await vi.waitFor(() =>
    expect(Array.from(CSS.highlights.get("diffs-search-current") ?? [], String)).toEqual([
      "findme",
    ]),
  );

  await userEvent.keyboard("{Escape}");
  await vi.waitFor(() => expect(document.querySelector("[data-search-panel]")).toBeNull());
  expect(onPreviewFileIdChange).not.toHaveBeenCalled();

  await userEvent.keyboard("{Escape}");
  expect(onPreviewFileIdChange).toHaveBeenCalledWith(null);
});
