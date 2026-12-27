import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Story from "effect/ui/testing/Story";
import { assert, it } from "@effect/vitest";

import { BrowserAction } from "../../domain/preview.ts";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "../../lib/keybindings.ts";
import { Toast } from "../../ui/index.ts";
import { CopyTextReportingFailure } from "../panel/clipboard.ts";
import {
  captureAttachPlan,
  CommitViewport,
  PreviewSurfaceMessage,
  PreviewSurfaceNoDeps,
  UploadChooserFiles,
  WaitPathCopied,
} from "./PreviewSurface.ts";
import { ServerBrowserEvent } from "./serverBrowser.ts";
import { ViewportDragEvent } from "./ViewportResizeHandles.ts";

const threadId = ThreadId.make("thread-preview-story");
const props = {
  threadId,
  snapshot: {
    threadId,
    tabId: "tab-1",
    navStatus: { _tag: "Idle" },
    canGoBack: false,
    canGoForward: false,
    runtime: "server",
    updatedAt: "2026-12-01T00:00:00.000Z",
  },
  keybindings: DEFAULT_RESOLVED_KEYBINDINGS,
} as const;

it("the Browser panel says why its headless browser cannot start until Try again, as apps/web (#50651)", () => {
  const s = Story.start(PreviewSurfaceNoDeps, props)
    .keepPending("settings")
    .send(
      PreviewSurfaceMessage.ReportedBrowser({
        event: ServerBrowserEvent.BrowserUnavailable({ reason: "Chromium is still installing." }),
      }),
    );
  assert.strictEqual(s.current.model.unavailable, "Chromium is still installing.");
  const attempt = s.current.model.attempt;
  s.send(PreviewSurfaceMessage.PressedTryAgain());
  assert.strictEqual(s.current.model.unavailable, null);
  assert.strictEqual(s.current.model.attempt, attempt + 1);
});

it("the page's file picker is answered here and stays open after a rejected upload, as apps/web (#51341)", () => {
  const chooser = {
    multiple: true,
    accept: "image/*",
    uploadUrl: "https://hub.example/upload?chooser=1",
    credentials: false,
  };
  const s = Story.start(PreviewSurfaceNoDeps, props)
    .keepPending("settings")
    .send(
      PreviewSurfaceMessage.ReportedBrowser({
        event: ServerBrowserEvent.ChangedControl({
          canOperate: true,
          controller: "you",
          dialog: null,
        }),
      }),
    )
    .send(
      PreviewSurfaceMessage.ReportedBrowser({
        event: ServerBrowserEvent.ChangedFileChooser({ chooser }),
      }),
    );
  const file = new File(["hi"], "photo.png", { type: "image/png" });
  s.send(PreviewSurfaceMessage.PickedChooserFiles({ files: [file] }));
  assert.strictEqual(s.current.model.uploadingChooser, chooser.uploadUrl);
  s.resolve(
    UploadChooserFiles,
    PreviewSurfaceMessage.SettledChooserUpload({
      uploadUrl: chooser.uploadUrl,
      failure: "Too large",
    }),
  ).sent(
    Toast.Owner,
    Toast.add({
      id: "preview-file-chooser",
      variant: "error",
      title: "Could not send the files to the page",
      description: "Too large",
    }),
  );
  assert.deepStrictEqual(s.current.model.fileChooser, chooser);
  assert.isNull(s.current.model.uploadingChooser);
  s.send(PreviewSurfaceMessage.PressedCancelChooser());
  s.resolve(
    UploadChooserFiles,
    PreviewSurfaceMessage.SettledChooserUpload({ uploadUrl: chooser.uploadUrl, failure: null }),
  );
  assert.isNull(s.current.model.fileChooser);
});

it("a recording past the chat's limit attaches from the recorder's bytes with its path, as apps/web (#51627)", () => {
  const artifact = {
    id: "rec-1",
    path: "/Users/me/.t3/captures/rec-1.webm",
    mimeType: "video/webm",
    sizeBytes: 80,
  };
  assert.strictEqual(captureAttachPlan(artifact, "rec.webm", 100)._tag, "Read");
  assert.deepStrictEqual(captureAttachPlan(artifact, "rec.webm", 50), {
    _tag: "Refused",
    failure: { _tag: "TooLarge", name: "rec.webm", maxBytes: 50 },
  });
  const recorded = captureAttachPlan({ ...artifact, blob: new Blob(["x"]) }, "rec.webm", 50);
  assert.strictEqual(recorded._tag === "Recorded" ? recorded.file.name : null, "rec.webm");
  assert.strictEqual(
    captureAttachPlan({ ...artifact, blob: new Blob(["x"]) }, "rec.webm", null)._tag,
    "Recorded",
  );
});

