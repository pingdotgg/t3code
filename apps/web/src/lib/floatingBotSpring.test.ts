import { describe, expect, it } from "vite-plus/test";

import {
  botToggleAcceleratorFromKeybindings,
  buildFloatingBotGlassFrame,
  computeFloatingBotFeedFade,
  computeFloatingBotOpenVisuals,
  FLOATING_BOT_FIT_GROW_INTERVAL_MS,
  FLOATING_BOT_FIT_SETTLE_MS,
  FLOATING_BOT_INACTIVE_HISTORY_OPACITY,
  FLOATING_BOT_SIDEBAR_MIN_OPEN_HEIGHT,
  FLOATING_BOT_SIDEBAR_MIN_OPEN_WIDTH,
  FLOATING_BOT_WIDE_CONTENT_WIDTH,
  floatingBotFeedMaskProperties,
  floatingBotFitWaitMs,
  floatingBotPressMovesPanel,
  floatingBotTargetContentSize,
  isFloatingBotCloseShortcut,
  isFloatingBotHistoryInactive,
  NO_FLOATING_BOT_FEED_FADE,
  nextFloatingBotFit,
  resolveFloatingBotHistoryOpacity,
  resolveFloatingBotWorkLayout,
  stepSpring,
  type FloatingBotFit,
  type FloatingBotFitInput,
  type SpringState,
} from "./floatingBotSpring";

