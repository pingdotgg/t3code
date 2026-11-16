import { ThreadId } from "@t2code/contracts/baseSchemas";
import type { DesktopPreviewTabState } from "@t2code/contracts/ipc";
import { PreviewReportStatusInput } from "@t2code/contracts";
import { Schema } from "effect";
import { describe, expect, it } from "vite-plus/test";

import { useBrowserSurfaceStore } from "~/browser/browserSurfaceStore";

import { buildReportInput, createCaptureActivity, projectDesktopState } from "./usePreviewBridge";

const isPreviewReportStatusInput = Schema.is(PreviewReportStatusInput);

const favicon = {
  dataUrl: "data:image/png;base64,AAAA",
  pageUrl: "http://localhost:3000/app",
  capturedAt: 1,
};

function state(navStatus: DesktopPreviewTabState["navStatus"]): DesktopPreviewTabState {
  return {
    tabId: "tab-1",
    webContentsId: 1,
    navStatus,
    canGoBack: false,
    canGoForward: false,
    zoomFactor: 1,
    pictureInPicture: false,
    colorScheme: "system",
    audioMuted: false,
    audible: false,
    controller: "none",
    capturing: false,
    viewerSize: null,
    favicon,
    updatedAt: "2026-08-09T00:00:00.000Z",
  };
}

describe("buildReportInput", () => {
  it("reports title changes at the same URL without repeating unrelated desktop updates", () => {
    const threadId = ThreadId.make("thread-1");
    const tabId = "tab-1";
    const url = "http://localhost:3000/app";
    let lastReport = {
      lastReportedUrl: null as string | null,
      lastReportedKind: null as DesktopPreviewTabState["navStatus"]["kind"] | null,
      lastReportedTitle: null as string | null,
    };
    const report = (nextState: DesktopPreviewTabState) => {
      const result = buildReportInput({ threadId, tabId, state: nextState, ...lastReport });
      if (result) {
        lastReport = result;
      }
      return result?.input.navStatus ?? null;
    };

    const loaded = state({ kind: "Success", url, title: "Original title" });
    expect(report(loaded)).toEqual({ _tag: "Success", url, title: "Original title" });
    expect(report(loaded)).toBeNull();

    const retitled = state({ kind: "Success", url, title: "Updated title" });
    expect(report(retitled)).toEqual({ _tag: "Success", url, title: "Updated title" });
    expect(
      report({
        ...retitled,
        audible: true,
        controller: "human",
        updatedAt: "2026-08-09T00:00:01.000Z",
      }),
    ).toBeNull();
  });

  it("reports a long emoji title as a valid status cut before a whole emoji", () => {
    const longTitle = `a${"😀".repeat(300)}`;
    const result = buildReportInput({
      threadId: ThreadId.make("thread-1"),
      tabId: "tab-1",
      state: state({ kind: "Success", url: "http://localhost:3000/app", title: longTitle }),
      lastReportedUrl: null,
      lastReportedKind: null,
      lastReportedTitle: null,
    });

    expect(isPreviewReportStatusInput(result!.input)).toBe(true);
    expect(result!.input.navStatus).toMatchObject({ title: `a${"😀".repeat(255)}` });
  });
});

describe("projectDesktopState", () => {
  it("keeps the native load failure details for the panel", () => {
    expect(
      projectDesktopState(
        state({
          kind: "LoadFailed",
          url: "https://example.com/",
          title: "",
          code: -105,
          description: "failed",
        }),
      ).navStatus,
    ).toEqual({
      _tag: "LoadFailed",
      url: "https://example.com/",
      title: "",
      code: -105,
      description: "failed",
    });
  });

  it("shows a retained icon only while the current document has the captured origin", () => {
    expect(
      projectDesktopState(
        state({ kind: "Loading", url: "http://localhost:3000/reload", title: "" }),
      ).favicon,
    ).toEqual(favicon);
    expect(
      projectDesktopState(
        state({
          kind: "LoadFailed",
          url: "https://example.com/",
          title: "",
          code: -105,
          description: "failed",
        }),
      ).favicon,
    ).toBeNull();
    expect(projectDesktopState(state({ kind: "Idle" })).favicon).toBeNull();
  });
});

describe("createCaptureActivity", () => {
  it("keeps the guest painting while the host captures it, alongside other activity", () => {
    const activity = () => useBrowserSurfaceStore.getState().activityByTabId["tab-1"];
    const recording = useBrowserSurfaceStore.getState().acquireActivity("tab-1");
    const capture = createCaptureActivity("tab-1");

    capture.update(true);
    capture.update(true);
    expect(activity()).toBe(2);
    capture.update(false);
    expect(activity()).toBe(1);
    capture.update(true);
    capture.release();
    capture.release();
    expect(activity()).toBe(1);
    recording();
    expect(activity()).toBeUndefined();
  });
});
