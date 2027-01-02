import { mSource } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";

import {
  ACTIONS_TILE,
  CAMERA_TILE,
  SECRET_TILE,
  assembleSelectedImages,
  attachmentAddLabel,
  attachmentAddingLabel,
  attachmentDeniedNote,
  attachmentFailedNotice,
  attachmentFullNotice,
  attachmentLimitedNote,
  attachmentPhotoAccessibilityLabel,
  beginDragSelection,
  beginExternal,
  buildDesktopAttachTiles,
  buildPhotoSheetTiles,
  buildSourceSheetLayout,
  composerAttachmentButtonDisabled,
  countSelectedMedia,
  endExternal,
  enterFullCamera,
  exitFullCamera,
  flipFacing,
  formatVideoDuration,
  gridForWidth,
  gridRowCount,
  initialGridFrame,
  initialSheetMode,
  isCameraLive,
  keepAvailable,
  limitedAccessCardCopy,
  mergeFeedPhotos,
  photoAccessActions,
  photoAccessOf,
  photoGridIndexAtPoint,
  selectCapturedPhoto,
  selectedIn,
  selectionLimit,
  shouldBeginPhotoDragSelection,
  shouldOpenAttachmentDirectly,
  shouldShowLimitedAccessCard,
  showsRecents,
  toggleSelection,
  updateDragSelection,
  withSelected,
} from "./attachmentPicker.ts";

