import { describe, expect, it } from "vite-plus/test";

import { type DockFitInput, planDockFit } from "./floating-working-control-fit";

const stuckStop: DockFitInput = {
  room: 1000,
  pillWidth: 132,
  counterWidth: 44,
  status: { kind: "stop-unresponsive", width: 180 },
  extensionWidth: 120,
  actions: [{ width: 85, tightWidth: 77, forceStop: true }],
  quiet: [
    { id: "agents", width: 70 },
    { id: "queue", width: 90 },
  ],
};

describe("planDockFit", () => {
  it("gives way in order and keeps Force stop out of the menu", () => {
    const seen: string[] = [];
    for (let room = 1000; room >= 200; room -= 1) {
      const plan = planDockFit({ ...stuckStop, room });
      expect(plan.menu.has("actions")).toBe(false);
      const state = [
        plan.quiet && "quiet",
        !plan.counter && "no-counter",
        plan.statusWidth > 0 && plan.statusWidth < 180 && "cut",
        plan.menu.has("agents") && "menu",
        plan.status !== "text" && `status-${plan.status}`,
      ]
        .filter(Boolean)
        .join(" ");
      if (seen.at(-1) !== state) seen.push(state);
    }
    // Every stage appears, and in this order.
    const firstWith = (word: string) => seen.findIndex((state) => state.includes(word));
    const order = ["quiet", "no-counter", "menu", "status-icon", "status-menu"].map(firstWith);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(order).not.toContain(-1);
    expect(firstWith("cut")).toBeLessThan(firstWith("menu"));
  });
});
