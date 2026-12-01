import { describe, expect, it } from "vite-plus/test";

import { clickedControl, screenTemplate, watchRageClicks } from "./problemAnalytics";

describe("screenTemplate", () => {
  it("names screens by route template, without ids", () => {
    expect(screenTemplate("/_chat/$environmentId/$threadId")).toBe("/[environmentId]/[threadId]");
    expect(screenTemplate("/_chat/settings/about")).toBe("/settings/about");
    expect(screenTemplate("/_chat/")).toBe("/");
    expect(screenTemplate("__root__")).toBeNull();
  });
});

describe("rage clicks", () => {
  it("names the control a click landed on", () => {
    document.body.innerHTML = `<button id="save"><span id="label">Save</span></button><p id="dead">x</p>`;
    expect(clickedControl(document.getElementById("label"))).toEqual({
      control: document.getElementById("save"),
      target: "button",
    });
    expect(clickedControl(document.getElementById("dead"))?.target).toBe("other");
  });

  it("reports a burst on one control once it goes quiet", async () => {
    document.body.innerHTML = `<button id="save">Save</button>`;
    const reports: unknown[] = [];
    const stop = watchRageClicks(document, (rage) => reports.push(rage));
    const save = document.getElementById("save") as HTMLButtonElement;
    for (let index = 0; index < 4; index += 1) save.click();
    document.dispatchEvent(new Event("visibilitychange"));
    expect(reports).toEqual([]);
    Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
    delete (document as { visibilityState?: unknown }).visibilityState;
    expect(reports).toEqual([{ target: "button", clicks: 4 }]);
    stop();
  });
});
