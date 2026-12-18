import { describe, expect, it } from "vite-plus/test";

import {
  botToggleAcceleratorFromKeybindings,
  buildFloatingBotGlassFrame,
  computeFloatingBotOpenVisuals,
  FLOATING_BOT_FADE_TOP_PX,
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

  it("clips scrolling Air-Float bubbles to the viewport, fades top edge, and keeps empty air click-through", () => {
    const frame = buildFloatingBotGlassFrame({
      elements: [
        { role: "header", x: 12, y: 6, width: 380, height: 26, cornerRadius: 13 },
        // Scrolled completely above viewport — omitted
        { role: "bubble", x: 12, y: 0, width: 300, height: 30, cornerRadius: 16 },
        // Partially entering the top fade zone (12px visible out of 24px fade)
        { role: "bubble", x: 12, y: 20, width: 300, height: 32, cornerRadius: 16 },
        // Fully visible bubble
        { role: "bubble", x: 92, y: 180, width: 300, height: 40, cornerRadius: 16 },
        // Detached bottom composer capsule
        { role: "composer", x: 12, y: 288, width: 380, height: 48, cornerRadius: 20 },
      ],
      scrollClip: { top: 40, bottom: 280, fadeTopActive: true },
      openOpacity: 1,
      isDark: true,
    });

    expect(frame.isDark).toBe(true);
    expect(frame.rects).toHaveLength(4);
    // Chrome (header + composer) prioritized ahead of bubbles
    expect(frame.rects[0]).toEqual({
      x: 12,
      y: 6,
      width: 380,
      height: 26,
      cornerRadius: 13,
      opacity: 1,
    });
    expect(frame.rects[1]).toEqual({
      x: 12,
      y: 288,
      width: 380,
      height: 48,
      cornerRadius: 20,
      opacity: 1,
    });
    // Bubbles ordered newest-to-oldest so dense threads keep bottom bubbles + composer glass
    expect(frame.rects[2]).toEqual({
      x: 92,
      y: 180,
      width: 300,
      height: 40,
      cornerRadius: 16,
      opacity: 1,
    });
    // Partially scrolled top bubble clipped to y=40 and faded linearly across top fade zone
    expect(frame.rects[3]).toEqual({
      x: 12,
      y: 40,
      width: 300,
      height: 12,
      cornerRadius: 16,
      opacity: 12 / FLOATING_BOT_FADE_TOP_PX,
    });
    // Interactive envelope spans lower bubble stack + composer, leaving header separate
    expect(frame.interactiveRect).toEqual({
      x: 12,
      y: 40,
      width: 380,
      height: 296,
    });

    // Dense stacks (>40 rects) always retain header, pending, composer, and newest bubbles
    const denseFrame = buildFloatingBotGlassFrame({
      elements: [
        { role: "header", x: 12, y: 6, width: 380, height: 26, cornerRadius: 13 },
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
      scrollClip: { top: 40, bottom: 520, fadeTopActive: false },
      openOpacity: 1,
      isDark: false,
    });
    expect(denseFrame.rects).toHaveLength(40);
    expect(denseFrame.rects[0]!.y).toBe(6);
    expect(denseFrame.rects[1]!.y).toBe(496);
    expect(denseFrame.rects[2]!.y).toBe(524);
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
});
