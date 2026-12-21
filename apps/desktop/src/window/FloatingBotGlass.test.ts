import {
  FLOATING_BOT_CONTENT_INSETS,
  FLOATING_BOT_DEFAULT_CONTENT_SIZE,
  FLOATING_BOT_MIN_CONTENT_SIZE,
  type FloatingBotGlassFrame,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  clampFloatingBotPosition,
  computeFloatingBotDraggedPosition,
  computeFloatingBotEdgeResizedBounds,
  computeFloatingBotPanelBounds,
  computeFloatingBotReleaseVelocity,
  computeFloatingBotResizedBounds,
  computeFloatingBotResizeSnapshot,
  createFloatingBotPlacementController,
  createWindowsFloatingBotGlass,
  finishFloatingBotResize,
  FLOATING_BOT_BOTTOM_MARGIN,
  FLOATING_BOT_COLLAPSE_SNAP_MARGIN,
  FLOATING_BOT_MIN_VISIBLE_EDGE,
  FLOATING_BOT_THROW_SPEED,
  floatingBotBoxForHeadroom,
  floatingBotCollectionBehavior,
  floatingBotBoxWithMinimumHeight,
  floatingBotCollapsedRestoreBox,
  floatingBotContentSize,
  floatingBotFeedMaskLocations,
  floatingBotFitHeadroom,
  floatingBotFrameFitsWindow,
  floatingBotGestureStartBox,
  floatingBotPanelSize,
  floatingBotPlacementArea,
  floatingBotThrowBoxAt,
  isCursorOnScreenEdge,
  isFloatingBotBoxVisibleOnDisplays,
  isFloatingBotCloseShortcutInput,
  isPointInsideFloatingBotFrame,
  parseFloatingBotGlassFrame,
  planFloatingBotThrow,
  recoverFloatingBotBoundsForDisplays,
  revealFloatingBotPanel,
  shiftFloatingBotGlassFrame,
  shouldRenderFloatingBotNativeGlass,
  toAppKitViewRect,
  type FloatingBotCursorSample,
  type FloatingBotNativeGlass,
  type FloatingBotPanelWindowLike,
  type FloatingBotRect,
  type FloatingBotRevealWindowLike,
} from "./FloatingBotGlass.ts";

