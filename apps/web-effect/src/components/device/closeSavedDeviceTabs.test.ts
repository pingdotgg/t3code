import { assert, it } from "@effect/vitest";
import { vi } from "vite-plus/test";

import { rightPanelStorageKey } from "../panel/panelFront.ts";
import { closeSavedDeviceTabs } from "./agentOpenedDevices.ts";

const device = (id: string) => ({ id, kind: "device", path: "", revealLine: 0 });
const diff = { id: "diff", kind: "diff", path: "", revealLine: 0 };

it("stopping a device closes its saved tab in panels of its environment and in ones saved before they named one, as apps/web", () => {
  const saved = new Map<string, string>([
    [
      rightPanelStorageKey("old"),
      JSON.stringify({
        surfaces: [diff, device("device:mac:sim-1")],
        activeId: "device:mac:sim-1",
      }),
    ],
    [
      rightPanelStorageKey("same"),
      JSON.stringify({
        environmentId: "env-1",
        surfaces: [device("device:mac:sim-1")],
        activeId: "device:mac:sim-1",
      }),
    ],
    [
      rightPanelStorageKey("other"),
      JSON.stringify({
        environmentId: "env-2",
        surfaces: [device("device:mac:sim-1")],
        activeId: "device:mac:sim-1",
      }),
    ],
  ]);
  vi.stubGlobal("window", {
    localStorage: {
      get length() {
        return saved.size;
      },
      key: (index: number) => [...saved.keys()][index] ?? null,
      getItem: (key: string) => saved.get(key) ?? null,
      setItem: (key: string, value: string) => void saved.set(key, value),
      removeItem: (key: string) => void saved.delete(key),
    },
  });
  try {
    closeSavedDeviceTabs("env-1", ["device:mac:sim-1"]);
  } finally {
    vi.unstubAllGlobals();
  }
  const panel = (thread: string) => JSON.parse(saved.get(rightPanelStorageKey(thread)) ?? "{}");
  assert.deepStrictEqual(
    panel("old").surfaces.map((surface: { id: string }) => surface.id),
    ["diff"],
  );
  assert.strictEqual(panel("old").activeId, "diff");
  assert.deepStrictEqual(panel("same").surfaces, []);
  assert.strictEqual(panel("other").surfaces.length, 1);
});
