import { describe, expect, it } from "vite-plus/test";

import {
  botToggleAcceleratorFromKeybindings,
  computeFloatingBotVisuals,
  FLOATING_BOT_CARD_BOTTOM_INSET,
  FLOATING_BOT_CARD_INSET_X,
  FLOATING_BOT_CARD_WIDTH,
  FLOATING_BOT_PANEL_HEIGHT,
  FLOATING_BOT_SHEET_HEIGHT,
  stepSpring,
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

    // Interrupt mid-flight: velocity starts positive while target reverses to 0, then smoothly returns to 0.
    const interrupted: SpringState = { x: 0, v: 0, target: 1 };
    for (let i = 0; i < 12; i++) stepSpring(interrupted, 1 / 120, 1.0, 0.25);
    const midX = interrupted.x;
    const midV = interrupted.v;
    expect(midX).toBeGreaterThan(0.1);
    expect(midV).toBeGreaterThan(0);

    interrupted.target = 0;
    stepSpring(interrupted, 1 / 120, 1.0, 0.25);
    // Preserves momentum across the frame of reversal (no discontinuous snap).
    expect(Math.abs(interrupted.x - midX)).toBeLessThan(0.08);
    let reversedSettled = false;
    for (let i = 0; i < 240; i++) {
      reversedSettled = stepSpring(interrupted, 1 / 120, 1.0, 0.25);
      if (reversedSettled) break;
    }
    expect(reversedSettled).toBe(true);
    expect(interrupted.x).toBe(0);
  });

  it("matches DOM clip geometry and native NSGlassEffectView frame at Pill and Sheet endpoints", () => {
    const pill = computeFloatingBotVisuals({
      open: 1,
      morph: 0,
      pillHeight: 164,
      isDark: true,
      reducedMotion: false,
    });
    expect(pill.topClip).toBe(FLOATING_BOT_SHEET_HEIGHT - 164);
    expect(pill.timelineTopClip).toBe(pill.topClip);
    expect(pill.cornerRadius).toBe(26);
    expect(pill.pillHeaderOpacity).toBe(1);
    expect(pill.sheetHeaderOpacity).toBe(0);
    expect(pill.chevronRotationDeg).toBe(0);
    expect(pill.nativeFrame).toEqual({
      x: FLOATING_BOT_CARD_INSET_X,
      y: FLOATING_BOT_PANEL_HEIGHT - FLOATING_BOT_CARD_BOTTOM_INSET - 164,
      width: FLOATING_BOT_CARD_WIDTH,
      height: 164,
      cornerRadius: 26,
      opacity: 1,
      isDark: true,
    });

    const sheet = computeFloatingBotVisuals({
      open: 1,
      morph: 1,
      pillHeight: 164,
      isDark: false,
      reducedMotion: false,
    });
    expect(sheet.topClip).toBe(0);
    expect(sheet.timelineTopClip).toBe(0);
    expect(sheet.cornerRadius).toBe(20);
    expect(sheet.pillHeaderOpacity).toBe(0);
    expect(sheet.sheetHeaderOpacity).toBe(1);
    expect(sheet.chevronRotationDeg).toBe(180);
    expect(sheet.nativeFrame).toEqual({
      x: FLOATING_BOT_CARD_INSET_X,
      y: FLOATING_BOT_PANEL_HEIGHT - FLOATING_BOT_CARD_BOTTOM_INSET - FLOATING_BOT_SHEET_HEIGHT,
      width: FLOATING_BOT_CARD_WIDTH,
      height: FLOATING_BOT_SHEET_HEIGHT,
      cornerRadius: 20,
      opacity: 1,
      isDark: false,
    });
  });

  it("keeps header content visible and clips the timeline flush with topClip across the entire morph", () => {
    for (let step = 0; step <= 20; step++) {
      const morph = step / 20;
      const visuals = computeFloatingBotVisuals({
        open: 1,
        morph,
        pillHeight: 168,
        isDark: false,
        reducedMotion: false,
      });
      expect(Math.max(visuals.pillHeaderOpacity, visuals.sheetHeaderOpacity)).toBeGreaterThan(0.2);
      expect(visuals.timelineTopClip).toBe(visuals.topClip);
    }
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
  });
});