describe("floatingBotSpring", () => {
  it("settles a critically damped spring cleanly without overshoot and reverses smoothly mid-flight", () => {
    const spring: SpringState = { x: 0, v: 0, target: 1 };
    let maxSeen = 0;
    let settled = false;
    for (let frame = 0; frame < 180; frame++) {
      settled = stepSpring(spring, 1 / 120, 1.0, 0.25);
      maxSeen = Math.max(maxSeen, spring.x);
      if (settled) break;
    }
    expect(settled).toBe(true);
    expect(spring.x).toBe(1);
    expect(spring.v).toBe(0);
    expect(maxSeen).toBeLessThanOrEqual(1.001);

    const interrupted: SpringState = { x: 0, v: 0, target: 1 };
    for (let i = 0; i < 12; i++) stepSpring(interrupted, 1 / 120, 1.0, 0.25);
    const midX = interrupted.x;
    const midV = interrupted.v;
    expect(midX).toBeGreaterThan(0.1);
    expect(midV).toBeGreaterThan(0);

    interrupted.target = 0;
    stepSpring(interrupted, 1 / 120, 1.0, 0.25);
    expect(Math.abs(interrupted.x - midX)).toBeLessThan(0.08);
    let reversedSettled = false;
    for (let i = 0; i < 240; i++) {
      reversedSettled = stepSpring(interrupted, 1 / 120, 1.0, 0.25);
      if (reversedSettled) break;
    }
    expect(reversedSettled).toBe(true);
    expect(interrupted.x).toBe(0);
  });

  it("computes open spring visuals respecting reduced motion", () => {
    expect(computeFloatingBotOpenVisuals(0, false)).toEqual({
      translateY: 18,
      scale: 0.94,
      opacity: 0,
    });
    expect(computeFloatingBotOpenVisuals(1, false)).toEqual({
      translateY: 0,
      scale: 1,
      opacity: 1,
    });
    expect(computeFloatingBotOpenVisuals(0.4, true)).toEqual({
      translateY: 0,
      scale: 1,
      opacity: 0.4,
    });
  });

  it("moves the panel from a message only for the press that brings it into focus", () => {
    // The window's focus event comes about 1 ms before that press's pointerdown
    const focusingPress = { focused: true, msSinceFocus: 1, pressedSinceFocus: false };
    // Opened by the shortcut, the panel has the focus long before its first press
    const shortcutFocused = { focused: true, msSinceFocus: 60_000, pressedSinceFocus: false };
    expect(floatingBotPressMovesPanel("message", focusingPress)).toBe(true);
    expect(floatingBotPressMovesPanel("message", shortcutFocused)).toBe(false);
    // A double click's second press lands in the same window but selects
    expect(
      floatingBotPressMovesPanel("message", {
        ...focusingPress,
        msSinceFocus: 150,
        pressedSinceFocus: true,
      }),
    ).toBe(false);
    // Out of focus, the pointer over a message shows the hand
    expect(floatingBotPressMovesPanel("message", { ...shortcutFocused, focused: false })).toBe(
      true,
    );
    // The air moves the panel in any state; controls, the dock and the scrollbar never do
    expect(floatingBotPressMovesPanel("air", shortcutFocused)).toBe(true);
    expect(floatingBotPressMovesPanel("other", focusingPress)).toBe(false);
  });

  it("hands scrolling bubbles to the feed mask, cut only where it hides them, and takes the mouse in the whole box", () => {
    const frame = buildFloatingBotGlassFrame({
      elements: [
        // Scrolled far above the viewport — omitted
        { role: "bubble", x: 12, y: -200, width: 300, height: 30, cornerRadius: 16 },
        // Far taller than the feed: its glass stops 24px past the mask's outer stop
        { role: "bubble", x: 12, y: -300, width: 300, height: 400, cornerRadius: 16 },
        // Crossing the top edge: stays whole, the mask fades it
        { role: "bubble", x: 12, y: 20, width: 300, height: 32, cornerRadius: 16 },
        // Fully visible bubble
        { role: "bubble", x: 92, y: 180, width: 300, height: 40, cornerRadius: 16 },
        // The dock below the feed
        { role: "composer", x: 12, y: 288, width: 380, height: 48, cornerRadius: 20 },
        // The right work sidebar panel stays fixed chrome outside the feed mask
        { role: "panel", x: 402, y: 58, width: 320, height: 278, cornerRadius: 20 },
      ],
      feedClip: {
        top: 40,
        bottom: 280,
        fade: computeFloatingBotFeedFade({ scrollTop: 300, distanceFromBottom: 0 }),
      },
      box: { x: 12, y: 24, width: 710, height: 312 },
      backdrop: { x: 6, y: 18, width: 722, height: 324, cornerRadius: 30 },
      fitHeight: null,
      openOpacity: 1,
      isDark: true,
    });

    expect(frame.isDark).toBe(true);
    expect(frame.rects).toEqual([
      { x: 12, y: 288, width: 380, height: 48, cornerRadius: 20, opacity: 1 },
      { x: 402, y: 58, width: 320, height: 278, cornerRadius: 20, opacity: 1 },
    ]);
    // Bubbles ordered newest-to-oldest so dense threads keep the bottom bubbles' glass
    expect(frame.feedRects).toEqual([
      { x: 92, y: 180, width: 300, height: 40, cornerRadius: 16, opacity: 1 },
      { x: 12, y: 20, width: 300, height: 32, cornerRadius: 16, opacity: 1 },
      { x: 12, y: 16, width: 300, height: 84, cornerRadius: 16, opacity: 1 },
    ]);
    // Scrolled content fades in below the top edge. Nothing crosses the bottom edge at rest,
    // so its fade sits outside the viewport and only softens the last bubble's shadow.
    expect(frame.feedMask).toEqual({
      fadeInStart: 40,
      fadeInEnd: 68,
      fadeOutStart: 280,
      fadeOutEnd: 302,
    });
    // The air between and above the bubbles takes the mouse too, so a press there moves the panel
    expect(frame.interactiveRect).toEqual({ x: 12, y: 24, width: 710, height: 312 });
    // The pointer is in the box, so the fill behind the islands follows its outline
    expect(frame.backdrop).toEqual({ x: 6, y: 18, width: 722, height: 324, cornerRadius: 30 });

    // Dense stacks (>40 rects) always retain the pending card, the dock, and the newest bubbles
    const denseFrame = buildFloatingBotGlassFrame({
      elements: [
        ...Array.from({ length: 45 }, (_, idx) => ({
          role: "bubble" as const,
          x: 12,
          y: 44 + idx * 10,
          width: 240,
          height: 8,
          cornerRadius: 16,
        })),
        { role: "pending", x: 12, y: 496, width: 380, height: 24, cornerRadius: 12 },
        { role: "composer", x: 12, y: 524, width: 380, height: 48, cornerRadius: 20 },
      ],
      feedClip: { top: 40, bottom: 520, fade: NO_FLOATING_BOT_FEED_FADE },
      box: null,
      backdrop: null,
      fitHeight: null,
      openOpacity: 1,
      isDark: false,
    });
    expect(denseFrame.rects.map((rect) => rect.y)).toEqual([496, 524]);
    expect(denseFrame.backdrop).toBeNull();
    expect(denseFrame.feedRects).toHaveLength(38);
    expect(denseFrame.feedRects[0]!.y).toBe(44 + 44 * 10);

    // A feed shorter than both fades together keeps its middle half opaque, and the CSS stops
    // describe the same band as the native mask.
    const shortFade = computeFloatingBotFeedFade({ scrollTop: 300, distanceFromBottom: 300 });
    const shortFrame = buildFloatingBotGlassFrame({
      elements: [{ role: "bubble", x: 12, y: 0, width: 300, height: 200, cornerRadius: 16 }],
      feedClip: { top: 40, bottom: 70, fade: shortFade },
      box: null,
      backdrop: null,
      fitHeight: null,
      openOpacity: 1,
      isDark: false,
    });
    expect(shortFrame.feedMask?.fadeInStart).toBe(40);
    expect(shortFrame.feedMask?.fadeInEnd).toBeCloseTo(49.55, 2);
    expect(shortFrame.feedMask?.fadeOutStart).toBeCloseTo(64.55, 2);
    expect(shortFrame.feedMask?.fadeOutEnd).toBe(70);
    expect(Object.fromEntries(floatingBotFeedMaskProperties(shortFade, 30))).toEqual({
      "--floating-bot-fade-in-start": "0.00px",
      "--floating-bot-fade-in-end": "9.55px",
      "--floating-bot-fade-out-start": "-5.45px",
      "--floating-bot-fade-out-end": "0.00px",
    });
  });

  it("fits the window to the conversation, moving its top edge as seldom as it can", () => {
    let fit: FloatingBotFit | null = null;
    const at = (
      now: number,
      input: Partial<FloatingBotFitInput> & { contentHeight: number | null },
    ) => {
      const full: FloatingBotFitInput = { active: false, loadingHistory: false, now, ...input };
      fit = nextFloatingBotFit(fit, full);
      return { height: fit.height, waitMs: floatingBotFitWaitMs(fit, full) };
    };

    // An opening panel fits at once, also during a run.
    expect(at(0, { contentHeight: 150, active: true })).toEqual({ height: 150, waitMs: null });
    // A run that grows the conversation takes the whole box at once and keeps it while it lasts.
    expect(at(1000, { contentHeight: 210, active: true })).toEqual({ height: null, waitMs: null });
    expect(at(1500, { contentHeight: 300, active: true }).height).toBeNull();
    expect(at(2000, { contentHeight: 270, active: true })).toEqual({ height: null, waitMs: null });
    // Once nothing is under way the window fits the conversation after it kept its height, counted
    // from the end: what ended can leave the height a frame later.
    expect(at(2100, { contentHeight: 270 })).toEqual({
      height: null,
      waitMs: FLOATING_BOT_FIT_SETTLE_MS,
    });
    expect(at(2150, { contentHeight: 230 })).toEqual({
      height: null,
      waitMs: FLOATING_BOT_FIT_SETTLE_MS,
    });
    expect(at(2150 + FLOATING_BOT_FIT_SETTLE_MS, { contentHeight: 230 })).toEqual({
      height: 230,
      waitMs: null,
    });

    // With nothing under way the window grows to what the conversation needs, at most once per
    // interval, and shrinks only after the conversation settled.
    expect(at(5000, { contentHeight: 300 })).toEqual({ height: 300, waitMs: null });
    expect(at(5100, { contentHeight: 330 })).toEqual({
      height: 300,
      waitMs: FLOATING_BOT_FIT_GROW_INTERVAL_MS - 100,
    });
    expect(at(5000 + FLOATING_BOT_FIT_GROW_INTERVAL_MS, { contentHeight: 330 }).height).toBe(330);
    expect(at(6000, { contentHeight: 210 })).toEqual({
      height: 330,
      waitMs: FLOATING_BOT_FIT_SETTLE_MS,
    });
    expect(at(6000 + FLOATING_BOT_FIT_SETTLE_MS - 1, { contentHeight: 210 }).height).toBe(330);
    expect(at(6000 + FLOATING_BOT_FIT_SETTLE_MS, { contentHeight: 210 }).height).toBe(210);

    // A menu or a preview takes the whole box, which the window keeps until the conversation settles.
    expect(at(10_000, { contentHeight: null })).toEqual({ height: null, waitMs: null });
    expect(at(10_100, { contentHeight: 210 })).toEqual({
      height: null,
      waitMs: FLOATING_BOT_FIT_SETTLE_MS,
    });
    expect(at(10_100 + FLOATING_BOT_FIT_SETTLE_MS, { contentHeight: 210 }).height).toBe(210);

    // Older history loading in keeps the height until it is in.
    expect(at(20_000, { contentHeight: 400, loadingHistory: true })).toEqual({
      height: 210,
      waitMs: null,
    });
    expect(at(20_100, { contentHeight: 400 }).height).toBe(400);

    // An edge drag holds the fit height and move timestamp steady so wrapping text settles in one
    // move after release instead of stepping mid-drag and again on the growth timer.
    expect(at(30_000, { contentHeight: 420, resizing: true })).toEqual({
      height: 400,
      waitMs: null,
    });
    expect(at(30_100, { contentHeight: 460, resizing: true })).toEqual({
      height: 400,
      waitMs: null,
    });
    expect(at(30_120, { contentHeight: 460, resizing: false })).toEqual({
      height: 460,
      waitMs: null,
    });

    // Composer-only fits the composer's growth immediately without taking the whole box, and
    // shrinks back after settling.
    fit = null;
    expect(at(40_000, { contentHeight: 120, immediateGrow: true })).toEqual({
      height: 120,
      waitMs: null,
    });
    expect(at(40_050, { contentHeight: 152, immediateGrow: true })).toEqual({
      height: 152,
      waitMs: null,
    });
    expect(at(40_100, { contentHeight: 120, immediateGrow: true })).toEqual({
      height: 152,
      waitMs: FLOATING_BOT_FIT_SETTLE_MS,
    });
    expect(
      at(40_100 + FLOATING_BOT_FIT_SETTLE_MS, { contentHeight: 120, immediateGrow: true }),
    ).toEqual({
      height: 120,
      waitMs: null,
    });
  });

  it("converts resolved bot.toggle keybindings to Electron globalShortcut accelerators", () => {
    expect(botToggleAcceleratorFromKeybindings([])).toBe("Alt+`");
    expect(
      botToggleAcceleratorFromKeybindings([
        {
          command: "bot.toggle",
          shortcut: {
            key: "`",
            altKey: true,
            ctrlKey: false,
            metaKey: false,
            modKey: false,
            shiftKey: false,
          },
        },
      ]),
    ).toBe("Alt+`");
    expect(
      botToggleAcceleratorFromKeybindings([
        {
          command: "bot.toggle",
          shortcut: {
            key: " ",
            altKey: true,
            ctrlKey: false,
            metaKey: false,
            modKey: true,
            shiftKey: false,
          },
        },
      ]),
    ).toBe("CommandOrControl+Alt+Space");
    // Unbinding with when: false returns null so Electron unregisters the global shortcut.
    expect(
      botToggleAcceleratorFromKeybindings([
        {
          command: "bot.toggle",
          shortcut: {
            key: "`",
            altKey: true,
            ctrlKey: false,
            metaKey: false,
            modKey: false,
            shiftKey: false,
          },
          whenAst: { type: "identifier", name: "false" },
        },
      ]),
    ).toBeNull();
  });

  it("resolves side-by-side wide layout vs narrow toggled panel and target sizing for the work sidebar", () => {
    expect(resolveFloatingBotWorkLayout(380, false)).toEqual({
      mode: "narrow",
      sidebarVisible: false,
      narrowOverlay: false,
      sidebarWidth: 380,
    });
    expect(resolveFloatingBotWorkLayout(380, true)).toEqual({
      mode: "narrow",
      sidebarVisible: true,
      narrowOverlay: true,
      sidebarWidth: 380,
    });
    expect(resolveFloatingBotWorkLayout(FLOATING_BOT_WIDE_CONTENT_WIDTH - 1, true).mode).toBe(
      "narrow",
    );
    expect(resolveFloatingBotWorkLayout(FLOATING_BOT_WIDE_CONTENT_WIDTH, true)).toEqual({
      mode: "wide",
      sidebarVisible: true,
      narrowOverlay: false,
      sidebarWidth: 294,
    });
    expect(resolveFloatingBotWorkLayout(900, true).sidebarWidth).toBe(340);

    // Opening the sidebar auto-widens and auto-heightens a compact default panel.
    expect(
      floatingBotTargetContentSize({ width: 380, height: 320 }, false, {
        workAutoWidened: true,
        workAutoHeightened: true,
      }),
    ).toEqual({
      width: FLOATING_BOT_SIDEBAR_MIN_OPEN_WIDTH,
      height: FLOATING_BOT_SIDEBAR_MIN_OPEN_HEIGHT,
    });
    // Expanding while widened preserves the widened width and grows height to expanded preset.
    expect(
      floatingBotTargetContentSize({ width: 380, height: 320 }, true, {
        workAutoWidened: true,
        workAutoHeightened: false,
      }),
    ).toEqual({
      width: FLOATING_BOT_SIDEBAR_MIN_OPEN_WIDTH,
      height: 572,
    });
    // Already-wide panels keep their user width.
    expect(
      floatingBotTargetContentSize({ width: 700, height: 520 }, false, {
        workAutoWidened: true,
        workAutoHeightened: true,
      }),
    ).toEqual({
      width: 700,
      height: 520,
    });
  });

  it("matches Cmd+W on macOS and Ctrl+W on Windows/Linux for closing the floating bot window", () => {
    const base = {
      key: "w",
      code: "KeyW",
      metaKey: false,
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
    };

    expect(isFloatingBotCloseShortcut({ ...base, metaKey: true }, "MacIntel")).toBe(true);
    expect(isFloatingBotCloseShortcut({ ...base, key: "W", metaKey: true }, "MacIntel")).toBe(true);
    expect(isFloatingBotCloseShortcut({ ...base, key: "ㅈ", metaKey: true }, "MacIntel")).toBe(
      true,
    );
    expect(
      isFloatingBotCloseShortcut({ ...base, key: "w", code: "KeyZ", metaKey: true }, "MacIntel"),
    ).toBe(true);
    expect(
      isFloatingBotCloseShortcut({ ...base, key: "w", code: "Comma", metaKey: true }, "MacIntel"),
    ).toBe(true);
    expect(isFloatingBotCloseShortcut({ ...base, ctrlKey: true }, "MacIntel")).toBe(false);
    expect(isFloatingBotCloseShortcut({ ...base, metaKey: true, shiftKey: true }, "MacIntel")).toBe(
      false,
    );
    expect(isFloatingBotCloseShortcut({ ...base, metaKey: true, altKey: true }, "MacIntel")).toBe(
      false,
    );
    expect(isFloatingBotCloseShortcut({ ...base, metaKey: true, ctrlKey: true }, "MacIntel")).toBe(
      false,
    );
    expect(isFloatingBotCloseShortcut({ ...base, key: "z", metaKey: true }, "MacIntel")).toBe(
      false,
    );
    expect(isFloatingBotCloseShortcut({ ...base, key: ",", metaKey: true }, "MacIntel")).toBe(
      false,
    );

    expect(isFloatingBotCloseShortcut({ ...base, ctrlKey: true }, "Win32")).toBe(true);
    expect(isFloatingBotCloseShortcut({ ...base, key: "Process", ctrlKey: true }, "Win32")).toBe(
      true,
    );
    expect(isFloatingBotCloseShortcut({ ...base, key: "ㅈ", ctrlKey: true }, "Win32")).toBe(true);
    expect(isFloatingBotCloseShortcut({ ...base, metaKey: true }, "Win32")).toBe(false);
    expect(
      isFloatingBotCloseShortcut(
        { ...base, key: "ę", ctrlKey: true, getModifierState: () => true },
        "Win32",
      ),
    ).toBe(false);
    expect(isFloatingBotCloseShortcut({ ...base, ctrlKey: true }, "Linux x86_64")).toBe(true);
  });

  it("dims floating bot conversation history only when the open desktop panel is unfocused and inactive", () => {
    const inactive = {
      desktopPanel: true,
      open: true,
      windowFocused: false,
      pointerInside: false,
      pointerActive: false,
      popupOpen: false,
    };
    expect(isFloatingBotHistoryInactive(inactive)).toBe(true);
    expect(resolveFloatingBotHistoryOpacity(inactive)).toBe(FLOATING_BOT_INACTIVE_HISTORY_OPACITY);

    expect(resolveFloatingBotHistoryOpacity({ ...inactive, windowFocused: true })).toBe(1);
    expect(resolveFloatingBotHistoryOpacity({ ...inactive, pointerInside: true })).toBe(1);
    expect(resolveFloatingBotHistoryOpacity({ ...inactive, pointerActive: true })).toBe(1);
    expect(resolveFloatingBotHistoryOpacity({ ...inactive, popupOpen: true })).toBe(1);
    expect(resolveFloatingBotHistoryOpacity({ ...inactive, open: false })).toBe(1);
    expect(resolveFloatingBotHistoryOpacity({ ...inactive, desktopPanel: false })).toBe(1);
  });
});