it("Hard reload of a page the desktop draws reloads it there, which asks before leaving, as apps/web (#51570)", () => {
  const s = Story.start(PreviewSurfaceNoDeps, props)
    .keepPending("settings")
    .send(PreviewSurfaceMessage.ReceivedDesktopHosted({ hosted: true, desktop: true }))
    .send(PreviewSurfaceMessage.PickedMoreItem({ value: "hard-reload" }));
  assert.deepStrictEqual(
    s.current.model.command?.action,
    BrowserAction.Reload({ ignoreCache: true }),
  );
  assert.isFalse(
    s.current.pending.some(({ command }) => command.name === "t3/preview/AdjustPreview"),
  );
});

const sizedProps = (width: number, height: number) => ({
  ...props,
  snapshot: { ...props.snapshot, viewport: { _tag: "freeform" as const, width, height } },
});

const openToolbar = (width: number, height: number) =>
  Story.start(PreviewSurfaceNoDeps, sizedProps(width, height))
    .keepPending("settings")
    .send(PreviewSurfaceMessage.ToggledDeviceToolbar());

const commitKeys = (s: ReturnType<typeof openToolbar>) =>
  s.current.pending.flatMap(({ command }) =>
    command.name === "t3/preview/CommitViewport" ? [command.args] : [],
  );

it("leaving an untouched viewport field keeps another client's resize, as apps/web (#51332)", () => {
  const s = openToolbar(1280, 720)
    .props(() => sizedProps(1024, 768))
    .send(PreviewSurfaceMessage.LeftDeviceToolbar());
  assert.deepStrictEqual(commitKeys(s), []);
  // A typed size still applies when focus leaves the toolbar.
  s.send(PreviewSurfaceMessage.UpdatedViewportSize({ axis: "width", value: "900" })).send(
    PreviewSurfaceMessage.LeftDeviceToolbar(),
  );
  assert.deepStrictEqual(commitKeys(s), [
    { threadId, tabId: "tab-1", width: 900, height: 768, key: "freeform:900:768:", version: 1 },
  ]);
  assert.isNull(s.current.model.sizeDraft);
});

it("a quick second arrow-key resize is not lost when the first one lands, as apps/web (#51342)", () => {
  const press = PreviewSurfaceMessage.PressedResizeKey({
    direction: "east",
    key: "ArrowRight",
    shift: false,
  });
  const s = openToolbar(800, 600).send(press).send(PreviewSurfaceMessage.ElapsedResizeKeys());
  assert.deepStrictEqual(commitKeys(s), [
    { threadId, tabId: "tab-1", width: 810, height: 600, key: "freeform:810:600:", version: 2 },
  ]);
  // The second press comes while the first is in flight, then the server takes the first.
  s.send(press).props(() => sizedProps(810, 600));
  s.resolve(
    CommitViewport,
    PreviewSurfaceMessage.SettledViewportCommit({
      key: "freeform:810:600:",
      version: 2,
      failure: null,
    }),
  );
  assert.strictEqual(s.current.model.viewportEdit?.width, 820);
  s.send(PreviewSurfaceMessage.ElapsedResizeKeys());
  assert.deepStrictEqual(commitKeys(s), [
    { threadId, tabId: "tab-1", width: 820, height: 600, key: "freeform:820:600:", version: 4 },
  ]);
});

it("a pointer drag survives an earlier resize's commit landing, as apps/web (#61507)", () => {
  const drag = (event: ViewportDragEvent) =>
    PreviewSurfaceMessage.DraggedViewport({ direction: "east", event });
  const s = openToolbar(800, 600)
    .send(drag(ViewportDragEvent.Moved({ width: 900, height: 600 })))
    .send(drag(ViewportDragEvent.Finished()));
  assert.deepStrictEqual(commitKeys(s), [
    { threadId, tabId: "tab-1", width: 900, height: 600, key: "freeform:900:600:", version: 2 },
  ]);
  // A second drag starts while the first is in flight; the server takes the first, then it ends.
  s.send(drag(ViewportDragEvent.Moved({ width: 950, height: 600 }))).props(() =>
    sizedProps(900, 600),
  );
  s.resolve(
    CommitViewport,
    PreviewSurfaceMessage.SettledViewportCommit({
      key: "freeform:900:600:",
      version: 2,
      failure: null,
    }),
  );
  assert.strictEqual(s.current.model.viewportEdit?.width, 950);
  s.send(drag(ViewportDragEvent.Finished()));
  assert.deepStrictEqual(commitKeys(s), [
    { threadId, tabId: "tab-1", width: 950, height: 600, key: "freeform:950:600:", version: 4 },
  ]);
});

