import { ThreadId } from "@t3tools/contracts";
import { Story } from "effect/ui/testing";
import { assert, it } from "@effect/vitest";

import { BrowserAction } from "../../domain/preview.ts";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "../../lib/keybindings.ts";
import { Toast } from "../../ui/index.ts";
import { ImportAppsWebHistory } from "./browserHistory.ts";
import {
  captureAttachPlan,
  PreviewSurfaceMessage,
  PreviewSurfaceNoDeps,
  UploadChooserFiles,
} from "./PreviewSurface.ts";
import { ServerBrowserEvent } from "./serverBrowser.ts";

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
    .keepPending(ImportAppsWebHistory)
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
    .keepPending(ImportAppsWebHistory)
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
    .keepPending(ImportAppsWebHistory)
    .send(PreviewSurfaceMessage.ReceivedDesktopHosted({ hosted: true }))
    .send(PreviewSurfaceMessage.PickedMoreItem({ value: "hard-reload" }));
  assert.deepStrictEqual(
    s.current.model.command?.action,
    BrowserAction.Reload({ ignoreCache: true }),
  );
  assert.isFalse(
    s.current.pending.some(({ command }) => command.name === "t3/preview/AdjustPreview"),
  );
});