describe("attachmentPicker", () => {
  it("models photo access transitions and actions", () => {
    expect(photoAccessOf("all")).toEqual({ kind: "full" });
    expect(photoAccessOf("limited")).toEqual({ kind: "limited" });
    expect(photoAccessOf("denied")).toEqual({ kind: "none", reason: "denied" });
    expect(photoAccessOf("restricted")).toEqual({ kind: "none", reason: "restricted" });
    expect(photoAccessOf("unavailable")).toEqual({ kind: "none", reason: "systemOnly" });
    expect(photoAccessOf("undetermined")).toBeNull();

    expect(showsRecents(photoAccessOf("all"))).toBe(true);
    expect(showsRecents(photoAccessOf("limited"))).toBe(true);
    expect(showsRecents(photoAccessOf("denied"))).toBe(false);
    expect(showsRecents(null)).toBe(false);

    expect(photoAccessActions(photoAccessOf("all"))).toEqual(["library"]);
    expect(photoAccessActions(photoAccessOf("limited"))).toEqual(["library", "manage"]);
    expect(photoAccessActions(photoAccessOf("denied"))).toEqual(["library", "settings"]);
    expect(photoAccessActions(photoAccessOf("restricted"))).toEqual(["library"]);
  });

  it("enforces SheetMode invariants across camera and external handoffs", () => {
    let mode = initialSheetMode();
    expect(isCameraLive(mode)).toBe(true);
    mode = withSelected(mode, ["p1", "p2"]);
    expect(selectedIn(mode)).toEqual(["p1", "p2"]);

    mode = enterFullCamera(mode, "back");
    expect(mode).toEqual({ kind: "fullCamera", facing: "back", selected: ["p1", "p2"] });
    expect(isCameraLive(mode)).toBe(true);

    mode = flipFacing(mode);
    expect(mode).toEqual({ kind: "fullCamera", facing: "front", selected: ["p1", "p2"] });

    mode = exitFullCamera(mode);
    expect(mode).toEqual({ kind: "grid", selected: ["p1", "p2"] });

    const external = beginExternal(mode, "secret");
    expect(external).toEqual({ kind: "external", source: "secret", selected: ["p1", "p2"] });
    expect(isCameraLive(external)).toBe(false);
    expect(selectedIn(external)).toEqual(["p1", "p2"]);
    // Second external handoff while already external is ignored.
    expect(beginExternal(external, "files")).toBe(external);

    const restored = endExternal(external);
    expect(restored).toEqual({ kind: "grid", selected: ["p1", "p2"] });
    expect(isCameraLive(restored)).toBe(true);
  });

  it("builds Row 1 tiles with Camera, Actions, and conditional Secret ahead of recent photos", () => {
    const photos = [
      { id: "p1", createdAt: 100, isScreenshot: false },
      { id: "p2", createdAt: 90, isScreenshot: true },
    ];
    expect(
      buildPhotoSheetTiles(photos, {
        showActionsTile: true,
        showSecretTile: true,
      }),
    ).toEqual([CAMERA_TILE, ACTIONS_TILE, SECRET_TILE, ...photos]);

    expect(
      buildPhotoSheetTiles(photos, {
        showActionsTile: true,
        showSecretTile: false,
      }),
    ).toEqual([CAMERA_TILE, ACTIONS_TILE, ...photos]);

    expect(
      buildPhotoSheetTiles(photos, {
        showActionsTile: false,
        showSecretTile: false,
      }),
    ).toEqual([CAMERA_TILE, ...photos]);
  });

  it("builds Android source sheet and desktop attach tile layouts from capabilities", () => {
    expect(
      buildSourceSheetLayout({
        showActionsTile: true,
        showSecretTile: true,
      }),
    ).toEqual({
      rowTiles: ["camera", "actions", "photos"],
      showSecretRow: true,
    });

    expect(
      buildDesktopAttachTiles({
        supportsFiles: true,
        supportsFolder: true,
        supportsSecret: true,
        supportsCamera: true,
      }),
    ).toEqual(["files", "folder", "secret", "camera"]);

    expect(
      buildDesktopAttachTiles({
        supportsFiles: true,
        supportsFolder: false,
        supportsSecret: false,
        supportsCamera: false,
      }),
    ).toEqual(["files"]);
  });

  it("opens directly when the sheet host is available and keeps + enabled for queuing", () => {
    expect(
      shouldOpenAttachmentDirectly({ attachmentSheetAvailable: true, hasAnySource: true }),
    ).toBe(true);
    expect(
      shouldOpenAttachmentDirectly({ attachmentSheetAvailable: false, hasAnySource: true }),
    ).toBe(false);
    expect(
      composerAttachmentButtonDisabled({
        disabled: false,
        submitting: true,
        allowQueueWhileSubmitting: true,
      }),
    ).toBe(false);
    expect(
      composerAttachmentButtonDisabled({
        disabled: false,
        submitting: true,
        allowQueueWhileSubmitting: false,
      }),
    ).toBe(true);
  });

  it("orders multi-selection and merges captured photos ahead of recents", () => {
    expect(selectionLimit({ multiple: false, maxFiles: 8 })).toBe(1);
    expect(selectionLimit({ multiple: true, maxFiles: 8 })).toBe(8);
    expect(selectionLimit({ multiple: true })).toBe(10);

    let sel: readonly string[] = [];
    sel = toggleSelection(sel, "a", 2);
    sel = toggleSelection(sel, "b", 2);
    expect(sel).toEqual(["a", "b"]);
    // At cap: returns identical reference.
    expect(toggleSelection(sel, "c", 2)).toBe(sel);
    // Deselecting shifts remaining items.
    sel = toggleSelection(sel, "a", 2);
    expect(sel).toEqual(["b"]);
    // Keep available preserves reference when all exist.
    expect(keepAvailable(sel, new Set(["b", "c"]))).toBe(sel);
    expect(keepAvailable(sel, new Set(["c"]))).toEqual([]);

    const merged = mergeFeedPhotos(
      [
        {
          id: "cap:1",
          createdAt: 200,
          image: { uri: "file:///tmp/1.jpg", name: "1.jpg", type: "image/jpeg", size: 10 },
          capturing: false,
          assetId: "asset-1",
        },
      ],
      [
        { id: "asset-1", createdAt: 200, isScreenshot: false },
        { id: "asset-2", createdAt: 150, isScreenshot: true },
      ],
    );
    expect(merged.map((item) => item.id)).toEqual(["cap:1", "asset-2"]);
    expect(selectCapturedPhoto(["asset-2"], "cap:1", 2)).toEqual(["asset-2", "cap:1"]);

    const resolved = new Map([["cap:1", { name: "1.jpg" }]]);
    expect(assembleSelectedImages(["cap:1", "missing"], resolved)).toEqual({
      images: [{ name: "1.jpg" }],
      failed: ["missing"],
    });
  });

  it("computes grid dimensions and limited-access privacy card threshold", () => {
    expect(initialGridFrame(390, 66, { left: 84, right: 0 })).toEqual({ top: 66, width: 306 });
    expect(gridForWidth(390)).toEqual({ columns: 3, side: (390 - 4) / 3 });
    expect(gridForWidth(700).columns).toBeGreaterThanOrEqual(6);
    expect(gridRowCount(6, 3)).toBe(2);
    expect(gridRowCount(7, 3)).toBe(3);

    expect(
      shouldShowLimitedAccessCard({
        hasManageAction: true,
        tileCount: 6,
        columns: 3,
        photosLoaded: true,
      }),
    ).toBe(true);
    expect(
      shouldShowLimitedAccessCard({
        hasManageAction: true,
        tileCount: 7,
        columns: 3,
        photosLoaded: true,
      }),
    ).toBe(false);
    expect(
      shouldShowLimitedAccessCard({
        hasManageAction: true,
        tileCount: 4,
        columns: 3,
        photosLoaded: false,
      }),
    ).toBe(false);
  });

  it("formats T3-branded copy and video durations cleanly", () => {
    expect(formatVideoDuration(0)).toBe("0:00");
    expect(formatVideoDuration(-5)).toBe("0:00");
    expect(formatVideoDuration(14)).toBe("0:14");
    expect(formatVideoDuration(59.6)).toBe("1:00");
    expect(formatVideoDuration(65)).toBe("1:05");
    expect(formatVideoDuration(3723)).toBe("1:02:03");
    expect(formatVideoDuration(null)).toBe("");
    expect(formatVideoDuration(undefined)).toBe("");
    expect(formatVideoDuration(Number.NaN)).toBe("");

    expect(
      countSelectedMedia(
        ["p1", "v1", "v2"],
        [
          { id: "p1", mediaType: "photo" },
          { id: "v1", mediaType: "video" },
          { id: "v2", mediaType: "video" },
        ],
      ),
    ).toEqual({ photos: 1, videos: 2 });

    expect(attachmentAddLabel({ photos: 1, videos: 0 }, mSource)).toBe("Add 1 Photo");
    expect(attachmentAddLabel({ photos: 3, videos: 0 }, mSource)).toBe("Add 3 Photos");
    expect(attachmentAddLabel({ photos: 0, videos: 1 }, mSource)).toBe("Add 1 Video");
    expect(attachmentAddLabel({ photos: 0, videos: 2 }, mSource)).toBe("Add 2 Videos");
    expect(attachmentAddLabel({ photos: 1, videos: 1 }, mSource)).toBe("Add 2 Items");
    expect(attachmentAddLabel({ photos: 1, videos: 0, others: 1 }, mSource)).toBe("Add 2 Items");
    expect(attachmentAddingLabel(null, mSource)).toBe("Adding…");
    expect(attachmentAddingLabel(0.42, mSource)).toBe("Downloading from iCloud, 42%");
    expect(attachmentFullNotice(8, mSource)).toBe("You can add up to 8 photos at a time.");
    expect(attachmentFullNotice(8, mSource, { allowVideos: true })).toBe(
      "You can add up to 8 items at a time.",
    );
    expect(attachmentFailedNotice(1, 2, mSource)).toContain("One photo couldn’t be loaded.");
    expect(attachmentFailedNotice(1, 2, mSource, { allowVideos: true })).toContain(
      "One item couldn’t be loaded.",
    );
    expect(attachmentLimitedNote(mSource)).toBe("T3 Code sees only the photos you chose.");
    expect(attachmentLimitedNote(mSource, { allowVideos: true })).toBe(
      "T3 Code sees only the photos and videos you chose.",
    );
    expect(attachmentDeniedNote({ canScan: true, allowFiles: true }, mSource)).toContain(
      "T3 Code can’t see your photos.",
    );
    expect(
      attachmentDeniedNote({ canScan: true, allowFiles: true, allowVideos: true }, mSource),
    ).toContain("T3 Code can’t see your photos and videos.");
    expect(limitedAccessCardCopy({ hasLibrary: true }, mSource).action).toBe("Choose more photos");
    expect(limitedAccessCardCopy({ hasLibrary: true, allowVideos: true }, mSource).action).toBe(
      "Choose more photos & videos",
    );

    expect(
      attachmentPhotoAccessibilityLabel(
        { createdAt: null, isScreenshot: false, mediaType: "video", duration: 74 },
        "en-US",
        mSource,
      ),
    ).toBe("Video, 1:14");
    expect(
      attachmentPhotoAccessibilityLabel(
        { createdAt: null, isScreenshot: false, mediaType: "video", duration: null },
        "en-US",
        mSource,
      ),
    ).toBe("Video");
    expect(
      attachmentPhotoAccessibilityLabel(
        { createdAt: 1_700_000_000_000, isScreenshot: false, mediaType: "video", duration: 14 },
        "en-US",
        mSource,
      ),
    ).toContain("Video, 0:14, ");
  });

  it("maps photo grid coordinates while excluding leading action tiles on start and clamping mid-drag", () => {
    const metrics = {
      columns: 3,
      side: 128,
      gap: 2,
      leadingCount: 3,
      photoCount: 7,
      contentInsetLeft: 0,
      contentInsetTop: 2,
    };

    // Row 0 contains Camera, Scan/Files, and Secret — never starts a photo drag.
    expect(photoGridIndexAtPoint({ x: 64, y: 66 }, metrics)).toBeNull();
    expect(photoGridIndexAtPoint({ x: 194, y: 66 }, metrics)).toBeNull();
    expect(photoGridIndexAtPoint({ x: 324, y: 66 }, metrics)).toBeNull();
    // Row 1 holds photos 0, 1, 2.
    expect(photoGridIndexAtPoint({ x: 64, y: 196 }, metrics)).toBe(0);
    expect(photoGridIndexAtPoint({ x: 194, y: 196 }, metrics)).toBe(1);
    expect(photoGridIndexAtPoint({ x: 324, y: 196 }, metrics)).toBe(2);
    // Row 3 Col 0 holds photo 6; Col 1 is past the last photo.
    expect(photoGridIndexAtPoint({ x: 64, y: 456 }, metrics)).toBe(6);
    expect(photoGridIndexAtPoint({ x: 194, y: 456 }, metrics)).toBeNull();
    expect(photoGridIndexAtPoint({ x: -10, y: 196 }, metrics)).toBeNull();
    expect(photoGridIndexAtPoint({ x: 400, y: 196 }, metrics)).toBeNull();

    // During an active drag, sweeping over Row 0 or past the edges clamps cleanly into [0, photoCount - 1].
    expect(photoGridIndexAtPoint({ x: 194, y: 66 }, metrics, { clamp: true })).toBe(0);
    expect(photoGridIndexAtPoint({ x: -20, y: -10 }, metrics, { clamp: true })).toBe(0);
    expect(photoGridIndexAtPoint({ x: 450, y: 196 }, metrics, { clamp: true })).toBe(2);
    expect(photoGridIndexAtPoint({ x: 324, y: 900 }, metrics, { clamp: true })).toBe(6);

    // Safe-area left inset (e.g. Nitro List contentPadding.left on Duo/landscape).
    const insetMetrics = { ...metrics, contentInsetLeft: 84 };
    expect(photoGridIndexAtPoint({ x: 40, y: 196 }, insetMetrics)).toBeNull();
    expect(photoGridIndexAtPoint({ x: 84 + 64, y: 196 }, insetMetrics)).toBe(0);

    expect(shouldBeginPhotoDragSelection({ limit: 8, isBusy: false, photoCount: 7 })).toBe(true);
    expect(shouldBeginPhotoDragSelection({ limit: 1, isBusy: false, photoCount: 7 })).toBe(false);
    expect(shouldBeginPhotoDragSelection({ limit: 8, isBusy: true, photoCount: 7 })).toBe(false);
    expect(shouldBeginPhotoDragSelection({ limit: 8, isBusy: false, photoCount: 0 })).toBe(false);
  });

  it("models iOS anchor-range drag selection, reversal, deselect mode, cap, and live list shifts", () => {
    const photos = Array.from({ length: 10 }, (_, index) => ({
      id: `p${index}`,
      createdAt: 1000 - index,
      isScreenshot: false,
    }));

    // Unselected anchor -> select mode; preserves existing baseline badge order.
    const started = beginDragSelection(photos, ["p4"], 2, 5);
    expect(started).not.toBeNull();
    if (!started) throw new Error("expected drag selection to start");
    expect(started.session.mode).toBe("select");
    expect(started.selected).toEqual(["p4", "p2"]);
    expect(started.hitLimit).toBe(false);

    // Drag forward across rows (2 -> 5): selects 2, 3, 4(existing), 5.
    const forward = updateDragSelection(photos, started.session, 5, 5);
    expect(forward.selected).toEqual(["p4", "p2", "p3", "p5"]);
    expect(forward.hitLimit).toBe(false);

    // Drag past cap (limit 5): fills in drag order and flags hitLimit.
    const capped = updateDragSelection(photos, forward.session, 8, 5);
    expect(capped.selected).toEqual(["p4", "p2", "p3", "p5", "p6"]);
    expect(capped.hitLimit).toBe(true);

    // Pull back under cap: vacated photos revert to baseline (p4 stays selected!).
    const pulledBack = updateDragSelection(photos, capped.session, 3, 5);
    expect(pulledBack.selected).toEqual(["p4", "p2", "p3"]);
    expect(pulledBack.hitLimit).toBe(false);

    // Pull back past anchor (2 -> 0): range flips cleanly to 2, 1, 0; p3 reverts, p4 stays.
    const reversed = updateDragSelection(photos, pulledBack.session, 0, 5);
    expect(reversed.selected).toEqual(["p4", "p2", "p1", "p0"]);

    // Already-selected anchor -> deselect mode; pulling back restores baseline items in original order.
    const deselectStart = beginDragSelection(photos, ["p1", "p2", "p3", "p4", "p5"], 2, 5);
    if (!deselectStart) throw new Error("expected deselect drag to start");
    expect(deselectStart.session.mode).toBe("deselect");
    expect(deselectStart.selected).toEqual(["p1", "p3", "p4", "p5"]);

    const deselectForward = updateDragSelection(photos, deselectStart.session, 4, 5);
    expect(deselectForward.selected).toEqual(["p1", "p5"]);

    const deselectPulledBack = updateDragSelection(photos, deselectForward.session, 3, 5);
    expect(deselectPulledBack.selected).toEqual(["p1", "p4", "p5"]);

    // Live photo prepended mid-drag: anchorId stays locked to p2 instead of drifting to p1.
    const shiftedPhotos = [{ id: "new-capture", createdAt: 2000, isScreenshot: false }, ...photos];
    const afterShift = updateDragSelection(shiftedPhotos, started.session, 5, 5);
    expect(afterShift.session.anchorIndex).toBe(3); // p2 shifted from 2 -> 3
    expect(afterShift.selected).toEqual(["p4", "p2", "p3"]);
  });
});