describe("FloatingBotGlass", () => {
  const insets = FLOATING_BOT_CONTENT_INSETS;
  const workArea = { x: 100, y: 40, width: 1440, height: 900 };
  const area = floatingBotPlacementArea(workArea);
  const compact = FLOATING_BOT_DEFAULT_CONTENT_SIZE;
  const expanded = { width: compact.width, height: 572 };
  const panel = floatingBotPanelSize(compact, area);

  it("places the islands at bottom-center of the active display by default", () => {
    const bounds = computeFloatingBotPanelBounds(area, undefined, compact);
    expect(floatingBotContentSize(bounds)).toEqual(compact);
    // The islands sit centered, their bottom edge a margin above the work area's.
    expect(bounds.x + insets.left).toBe(100 + Math.round((1440 - compact.width) / 2));
    expect(bounds.y + bounds.height - insets.bottom).toBe(40 + 900 - FLOATING_BOT_BOTTOM_MARGIN);
  });

  it("allows dragging off-screen while keeping a grabbable strip inside the displays", () => {
    // Reopening from an overhanging offset still brings the whole panel back on screen.
    const bounds = computeFloatingBotPanelBounds(area, { x: 2000, y: 0 }, compact);
    expect(bounds.x + bounds.width - insets.right).toBe(100 + 1440);
    expect(bounds.y + insets.top).toBe(40);

    const clamped = clampFloatingBotPosition({ x: -500, y: 1200 }, panel, area);
    expect(clamped).toEqual({
      x: 100 - insets.left,
      y: 40 + 900 - panel.height + insets.bottom,
    });

    // Dragging past any outer edge leaves the panel overhanging where dropped, up to the grab strip.
    expect(
      computeFloatingBotDraggedPosition(
        { x: 500, y: 600 },
        { x: 420, y: 400 },
        { x: 300, y: 100, ...panel },
        area,
      ),
    ).toEqual({ x: 220, y: -100 });

    const farLeft = computeFloatingBotDraggedPosition(
      { x: 500, y: 500 },
      { x: -1500, y: 500 },
      { x: 300, y: 300, ...panel },
      area,
    );
    expect(farLeft.x + panel.width - insets.right).toBe(workArea.x + FLOATING_BOT_MIN_VISIBLE_EDGE);

    const farRight = computeFloatingBotDraggedPosition(
      { x: 500, y: 500 },
      { x: 2500, y: 500 },
      { x: 300, y: 300, ...panel },
      area,
    );
    expect(farRight.x + insets.left).toBe(
      workArea.x + workArea.width - FLOATING_BOT_MIN_VISIBLE_EDGE,
    );

    const farUp = computeFloatingBotDraggedPosition(
      { x: 500, y: 500 },
      { x: 500, y: -1500 },
      { x: 300, y: 300, ...panel },
      area,
    );
    expect(farUp.y + panel.height - insets.bottom).toBe(workArea.y + FLOATING_BOT_MIN_VISIBLE_EDGE);

    const farDown = computeFloatingBotDraggedPosition(
      { x: 500, y: 500 },
      { x: 500, y: 2500 },
      { x: 300, y: 300, ...panel },
      area,
    );
    expect(farDown.y + insets.top).toBe(
      workArea.y + workArea.height - FLOATING_BOT_MIN_VISIBLE_EDGE,
    );

    // A short conversation cropped from the top keeps its shown top grabbable at the bottom edge.
    const croppedDown = computeFloatingBotDraggedPosition(
      { x: 500, y: 500 },
      { x: 500, y: 2500 },
      { x: 300, y: 300, ...panel },
      area,
      [area],
      -150,
    );
    expect(croppedDown.y + 150 + insets.top).toBe(
      workArea.y + workArea.height - FLOATING_BOT_MIN_VISIBLE_EDGE,
    );

    // Multi-monitor dragging straddles horizontal and vertically stacked seams smoothly.
    const secondArea = floatingBotPlacementArea({ x: 1540, y: 40, width: 1440, height: 900 });
    expect(
      computeFloatingBotDraggedPosition(
        { x: 1300, y: 700 },
        { x: 1580, y: 500 },
        { x: 1044, y: 300, ...panel },
        secondArea,
        [area, secondArea],
      ),
    ).toEqual({ x: 1324, y: 100 });

    const upperArea = floatingBotPlacementArea({ x: 100, y: -860, width: 1440, height: 900 });
    expect(
      computeFloatingBotDraggedPosition(
        { x: 500, y: 200 },
        { x: 500, y: -40 },
        { x: 300, y: 120, ...panel },
        upperArea,
        [upperArea, area],
      ),
    ).toEqual({ x: 300, y: -120 });
  });

  it("recovers a visible panel only when a display change leaves it unreachable or oversized", () => {
    const overhanging = { x: workArea.x + workArea.width - 150, y: 200, ...panel };
    expect(isFloatingBotBoxVisibleOnDisplays(overhanging, [area])).toBe(true);
    expect(
      recoverFloatingBotBoundsForDisplays({
        box: overhanging,
        content: compact,
        nearestArea: area,
        allAreas: [area],
      }),
    ).toBeNull();

    // Unplugging the second monitor leaves a panel on it off-screen: recovery brings it inside.
    const onRemovedMonitor = { x: 2200, y: 200, ...panel };
    expect(isFloatingBotBoxVisibleOnDisplays(onRemovedMonitor, [area])).toBe(false);
    const recovered = recoverFloatingBotBoundsForDisplays({
      box: onRemovedMonitor,
      content: compact,
      nearestArea: area,
      allAreas: [area],
    });
    expect(recovered).toEqual({
      x: area.x + area.width - panel.width,
      y: 200,
      ...panel,
    });

    // A cropped panel pushed under a taller Dock is also recovered inside the display.
    const hiddenUnderDock = {
      x: 300,
      y: workArea.y + workArea.height - 150 - insets.top - 10,
      ...panel,
    };
    expect(isFloatingBotBoxVisibleOnDisplays(hiddenUnderDock, [area], -150)).toBe(false);
    expect(
      recoverFloatingBotBoundsForDisplays({
        box: hiddenUnderDock,
        content: compact,
        nearestArea: area,
        allAreas: [area],
        headroom: -150,
      }),
    ).toEqual({
      x: 300,
      y: area.y + area.height - panel.height,
      ...panel,
    });
  });

  it("expands upward when near bottom and downward when parked near the macOS menu bar without ratcheting", () => {
    const bottomParked = computeFloatingBotPanelBounds(area, undefined, compact);
    const expandedUp = computeFloatingBotResizedBounds(bottomParked, expanded, area);
    expect(expandedUp.y + expandedUp.height).toBe(bottomParked.y + bottomParked.height);
    expect(floatingBotContentSize(expandedUp)).toEqual(expanded);

    // Collapsing returns to the top the panel had before it grew.
    expect(computeFloatingBotResizedBounds(expandedUp, compact, area, bottomParked.y)).toEqual(
      bottomParked,
    );

    // On a short display the expanded panel sits nearer the top than the bottom;
    // the remembered top keeps collapse from ratcheting upward.
    const shortArea = floatingBotPlacementArea({ x: 0, y: 31, width: 1440, height: 600 });
    const shortBottomParked = computeFloatingBotPanelBounds(shortArea, undefined, compact);
    const shortExpanded = computeFloatingBotResizedBounds(shortBottomParked, expanded, shortArea);
    expect(
      computeFloatingBotResizedBounds(shortExpanded, compact, shortArea, shortBottomParked.y),
    ).toEqual(shortBottomParked);

    // Parked right under the menu bar: growing expands downward without shifting off-screen.
    const topParked = { x: 500, y: area.y, ...panel };
    const expandedDown = computeFloatingBotResizedBounds(topParked, expanded, area);
    expect(expandedDown.y).toBe(area.y);
    expect(floatingBotContentSize(expandedDown)).toEqual(expanded);
    expect(computeFloatingBotResizedBounds(expandedDown, compact, area, topParked.y)).toEqual(
      topParked,
    );

    // A tall panel has room neither above nor below, so the screen decides where its expansion
    // sits. Collapsing still returns it to where it was, not to where the screen pushed it.
    const tall = { width: compact.width, height: 632 };
    const tallParked = { x: 500, y: area.y + 70, ...floatingBotPanelSize(tall, area) };
    const squeezed = computeFloatingBotResizedBounds(
      tallParked,
      { width: tall.width, height: tall.height + 236 },
      area,
    );
    expect(squeezed.y).toBe(area.y);
    expect(computeFloatingBotResizedBounds(squeezed, tall, area, tallParked.y)).toEqual(tallParked);
    expect(computeFloatingBotResizedBounds(squeezed, tall, area).y).toBe(area.y);
  });

  it("widens rightward when room exists, slides left near the right edge, and restores x on shrink", () => {
    const wide = { width: 720, height: 480 };
    const leftParked = { x: 200, y: 400, ...panel };
    const widenedRight = computeFloatingBotResizedBounds(leftParked, wide, area);
    expect(widenedRight.x).toBe(leftParked.x);
    expect(floatingBotContentSize(widenedRight)).toEqual(wide);
    expect(
      computeFloatingBotResizedBounds(widenedRight, compact, area, leftParked.y, leftParked.x),
    ).toEqual(leftParked);

    // Parked flush against the right screen edge: widening extends leftward to stay on screen,
    // and closing restores the original right-edge anchor via collapsedX.
    const rightParked = { x: area.x + area.width - panel.width, y: 400, ...panel };
    const widenedLeft = computeFloatingBotResizedBounds(rightParked, wide, area);
    expect(widenedLeft.x + widenedLeft.width).toBe(area.x + area.width);
    expect(widenedLeft.x).toBeLessThan(rightParked.x);
    expect(
      computeFloatingBotResizedBounds(widenedLeft, compact, area, rightParked.y, rightParked.x),
    ).toEqual(rightParked);
  });

  it("resizes from a dragged edge, keeping the opposite edge and the minimum size", () => {
    const startBounds = { x: 600, y: 300, ...panel };
    const resize = (edge: "n" | "e" | "sw" | "nw", dx: number, dy: number) =>
      computeFloatingBotEdgeResizedBounds({
        edge,
        startCursor: { x: 0, y: 0 },
        currentCursor: { x: dx, y: dy },
        startBounds,
        area,
      }).bounds;

    expect(resize("e", 120, 50)).toEqual({ ...startBounds, width: panel.width + 120 });
    // The top edge follows the cursor; the composer's bottom edge stays put.
    expect(resize("n", 0, -80)).toEqual({
      ...startBounds,
      y: 220,
      height: panel.height + 80,
    });
    expect(resize("sw", -60, 40)).toEqual({
      x: 540,
      y: 300,
      width: panel.width + 60,
      height: panel.height + 40,
    });

    // Dragging far past the opposite corner stops at the minimum size without moving that corner.
    const squeezed = resize("nw", 5000, 5000);
    expect(floatingBotContentSize(squeezed)).toEqual(FLOATING_BOT_MIN_CONTENT_SIZE);
    expect(squeezed.x + squeezed.width).toBe(startBounds.x + startBounds.width);
    expect(squeezed.y + squeezed.height).toBe(startBounds.y + startBounds.height);

    // An edge stops at the display's border.
    expect(resize("e", 5000, 0).width).toBe(area.x + area.width - startBounds.x);
  });

  it("snaps vertical edge drags into and out of composer-only, preserving pre-collapse height", () => {
    const startBounds = { x: 600, y: 300, ...panel };
    const collapsedContentHeight = 120;
    const collapsedPanelHeight = collapsedContentHeight + insets.top + insets.bottom;
    const drag = (
      edge: "n" | "s" | "e" | "nw",
      dy: number,
      options?: {
        start?: typeof startBounds;
        dx?: number;
        startedCollapsed?: boolean;
        wasCollapsed?: boolean;
      },
    ) =>
      computeFloatingBotEdgeResizedBounds({
        edge,
        startCursor: { x: 0, y: 0 },
        currentCursor: { x: options?.dx ?? 0, y: dy },
        startBounds: options?.start ?? startBounds,
        area,
        collapsedContentHeight,
        startedCollapsed: options?.startedCollapsed ?? false,
        wasCollapsed: options?.wasCollapsed ?? false,
      });

    // Dragging the top edge down follows the cursor until the snap margin, then locks to composer-only.
    const almost = drag(
      "n",
      startBounds.height - collapsedPanelHeight - FLOATING_BOT_COLLAPSE_SNAP_MARGIN - 1,
    );
    expect(almost.collapsed).toBe(false);
    expect(almost.bounds.height).toBe(collapsedPanelHeight + FLOATING_BOT_COLLAPSE_SNAP_MARGIN + 1);

    const snapped = drag(
      "n",
      startBounds.height - collapsedPanelHeight - FLOATING_BOT_COLLAPSE_SNAP_MARGIN,
    );
    expect(snapped.collapsed).toBe(true);
    expect(snapped.bounds).toEqual({
      x: startBounds.x,
      y: startBounds.y + startBounds.height - collapsedPanelHeight,
      width: startBounds.width,
      height: collapsedPanelHeight,
    });
    // Dragging back up stays collapsed through hysteresis, then opens again.
    expect(
      drag("n", startBounds.height - collapsedPanelHeight - FLOATING_BOT_COLLAPSE_SNAP_MARGIN - 6, {
        wasCollapsed: true,
      }).collapsed,
    ).toBe(true);
    const reopenedMidDrag = drag(
      "n",
      startBounds.height - collapsedPanelHeight - FLOATING_BOT_COLLAPSE_SNAP_MARGIN - 12,
      { wasCollapsed: true },
    );
    expect(reopenedMidDrag.collapsed).toBe(false);
    expect(reopenedMidDrag.bounds.height).toBe(
      collapsedPanelHeight + FLOATING_BOT_COLLAPSE_SNAP_MARGIN + 12,
    );

    // Dragging the bottom edge upward also collapses, keeping the top edge anchored.
    const bottomSnapped = drag("s", -(startBounds.height - collapsedPanelHeight));
    expect(bottomSnapped.collapsed).toBe(true);
    expect(bottomSnapped.bounds).toEqual({
      x: startBounds.x,
      y: startBounds.y,
      width: startBounds.width,
      height: collapsedPanelHeight,
    });

    // A short or empty conversation fitted below MIN_CONTENT_SIZE still drags down to composer-only,
    // while a zero-move click does not collapse.
    const shortStart = {
      x: startBounds.x,
      y: startBounds.y + startBounds.height - (184 + insets.top + insets.bottom),
      width: startBounds.width,
      height: 184 + insets.top + insets.bottom,
    };
    expect(drag("n", 0, { start: shortStart }).collapsed).toBe(false);
    const shortCollapsed = drag("n", 50, { start: shortStart });
    expect(shortCollapsed.collapsed).toBe(true);
    expect(shortCollapsed.bounds.height).toBe(collapsedPanelHeight);

    // Starting already in composer-only: small wobbles stay collapsed, pulling up leaves it, and
    // a side drag changes width without leaving composer-only.
    const collapsedStart = snapped.bounds;
    expect(
      drag("n", -10, { start: collapsedStart, startedCollapsed: true, wasCollapsed: true })
        .collapsed,
    ).toBe(true);
    const pulledUp = drag("n", -FLOATING_BOT_COLLAPSE_SNAP_MARGIN, {
      start: collapsedStart,
      startedCollapsed: true,
      wasCollapsed: true,
    });
    expect(pulledUp.collapsed).toBe(false);
    expect(pulledUp.bounds.height).toBe(collapsedPanelHeight + FLOATING_BOT_COLLAPSE_SNAP_MARGIN);
    const widened = drag("e", 0, {
      start: collapsedStart,
      dx: 60,
      startedCollapsed: true,
      wasCollapsed: true,
    });
    expect(widened.collapsed).toBe(true);
    expect(widened.bounds.width).toBe(collapsedStart.width + 60);

    // Restoring the pre-collapse box keeps the collapsed bottom edge in place.
    const restored = floatingBotCollapsedRestoreBox(
      { ...collapsedStart, width: collapsedStart.width + 60 },
      520,
    );
    expect(restored).toEqual({
      x: collapsedStart.x,
      y: collapsedStart.y + collapsedStart.height - 520,
      width: collapsedStart.width + 60,
      height: 520,
    });

    // A composer-only bar moved right under the menu bar can start a move from its shown rect,
    // reopen there, and unfolds downward into the work area instead of off-screen.
    const headroom = floatingBotFitHeadroom(panel, collapsedContentHeight);
    const topParkedBox = { x: 500, y: area.y + headroom, ...panel };
    expect(floatingBotGestureStartBox("move", topParkedBox, headroom, true)).toEqual({
      x: 500,
      y: area.y,
      width: panel.width,
      height: collapsedPanelHeight,
    });
    expect(
      computeFloatingBotPanelBounds(
        area,
        { x: topParkedBox.x - area.x, y: topParkedBox.y - area.y },
        compact,
        headroom,
      ),
    ).toEqual(topParkedBox);
    expect(floatingBotBoxForHeadroom(topParkedBox, 0, area)).toEqual({
      x: 500,
      y: area.y,
      ...panel,
    });
    // Unfolding a panel dragged partway off-screen preserves its horizontal and bottom overhang.
    const overhangingBox = { x: area.x + area.width - 100, y: area.y + headroom, ...panel };
    expect(floatingBotBoxForHeadroom(overhangingBox, 0, area, area.y)).toEqual({
      x: overhangingBox.x,
      y: area.y,
      ...panel,
    });
    const bottomOverhangingBox = {
      x: area.x + area.width - 100,
      y: area.y + area.height - 150,
      ...panel,
    };
    expect(
      floatingBotBoxForHeadroom(bottomOverhangingBox, -50, area, bottomOverhangingBox.y - headroom),
    ).toBe(bottomOverhangingBox);
    // A bottom-anchored box with room above stays put when unfolding.
    const bottomBox = computeFloatingBotPanelBounds(area, undefined, compact);
    expect(floatingBotBoxForHeadroom(bottomBox, 0, area)).toBe(bottomBox);
  });

  it("throws a release only while the cursor still moves fast, unless a screen edge stopped it", () => {
    const flick: FloatingBotCursorSample[] = Array.from({ length: 21 }, (_, index) => ({
      t: index * 8,
      x: Math.round(700 + 2.4 * index * 8),
      y: Math.round(500 - 0.6 * index * 8),
    }));
    const released = computeFloatingBotReleaseVelocity(flick, 160, false);
    expect(Math.round(released.x / 100)).toBe(24);
    expect(Math.round(released.y / 100)).toBe(-6);
    // A hand that rests before letting go puts the panel down.
    expect(computeFloatingBotReleaseVelocity(flick, 208, false)).toEqual({ x: 0, y: 0 });

    // A placement slows down to aim, so even a release before it stops stays far below a throw.
    const placement = Array.from({ length: 58 }, (_, index) => {
      const s = (index * 8) / 480;
      return {
        t: index * 8,
        x: Math.round(700 + 600 * (10 * s ** 3 - 15 * s ** 4 + 6 * s ** 5)),
        y: 500,
      };
    });
    const placed = computeFloatingBotReleaseVelocity(placement, 460, false);
    expect(Math.hypot(placed.x, placed.y)).toBeLessThan(FLOATING_BOT_THROW_SPEED / 2);

    // The screen edge held the cursor for 64 ms while the hand jittered: still the flick's speed.
    const display = { x: 100, y: 0, width: 1440, height: 940 };
    const held = [
      ...flick,
      ...Array.from({ length: 8 }, (_, index) => ({
        t: 168 + index * 8,
        x: flick[20]!.x,
        y: flick[20]!.y + (index % 2),
      })),
    ];
    expect(Math.round(computeFloatingBotReleaseVelocity(held, 224, true).x / 100)).toBe(24);
    expect(computeFloatingBotReleaseVelocity(held, 224, false)).toEqual({ x: 0, y: 0 });
    expect(isCursorOnScreenEdge({ x: 1539, y: 300 }, [display])).toBe(true);
    expect(isCursorOnScreenEdge({ x: 800, y: 300 }, [display])).toBe(false);
    // A seam to another screen does not hold the cursor.
    expect(isCursorOnScreenEdge({ x: 1539, y: 300 }, [display, { ...display, x: 1540 }])).toBe(
      false,
    );
  });

  it("flings a thrown panel past the screen edge and springs it back into view across displays", () => {
    const box = { x: 500, y: 300, ...panel };
    const throwAt = (velocity: { x: number; y: number }, from = box, areas = [area]) =>
      planFloatingBotThrow({ box: from, velocity, activeArea: area, allAreas: areas });
    const rightWall = area.x + area.width - panel.width;
    const bottomWall = area.y + area.height - panel.height;
    const sampleFlight = (flight: NonNullable<ReturnType<typeof throwAt>>) => {
      const points: Array<{ readonly t: number; readonly x: number; readonly y: number }> = [];
      for (let ms = 0; ms <= Math.ceil(flight.seconds * 1000); ms += 1) {
        const at = floatingBotThrowBoxAt(flight, ms / 1000);
        // Electron's native setPosition rejects IEEE -0 when a negative trajectory crosses 0.
        expect(Object.is(at.x, -0)).toBe(false);
        expect(Object.is(at.y, -0)).toBe(false);
        points.push({ t: ms / 1000, x: at.x, y: at.y });
      }
      return points;
    };

    // Cardinal throws carry release speed & direction past each screen edge, then return inside.
    const slowRight = throwAt({ x: 1500, y: 0 })!;
    const fastRight = throwAt({ x: 3500, y: 0 })!;
    const left = throwAt({ x: -2000, y: 0 })!;
    const up = throwAt({ x: 0, y: -2000 })!;
    const down = throwAt({ x: 0, y: 2000 })!;

    expect(slowRight.to).toEqual({ ...box, x: rightWall });
    expect(slowRight.stash).toEqual({ x: "right", y: null });
    expect(left.to).toEqual({ ...box, x: area.x });
    expect(left.stash).toEqual({ x: "left", y: null });
    expect(up.to).toEqual({ ...box, y: area.y });
    expect(up.stash).toEqual({ x: null, y: "top" });
    expect(down.to).toEqual({ ...box, y: bottomWall });
    expect(down.stash).toEqual({ x: null, y: "bottom" });

    const slowRightMaxX = Math.max(...sampleFlight(slowRight).map((p) => p.x));
    const fastRightMaxX = Math.max(...sampleFlight(fastRight).map((p) => p.x));
    expect(slowRightMaxX).toBeGreaterThan(rightWall + 80);
    expect(fastRightMaxX).toBeGreaterThan(slowRightMaxX + 100);
    expect(Math.min(...sampleFlight(left).map((p) => p.x))).toBeLessThan(area.x - 100);
    expect(Math.min(...sampleFlight(up).map((p) => p.y))).toBeLessThan(area.y - 100);
    expect(Math.max(...sampleFlight(down).map((p) => p.y))).toBeGreaterThan(bottomWall + 100);

    // Diagonal throw overshoots past both edges into the corner; steep throw drifts gently on X.
    const diagonal = throwAt({ x: -2000, y: -2000 })!;
    expect(diagonal.to).toEqual({ ...box, x: area.x, y: area.y });
    expect(diagonal.stash).toEqual({ x: "left", y: "top" });
    const diagonalSamples = sampleFlight(diagonal);
    expect(Math.min(...diagonalSamples.map((p) => p.x))).toBeLessThan(area.x - 100);
    expect(Math.min(...diagonalSamples.map((p) => p.y))).toBeLessThan(area.y - 100);

    const steep = throwAt({ x: -350, y: -2000 })!;
    expect(steep.to.y).toBe(area.y);
    expect(steep.to.x).toBeGreaterThan(area.x);
    expect(steep.to.x).toBeLessThan(box.x);
    expect(steep.stash).toEqual({ x: null, y: "top" });

    // Already against the top or corner, a throw still flies out past the edge and returns cleanly.
    const alongTop = throwAt({ x: -2000, y: -300 }, { ...box, y: area.y })!;
    expect(alongTop.to).toEqual({ ...box, x: area.x, y: area.y });
    expect(alongTop.stash).toEqual({ x: "left", y: "top" });
    expect(Math.min(...sampleFlight(alongTop).map((p) => p.x))).toBeLessThan(area.x - 100);

    const corner = { ...box, x: rightWall, y: bottomWall };
    const cornered = throwAt({ x: 2000, y: 2000 }, corner)!;
    expect(cornered.to).toEqual(corner);
    expect(cornered.stash).toEqual({ x: "right", y: "bottom" });
    expect(Math.max(...sampleFlight(cornered).map((p) => p.x))).toBeGreaterThan(rightWall + 100);
    expect(Math.max(...sampleFlight(cornered).map((p) => p.y))).toBeGreaterThan(bottomWall + 100);

    // Throws starting already partially off-screen work outward, inward across, and perpendicular.
    const offRight = { ...box, x: rightWall + 150 };
    const furtherOut = throwAt({ x: 2000, y: 0 }, offRight)!;
    expect(Math.max(...sampleFlight(furtherOut).map((p) => p.x))).toBeGreaterThan(offRight.x + 50);
    expect(furtherOut.to).toEqual({ ...box, x: rightWall });

    const backAcross = throwAt({ x: -2000, y: 0 }, offRight)!;
    expect(Math.min(...sampleFlight(backAcross).map((p) => p.x))).toBeLessThan(area.x - 100);
    expect(backAcross.to).toEqual({ ...box, x: area.x });

    const perpendicularUp = throwAt({ x: 0, y: -2000 }, offRight)!;
    expect(Math.min(...sampleFlight(perpendicularUp).map((p) => p.y))).toBeLessThan(area.y - 100);
    expect(perpendicularUp.to).toEqual({ ...box, x: rightWall, y: area.y });

    expect(throwAt({ x: FLOATING_BOT_THROW_SPEED - 1, y: 0 })).toBeNull();

    // Multi-monitor throw crosses the seam, overshoots the far display's outer edge, and returns.
    const nextScreen = floatingBotPlacementArea({ x: 1540, y: 40, width: 1440, height: 900 });
    const nextRightWall = nextScreen.x + nextScreen.width - panel.width;
    const across = throwAt({ x: 3000, y: 0 }, box, [area, nextScreen])!;
    expect(across.to.x).toBe(nextRightWall);
    expect(Math.max(...sampleFlight(across).map((p) => p.x))).toBeGreaterThan(nextRightWall + 150);

    // Initial velocity vector matches release speed and direction, and return from peak is monotonic.
    for (const [flight, velocity] of [
      [slowRight, { x: 1500, y: 0 }],
      [fastRight, { x: 3500, y: 0 }],
      [left, { x: -2000, y: 0 }],
      [up, { x: 0, y: -2000 }],
      [down, { x: 0, y: 2000 }],
      [diagonal, { x: -2000, y: -2000 }],
      [steep, { x: -350, y: -2000 }],
    ] as const) {
      expect(floatingBotThrowBoxAt(flight, 0)).toEqual(flight.from);
      const early = floatingBotThrowBoxAt(flight, 0.004);
      expect(Math.abs(early.x - flight.from.x - velocity.x * 0.004)).toBeLessThanOrEqual(2);
      expect(Math.abs(early.y - flight.from.y - velocity.y * 0.004)).toBeLessThanOrEqual(2);
      expect(floatingBotThrowBoxAt(flight, flight.seconds)).toEqual(flight.to);

      // After peak overshoot on X or Y, distance to `to` decreases monotonically back into screen.
      const samples = sampleFlight(flight);
      const distX = samples.map((p) => Math.abs(p.x - flight.to.x));
      if (flight.stash.x !== null) {
        const peakIdx = samples.reduce(
          (best, p, idx) =>
            (flight.stash.x === "right" ? p.x > samples[best]!.x : p.x < samples[best]!.x)
              ? idx
              : best,
          0,
        );
        for (let i = peakIdx + 1; i < distX.length; i += 1) {
          expect(distX[i]!).toBeLessThanOrEqual(distX[i - 1]!);
        }
      }
      const distY = samples.map((p) => Math.abs(p.y - flight.to.y));
      if (flight.stash.y !== null) {
        const peakIdx = samples.reduce(
          (best, p, idx) =>
            (flight.stash.y === "bottom" ? p.y > samples[best]!.y : p.y < samples[best]!.y)
              ? idx
              : best,
          0,
        );
        for (let i = peakIdx + 1; i < distY.length; i += 1) {
          expect(distY[i]!).toBeLessThanOrEqual(distY[i - 1]!);
        }
      }
    }
  });

  it("shows a moved panel again only once the page drew the box where the window has it", () => {
    const fits = (y: number, height: number, viewHeight: number, headroom: number) =>
      floatingBotFrameFitsWindow(
        { interactiveRect: { x: insets.left, y, width: compact.width, height } },
        viewHeight,
        new Set([headroom]),
      );
    const fitted = insets.top + compact.height + insets.bottom;
    expect(fits(insets.top, compact.height, fitted, 0)).toBe(true);
    // A frame from before the window grew for the height toggle still ends at the old bottom.
    expect(fits(insets.top, compact.height, fitted + 236, 0)).toBe(false);
    // Below the room a top-edge drag took, the box sits under the headroom the page was sent.
    expect(fits(500 + insets.top, compact.height, 500 + fitted, 500)).toBe(true);
    expect(fits(insets.top, 500 + compact.height, 500 + fitted, 500)).toBe(false);
    // A window that shows only the box's bottom 150 has the page measure that part at its top.
    expect(fits(insets.top, 150, insets.top + 150 + insets.bottom, -186)).toBe(true);
    // A frame from before the window shrank to it still ends at the old bottom.
    expect(fits(insets.top, compact.height, insets.top + 150 + insets.bottom, -186)).toBe(false);
  });

  it("shows the bottom of the box a short conversation fills, and starts edge drags where they are", () => {
    const box = computeFloatingBotPanelBounds(area, undefined, compact);
    expect(floatingBotFitHeadroom(box, 150)).toBe(-(compact.height - 150));
    expect(floatingBotFitHeadroom(box, 149.2)).toBe(-(compact.height - 150));
    expect(floatingBotFitHeadroom(box, compact.height + 40)).toBe(0);
    expect(floatingBotFitHeadroom(box, null)).toBe(0);

    const headroom = floatingBotFitHeadroom(box, 150);
    const shown = floatingBotGestureStartBox("n", box, headroom);
    expect(shown).toEqual({
      x: box.x,
      y: box.y + compact.height - 150,
      width: box.width,
      height: 150 + insets.top + insets.bottom,
    });
    // A side drag keeps the box the window cuts.
    expect(floatingBotGestureStartBox("e", box, headroom)).toEqual(box);
    expect(floatingBotGestureStartBox("move", box, headroom)).toEqual(box);

    // A press on the top or bottom edge that moves nothing changes nothing, though the box it
    // takes hold of is shorter than the minimum.
    const cursor = { x: shown.x + 100, y: shown.y };
    for (const edge of ["n", "s", "nw", "se"] as const) {
      const startBounds = floatingBotGestureStartBox(edge, box, headroom);
      expect(
        computeFloatingBotEdgeResizedBounds({
          edge,
          startCursor: cursor,
          currentCursor: cursor,
          startBounds,
          area,
        }).bounds,
      ).toEqual(startBounds);
    }
    // Dragged up, the top follows the cursor; it cannot go below the short box's own top.
    const drag = (deltaY: number) =>
      computeFloatingBotEdgeResizedBounds({
        edge: "n",
        startCursor: cursor,
        currentCursor: { x: cursor.x, y: cursor.y + deltaY },
        startBounds: shown,
        area,
      }).bounds;
    expect(drag(-30)).toEqual({ ...shown, y: shown.y - 30, height: shown.height + 30 });
    expect(drag(30)).toEqual(shown);
    // Released below the minimum, the box takes it upward, where the window crops it.
    const minHeight = FLOATING_BOT_MIN_CONTENT_SIZE.height + insets.top + insets.bottom;
    expect(floatingBotBoxWithMinimumHeight(drag(-30))).toEqual({
      ...shown,
      y: shown.y + shown.height - minHeight,
      height: minHeight,
    });
    expect(floatingBotBoxWithMinimumHeight(box)).toBe(box);
  });

  it("checks multi-rect Air-Float frames and interactive envelopes for click-through", () => {
    const frame = {
      rects: [
        { x: 12, y: 6, width: 380, height: 26, cornerRadius: 13, opacity: 1 },
        { x: 12, y: 280, width: 380, height: 48, cornerRadius: 20, opacity: 1 },
      ],
      interactiveRect: { x: 12, y: 180, width: 380, height: 148 },
    };
    // Inside a glass rect above the envelope
    expect(isPointInsideFloatingBotFrame({ x: 340, y: 215 }, { x: 300, y: 200 }, frame, 16)).toBe(
      true,
    );
    // Inside empty air between that rect (y=32) and a short bubble stack (y=180)
    expect(isPointInsideFloatingBotFrame({ x: 340, y: 300 }, { x: 300, y: 200 }, frame, 16)).toBe(
      false,
    );
    // Inside occupied bubble stack / composer
    expect(isPointInsideFloatingBotFrame({ x: 340, y: 420 }, { x: 300, y: 200 }, frame, 16)).toBe(
      true,
    );
  });

  it("converts CSS top-down coordinates to AppKit bottom-up coordinates when unflipped", () => {
    expect(toAppKitViewRect({ x: 12, y: 280, width: 380, height: 48 }, 348, false)).toEqual({
      x: 12,
      y: 20,
      width: 380,
      height: 48,
    });
    expect(toAppKitViewRect({ x: 12, y: 280, width: 380, height: 48 }, 348, true)).toEqual({
      x: 12,
      y: 280,
      width: 380,
      height: 48,
    });

    // The feed fades in over y 50–100 and out over y 300–350 of a 400pt view. An unflipped
    // layer's gradient runs bottom to top, so the fade-out stops come first.
    const mask = { fadeInStart: 50, fadeInEnd: 100, fadeOutStart: 300, fadeOutEnd: 350 };
    expect(floatingBotFeedMaskLocations(mask, 400, false)).toEqual([
      0, 0.125, 0.25, 0.75, 0.875, 1,
    ]);
    expect(floatingBotFeedMaskLocations(mask, 400, true)).toEqual([0, 0.125, 0.25, 0.75, 0.875, 1]);
    const lopsided = { fadeInStart: 0, fadeInEnd: 50, fadeOutStart: 300, fadeOutEnd: 400 };
    expect(floatingBotFeedMaskLocations(lopsided, 400, false)).toEqual([0, 0, 0.25, 0.875, 1, 1]);
    expect(floatingBotFeedMaskLocations(lopsided, 400, true)).toEqual([0, 0, 0.125, 0.75, 1, 1]);
  });

  it("validates and clamps multi-rect renderer glass frames", () => {
    const feedMask = { fadeInStart: 40, fadeInEnd: 68, fadeOutStart: 270, fadeOutEnd: 292 };
    expect(parseFloatingBotGlassFrame(null)).toBeNull();
    expect(parseFloatingBotGlassFrame({ rects: "bad", feedRects: [], isDark: true })).toBeNull();
    expect(
      parseFloatingBotGlassFrame({
        rects: [],
        feedRects: [],
        feedMask: { ...feedMask, fadeOutEnd: Number.NaN },
        isDark: true,
      }),
    ).toBeNull();
    // Finite, but far outside any view: AppKit would throw on it.
    expect(
      parseFloatingBotGlassFrame({
        rects: [],
        feedRects: [{ x: 12, y: -1e300, width: 300, height: 1e300, cornerRadius: 16, opacity: 1 }],
        feedMask,
        isDark: true,
      }),
    ).toBeNull();
    expect(
      parseFloatingBotGlassFrame({
        rects: [
          { x: 12, y: 6, width: 380, height: 26, cornerRadius: 13, opacity: 1.4 },
          { x: 12, y: 280, width: 380, height: 48, cornerRadius: 20, opacity: -0.2 },
        ],
        feedRects: [{ x: 12, y: 20, width: 300, height: 90, cornerRadius: 16, opacity: 1 }],
        feedMask,
        interactiveRect: { x: 12, y: 180, width: 380, height: 148 },
        backdrop: { x: 6, y: 174, width: 392, height: 160, cornerRadius: -4 },
        isDark: true,
      }),
    ).toEqual({
      rects: [
        { x: 12, y: 6, width: 380, height: 26, cornerRadius: 13, opacity: 1 },
        { x: 12, y: 280, width: 380, height: 48, cornerRadius: 20, opacity: 0 },
      ],
      feedRects: [{ x: 12, y: 20, width: 300, height: 90, cornerRadius: 16, opacity: 1 }],
      feedMask,
      interactiveRect: { x: 12, y: 180, width: 380, height: 148 },
      backdrop: { x: 6, y: 174, width: 392, height: 160, cornerRadius: 0 },
      fitHeight: null,
      composerOnlyHeight: null,
      composerOnly: false,
      isDark: true,
    });
    // The height the window shows must be a real one.
    expect(
      parseFloatingBotGlassFrame({ rects: [], feedRects: [], fitHeight: 148, isDark: true })
        ?.fitHeight,
    ).toBe(148);
    expect(
      parseFloatingBotGlassFrame({ rects: [], feedRects: [], fitHeight: 0, isDark: true }),
    ).toBeNull();
    expect(
      parseFloatingBotGlassFrame({
        rects: [],
        feedRects: [],
        composerOnlyHeight: 120,
        composerOnly: true,
        isDark: true,
      }),
    ).toMatchObject({ composerOnlyHeight: 120, composerOnly: true });
    expect(
      parseFloatingBotGlassFrame({
        rects: [],
        feedRects: [],
        composerOnlyHeight: 0,
        isDark: true,
      }),
    ).toBeNull();
    expect(
      parseFloatingBotGlassFrame({
        rects: [],
        feedRects: [],
        composerOnly: "yes",
        isDark: true,
      }),
    ).toBeNull();
    // A frame without a backdrop leaves it out, and a broken one rejects the frame.
    expect(
      parseFloatingBotGlassFrame({ rects: [], feedRects: [], isDark: false })?.backdrop,
    ).toBeNull();
    expect(
      parseFloatingBotGlassFrame({
        rects: [],
        feedRects: [],
        backdrop: { x: 6, y: 174, width: 392, height: 160, cornerRadius: Number.NaN },
        isDark: false,
      }),
    ).toBeNull();
  });

  it("keeps the panel off other Spaces and asks for MoveToActiveSpace only past Electron's panel setter", () => {
    const canJoinAllSpaces = 1n;
    const moveToActiveSpace = 2n;
    const fullScreenAuxiliary = 256n;
    for (const plainSetter of [true, false]) {
      const behavior = floatingBotCollectionBehavior(plainSetter);
      expect(behavior & canJoinAllSpaces).toBe(0n);
      expect(behavior & fullScreenAuxiliary).toBe(fullScreenAuxiliary);
      // Electron's own panel setter adds CanJoinAllSpaces, and AppKit throws on both bits together.
      expect((behavior & moveToActiveSpace) !== 0n).toBe(plainSetter);
    }
  });

  it("keeps the dragged height after a height resize on a short conversation, even below minimum", () => {
    const insetH = insets.top + insets.bottom;
    const shortFit = 185;
    const shownStart: FloatingBotRect = { x: 500, y: 671, width: 444, height: shortFit + insetH };

    // Top-edge enlarge past minimum stays at the dragged height without snapping back to 249.
    const draggedUp: FloatingBotRect = { ...shownStart, y: 551, height: 369 };
    const up = finishFloatingBotResize({
      kind: "n",
      dragged: draggedUp,
      startBox: shownStart,
      fitHeight: shortFit,
      minFitHeight: null,
      platform: "darwin",
    });
    expect(up.box).toEqual(draggedUp);
    expect(up.headroom).toBe(0);
    expect(up.minFitHeight).toBe(369 - insetH);

    // Bottom-edge enlarge staying below minimum height keeps the shown window identical while
    // saving the minimum content height as targetSize.
    const draggedSmall: FloatingBotRect = { ...shownStart, height: 261 };
    const small = finishFloatingBotResize({
      kind: "s",
      dragged: draggedSmall,
      startBox: shownStart,
      fitHeight: shortFit,
      minFitHeight: null,
      platform: "darwin",
    });
    expect(small.targetSize.height).toBe(FLOATING_BOT_MIN_CONTENT_SIZE.height);
    expect(small.box.y - small.headroom).toBe(draggedSmall.y);
    expect(small.box.height + small.headroom).toBe(draggedSmall.height);
    // Growth above the dragged height still expands the shown window up to box.height.
    expect(floatingBotFitHeadroom(small.box, 215, small.minFitHeight)).toBe(
      -(FLOATING_BOT_MIN_CONTENT_SIZE.height - 215),
    );

    // A 0px click on an edge does not pin a manual height floor.
    const clicked = finishFloatingBotResize({
      kind: "n",
      dragged: shownStart,
      startBox: shownStart,
      fitHeight: shortFit,
      minFitHeight: null,
      platform: "darwin",
    });
    expect(clicked.minFitHeight).toBeNull();
  });

  it("computes exact overlap snapshots and shifted glass frames for top-edge resizes", () => {
    const expanded: FloatingBotRect = { x: 484, y: 10, width: 554, height: 922 };
    const trimmed: FloatingBotRect = { x: 484, y: 528, width: 554, height: 404 };
    expect(computeFloatingBotResizeSnapshot(expanded, trimmed)).toEqual({
      captureRect: { x: 0, y: 518, width: 554, height: 404 },
      layerFrame: { x: 0, y: 0, width: 554, height: 404 },
      deltaCssY: -518,
    });
    expect(computeFloatingBotResizeSnapshot(trimmed, expanded)).toEqual({
      captureRect: { x: 0, y: 0, width: 554, height: 404 },
      layerFrame: { x: 0, y: 0, width: 554, height: 404 },
      deltaCssY: 518,
    });
    // Diagonal nw expansion shifts layerFrame.x so the captured content does not jump left.
    expect(
      computeFloatingBotResizeSnapshot(trimmed, { x: 480, y: 10, width: 558, height: 922 }),
    ).toEqual({
      captureRect: { x: 0, y: 0, width: 554, height: 404 },
      layerFrame: { x: 4, y: 0, width: 554, height: 404 },
      deltaCssY: 518,
    });

    const frame: FloatingBotGlassFrame = {
      rects: [{ x: 32, y: 834, width: 490, height: 48, cornerRadius: 20, opacity: 1 }],
      feedRects: [{ x: 32, y: 600, width: 300, height: 40, cornerRadius: 16, opacity: 1 }],
      feedMask: { fadeInStart: 542, fadeInEnd: 570, fadeOutStart: 810, fadeOutEnd: 832 },
      interactiveRect: { x: 32, y: 542, width: 490, height: 340 },
      backdrop: { x: 26, y: 536, width: 502, height: 352, cornerRadius: 30 },
      fitHeight: 624,
      composerOnlyHeight: null,
      composerOnly: false,
      isDark: true,
    };
    const shifted = shiftFloatingBotGlassFrame(frame, -518, 0);
    expect(shifted.rects[0]?.y).toBe(316);
    expect(shifted.feedRects[0]?.y).toBe(82);
    expect(shifted.feedMask).toEqual({
      fadeInStart: 24,
      fadeInEnd: 52,
      fadeOutStart: 292,
      fadeOutEnd: 314,
    });
    expect(shifted.backdrop).toEqual({ x: 26, y: 18, width: 502, height: 352, cornerRadius: 30 });
  });

  it("bridges top-edge resize without opacity flashes and skips post-release bounce on short/long drags", async () => {
    const makeHarness = (canBridge = true) => {
      let bounds: FloatingBotRect = { x: 500, y: 671, width: 444, height: 249 };
      let resizable = false;
      const opacityCalls: number[] = [];
      const setBoundsCalls: FloatingBotRect[] = [];
      const sentHeadrooms: number[] = [];
      const updateFrameCalls: FloatingBotGlassFrame[] = [];
      const pendingTimers: Array<{ delayMs: number; fn: () => void }> = [];
      const captureResolvers: Array<(png: Buffer | null) => void> = [];
      let bridgeActive = false;
      let bridgeStarts = 0;
      let bridgeEnds = 0;

      const panel: FloatingBotPanelWindowLike = {
        isDestroyed: () => false,
        isVisible: () => true,
        isResizable: () => resizable,
        setResizable: (next) => {
          resizable = next;
        },
        getBounds: () => ({ ...bounds }),
        setBounds: (next) => {
          bounds = { ...next };
          setBoundsCalls.push({ ...next });
        },
        setPosition: (x, y) => {
          bounds = { ...bounds, x, y };
        },
        setOpacity: (value) => {
          opacityCalls.push(value);
        },
        getContentSize: () => [bounds.width, bounds.height],
        capturePagePng: () =>
          new Promise<Buffer | null>((resolve) => {
            captureResolvers.push(resolve);
          }),
      };

      const glass: FloatingBotNativeGlass = {
        kind: "liquid",
        canBridgeTopResize: canBridge,
        updateFrame: (frame) => {
          updateFrameCalls.push(frame);
        },
        beginTopResizeBridge: ({ applyBounds }) => {
          if (!canBridge) return false;
          bridgeActive = true;
          bridgeStarts += 1;
          applyBounds();
          return true;
        },
        endTopResizeBridge: () => {
          if (!bridgeActive) return;
          bridgeActive = false;
          bridgeEnds += 1;
        },
        isPrimaryMouseButtonDown: () => false,
        isOnActiveSpace: () => true,
        dispose: () => {},
      };

      const controller = createFloatingBotPlacementController({
        platform: "darwin",
        getGlass: () => glass,
        sendHeadroom: (h) => sentHeadrooms.push(h),
        scheduleAfter: (delayMs, fn) => pendingTimers.push({ delayMs, fn }),
      });

      const flushCapture = async () => {
        const resolve = captureResolvers.shift();
        if (resolve) resolve(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
        await Promise.resolve();
        await Promise.resolve();
      };
      const flushTimers = () => {
        const batch = pendingTimers.splice(0, pendingTimers.length);
        for (const timer of batch) timer.fn();
      };

      return {
        panel,
        controller,
        getBounds: () => bounds,
        opacityCalls,
        setBoundsCalls,
        sentHeadrooms,
        updateFrameCalls,
        pendingTimers,
        flushCapture,
        flushTimers,
        getBridgeStats: () => ({ bridgeActive, bridgeStarts, bridgeEnds }),
      };
    };

    const makeFrame = (
      y: number,
      height: number,
      fitHeight: number | null,
      options?: { composerOnlyHeight?: number | null; composerOnly?: boolean },
    ): FloatingBotGlassFrame => ({
      rects: [],
      feedRects: [],
      feedMask: null,
      interactiveRect: { x: insets.left, y, width: 380, height },
      backdrop: null,
      fitHeight,
      composerOnlyHeight: options?.composerOnlyHeight ?? null,
      composerOnly: options?.composerOnly ?? false,
      isDark: true,
    });

    // 1. Short conversation: south-edge enlarge stays at dragged height with 0 setBounds & 0 opacity on release.
    const south = makeHarness(true);
    south.controller.resetForNewWindow({ x: 500, y: 520, width: 444, height: 400 });
    south.panel.setBounds({ x: 500, y: 671, width: 444, height: 249 });
    south.controller.onFrame(south.panel, makeFrame(insets.top, 185, 185), true);
    // Simulate south drag enlarging from 249 -> 360 (headroom=0 during drag).
    const southStart: FloatingBotRect = { x: 500, y: 671, width: 444, height: 249 };
    const southDragged: FloatingBotRect = { x: 500, y: 671, width: 444, height: 360 };
    south.controller.place(south.panel, southDragged, 0);
    south.setBoundsCalls.length = 0;
    south.opacityCalls.length = 0;

    south.controller.finishResizeGesture(south.panel, { kind: "s", startBox: southStart });
    expect(south.setBoundsCalls).toHaveLength(0);
    expect(south.opacityCalls).toHaveLength(0);
    expect(south.getBounds()).toEqual(southDragged);
    // Subsequent idle frames with the same short fitHeight do not snap the window back.
    south.controller.onFrame(south.panel, makeFrame(insets.top, 296, 185), false);
    expect(south.setBoundsCalls).toHaveLength(0);
    expect(south.opacityCalls).toHaveLength(0);
    expect(south.getBounds()).toEqual(southDragged);

    // Closing & reopening resets the manual floor so short conversations fit again.
    south.controller.resetOnHide();
    expect(south.controller.fitHeadroomFor(southDragged)).toBe(-(296 - 185));

    // 2. Top-edge enlarge on a short conversation: release trims positive headroom via snapshot bridge
    // with 0 opacity flashes, keeps exact dragged height, and ignores stale mismatched frames.
    const north = makeHarness(true);
    north.controller.resetForNewWindow({ x: 500, y: 520, width: 444, height: 400 });
    north.panel.setBounds({ x: 500, y: 10, width: 444, height: 910 });
    // Pretend drag already expanded to area.y (headroom=541, box height=369).
    north.controller.place(north.panel, { x: 500, y: 551, width: 444, height: 369 }, 541);
    north.controller.onFrame(north.panel, makeFrame(541 + insets.top, 305, 185), true);
    north.setBoundsCalls.length = 0;
    north.opacityCalls.length = 0;
    north.updateFrameCalls.length = 0;

    north.controller.finishResizeGesture(north.panel, {
      kind: "n",
      startBox: { x: 500, y: 671, width: 444, height: 249 },
    });
    await north.flushCapture();
    expect(north.opacityCalls).toHaveLength(0);
    expect(north.getBridgeStats()).toEqual({ bridgeActive: true, bridgeStarts: 1, bridgeEnds: 0 });
    expect(north.getBounds()).toEqual({ x: 500, y: 551, width: 444, height: 369 });

    // Stale mismatched frame (height=0 from window.resize before headroom IPC) must be ignored.
    north.controller.onFrame(north.panel, makeFrame(565, 0, 107), false);
    expect(north.updateFrameCalls).toHaveLength(0);
    expect(north.controller.getFitHeight()).toBe(185);

    // Matching fitted frame schedules swap-back and restores live view cleanly.
    north.controller.onFrame(north.panel, makeFrame(insets.top, 305, 185), false);
    expect(north.updateFrameCalls).toHaveLength(1);
    north.flushTimers();
    expect(north.getBridgeStats()).toEqual({ bridgeActive: false, bridgeStarts: 1, bridgeEnds: 1 });
    expect(north.opacityCalls).toHaveLength(0);
    expect(north.getBounds()).toEqual({ x: 500, y: 551, width: 444, height: 369 });

    // 3. Collapsing into composer-only clears the manual floor and trims headroom via snapshot bridge
    // with 0 opacity flashes, preserving the pre-collapse restore height for later unfold.
    const collapsedHeight = 120 + insets.top + insets.bottom;
    north.controller.beginGesture();
    north.controller.place(
      north.panel,
      { x: 500, y: 551 + 369 - collapsedHeight, width: 444, height: collapsedHeight },
      369 - collapsedHeight,
    );
    north.opacityCalls.length = 0;
    const restoredTarget = north.controller.finishResizeGesture(
      north.panel,
      {
        kind: "n",
        startBox: { x: 500, y: 551, width: 444, height: 369 },
        restoreHeight: 500,
        collapsedContentHeight: 120,
        startedCollapsed: false,
        collapsed: true,
        moved: true,
      },
      area,
    );
    await north.flushCapture();
    expect(restoredTarget).toEqual({
      width: 444 - insets.left - insets.right,
      height: 500 - insets.top - insets.bottom,
    });
    expect(north.controller.getComposerOnly()).toBe(true);
    expect(north.controller.getMinFitHeight()).toBeNull();
    expect(north.opacityCalls).toHaveLength(0);
    expect(north.getBounds()).toEqual({
      x: 500,
      y: 551 + 369 - collapsedHeight,
      width: 444,
      height: collapsedHeight,
    });
    north.controller.onFrame(
      north.panel,
      makeFrame(insets.top, 120, 120, { composerOnlyHeight: 120, composerOnly: true }),
      false,
    );
    north.flushTimers();
    expect(north.getBridgeStats()).toEqual({ bridgeActive: false, bridgeStarts: 2, bridgeEnds: 2 });
    expect(north.opacityCalls).toHaveLength(0);

    // 4. Fallback when native bridge is unavailable still hides & reveals via setOpacity.
    const fallback = makeHarness(false);
    fallback.controller.resetForNewWindow({ x: 500, y: 428, width: 554, height: 504 });
    fallback.panel.setBounds({ x: 500, y: 428, width: 554, height: 504 });
    fallback.controller.place(fallback.panel, { x: 500, y: 528, width: 554, height: 404 }, 100);
    fallback.opacityCalls.length = 0;
    fallback.controller.finishResizeGesture(fallback.panel, {
      kind: "n",
      startBox: { x: 500, y: 428, width: 554, height: 504 },
    });
    expect(fallback.opacityCalls).toEqual([0]);
    fallback.controller.onFrame(fallback.panel, makeFrame(insets.top, 340, 624), false);
    fallback.flushTimers();
    expect(fallback.opacityCalls).toEqual([0, 1]);
  });

  it("uses transparent CSS glass and polls the primary mouse button on Windows", () => {
    const calls: number[] = [];
    let swapped = 0;
    let keyState = 0x8000;
    const glass = createWindowsFloatingBotGlass({
      getSystemMetrics: (index) => {
        expect(index).toBe(23);
        return swapped;
      },
      getAsyncKeyState: (virtualKey) => {
        calls.push(virtualKey);
        return keyState;
      },
    });

    expect(glass.kind).toBe("none");
    expect(glass.isPrimaryMouseButtonDown()).toBe(true);
    expect(calls).toEqual([0x01]);

    swapped = 1;
    keyState = 0;
    expect(glass.isPrimaryMouseButtonDown()).toBe(false);
    expect(calls).toEqual([0x01, 0x02]);

    expect(createWindowsFloatingBotGlass(null).isPrimaryMouseButtonDown()).toBeNull();
  });

  it("re-asserts topmost Z-order on Windows/Linux and forces foreground activation on Windows", async () => {
    const makePanel = () => {
      const events: string[] = [];
      const handle = Buffer.alloc(8);
      handle.writeBigUInt64LE(42n);
      const panel: FloatingBotRevealWindowLike = {
        isDestroyed: () => false,
        isVisible: () => true,
        setAlwaysOnTop: (flag, level) => events.push(`top:${String(flag)}:${level ?? ""}`),
        show: () => events.push("show"),
        moveTop: () => events.push("moveTop"),
        focus: () => events.push("focus"),
        getNativeWindowHandle: () => handle,
      };
      return { events, handle, panel };
    };

    const mac = makePanel();
    revealFloatingBotPanel(mac.panel, "darwin");
    expect(mac.events).toEqual(["show", "focus"]);

    const linux = makePanel();
    revealFloatingBotPanel(linux.panel, "linux");
    expect(linux.events).toEqual(["top:true:floating", "show", "moveTop", "focus"]);

    const win = makePanel();
    const activated: Buffer[] = [];
    revealFloatingBotPanel(win.panel, "win32", {
      activateWindowsForeground: async (handle) => {
        activated.push(handle);
      },
    });
    expect(win.events).toEqual(["top:true:floating", "show", "moveTop", "focus"]);
    expect(activated).toEqual([win.handle]);
  });

  it("matches Cmd+W on macOS and Ctrl+W on Windows/Linux for floating bot input", () => {
    const base = { key: "w", code: "KeyW", meta: false, control: false, alt: false, shift: false };
    expect(isFloatingBotCloseShortcutInput({ ...base, meta: true }, "darwin")).toBe(true);
    expect(isFloatingBotCloseShortcutInput({ ...base, key: "W", meta: true }, "darwin")).toBe(true);
    expect(isFloatingBotCloseShortcutInput({ ...base, key: "ㅈ", meta: true }, "darwin")).toBe(
      true,
    );
    expect(
      isFloatingBotCloseShortcutInput({ ...base, key: "w", code: "KeyZ", meta: true }, "darwin"),
    ).toBe(true);
    expect(
      isFloatingBotCloseShortcutInput({ ...base, key: "w", code: "Comma", meta: true }, "darwin"),
    ).toBe(true);
    expect(isFloatingBotCloseShortcutInput({ ...base, control: true }, "darwin")).toBe(false);
    expect(isFloatingBotCloseShortcutInput({ ...base, meta: true, shift: true }, "darwin")).toBe(
      false,
    );
    expect(isFloatingBotCloseShortcutInput({ ...base, meta: true, alt: true }, "darwin")).toBe(
      false,
    );
    expect(isFloatingBotCloseShortcutInput({ ...base, meta: true, control: true }, "darwin")).toBe(
      false,
    );
    expect(isFloatingBotCloseShortcutInput({ ...base, key: "z", meta: true }, "darwin")).toBe(
      false,
    );
    expect(isFloatingBotCloseShortcutInput({ ...base, key: ",", meta: true }, "darwin")).toBe(
      false,
    );

    expect(isFloatingBotCloseShortcutInput({ ...base, control: true }, "win32")).toBe(true);
    expect(
      isFloatingBotCloseShortcutInput({ ...base, key: "Process", control: true }, "win32"),
    ).toBe(true);
    expect(isFloatingBotCloseShortcutInput({ ...base, key: "ㅈ", control: true }, "win32")).toBe(
      true,
    );
    expect(isFloatingBotCloseShortcutInput({ ...base, meta: true }, "win32")).toBe(false);
    expect(isFloatingBotCloseShortcutInput({ ...base, control: true }, "linux")).toBe(true);
  });

  it("suppresses native macOS glass layers when Reduce Transparency or Increase Contrast is active", () => {
    expect(
      shouldRenderFloatingBotNativeGlass({
        reduceTransparency: false,
        increaseContrast: false,
      }),
    ).toBe(true);
    expect(
      shouldRenderFloatingBotNativeGlass({
        reduceTransparency: true,
        increaseContrast: false,
      }),
    ).toBe(false);
    expect(
      shouldRenderFloatingBotNativeGlass({
        reduceTransparency: false,
        increaseContrast: true,
      }),
    ).toBe(false);
    expect(
      shouldRenderFloatingBotNativeGlass({
        reduceTransparency: true,
        increaseContrast: true,
      }),
    ).toBe(false);
  });
});