it("a locked viewport keeps the ratio it was locked at through rounded sizes, as apps/web (#51343)", () => {
  const s = openToolbar(1000, 333).send(PreviewSurfaceMessage.PressedAspectLock());
  assert.strictEqual(s.current.model.aspectRatio, 1000 / 333);
  s.send(PreviewSurfaceMessage.UpdatedViewportSize({ axis: "width", value: "1001" }));
  assert.strictEqual(s.current.model.sizeDraft?.height, "333");
  s.send(PreviewSurfaceMessage.SubmittedViewportSize()).props(() => sizedProps(1001, 333));
  // 1001 × 333 still rounds to the locked ratio, so the lock does not drift to 1001 / 333.
  assert.strictEqual(s.current.model.aspectRatio, 1000 / 333);
  s.send(PreviewSurfaceMessage.UpdatedViewportSize({ axis: "width", value: "2000" }));
  assert.strictEqual(s.current.model.sizeDraft?.height, "666");
  // A viewport another client set gives the lock its own ratio.
  s.props(() => sizedProps(800, 600)).send(
    PreviewSurfaceMessage.UpdatedViewportSize({ axis: "width", value: "400" }),
  );
  assert.strictEqual(s.current.model.sizeDraft?.height, "300");
  assert.strictEqual(s.current.model.aspectRatio, 800 / 600);
});

it("locking the aspect ratio applies a typed size and locks its ratio, as apps/web (#62960)", () => {
  const s = openToolbar(800, 600)
    .send(PreviewSurfaceMessage.UpdatedViewportSize({ axis: "width", value: "1000" }))
    .send(PreviewSurfaceMessage.PressedAspectLock());
  assert.deepStrictEqual(commitKeys(s), [
    { threadId, tabId: "tab-1", width: 1000, height: 600, key: "freeform:1000:600:", version: 1 },
  ]);
  s.props(() => sizedProps(1000, 600)).send(
    PreviewSurfaceMessage.UpdatedViewportSize({ axis: "width", value: "500" }),
  );
  assert.strictEqual(s.current.model.sizeDraft?.height, "300");
});

it("the capture notice says Copied! only once the path is copied, as apps/web (#59774)", () => {
  const artifact = {
    id: "shot-1",
    path: "/Users/me/.t3/captures/shot-1.png",
    mimeType: "image/png",
    sizeBytes: 80,
  };
  const s = Story.start(PreviewSurfaceNoDeps, props)
    .keepPending("settings")
    .send(PreviewSurfaceMessage.SavedCapture({ kind: "screenshot", artifact }))
    .send(PreviewSurfaceMessage.PressedCopyCapturePath())
    .resolve(CopyTextReportingFailure, "Failed to copy text to the clipboard.")
    .sent(
      Toast.Owner,
      Toast.add({
        id: "preview-capture-copy",
        variant: "error",
        title: "Unable to copy screenshot path",
        description: "Failed to copy text to the clipboard.",
      }),
    );
  assert.isFalse(s.current.model.capture?.pathCopied);
  s.send(PreviewSurfaceMessage.PressedCopyCapturePath()).resolve(CopyTextReportingFailure, null);
  assert.isTrue(s.current.model.capture?.pathCopied);
  s.resolve(WaitPathCopied, PreviewSurfaceMessage.ElapsedPathCopied());
  assert.isFalse(s.current.model.capture?.pathCopied);
});

it("an answer to a browser dialog names the dialog it answers, as apps/web (#66484)", () => {
  const s = Story.start(PreviewSurfaceNoDeps, props)
    .keepPending("settings")
    .send(
      PreviewSurfaceMessage.ReportedBrowser({
        event: ServerBrowserEvent.ChangedControl({
          canOperate: true,
          controller: "you",
          dialog: { dialogId: "dialog-2", type: "confirm", message: "Leave?", defaultValue: "" },
        }),
      }),
    )
    .send(PreviewSurfaceMessage.PressedAnswerDialog({ accept: true }));
  assert.deepStrictEqual(
    s.current.model.command?.action,
    BrowserAction.AnswerDialog({ dialogId: "dialog-2", accept: true, promptText: "" }),
  );
});
