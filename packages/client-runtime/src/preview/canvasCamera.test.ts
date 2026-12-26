import { describe, expect, it } from "vite-plus/test";
import { fitCamera, liveItems, zoomAround } from "./canvasCamera.ts";
import type { CanvasNode } from "./canvasRows.ts";
import { ThreadId } from "@t3tools/contracts/baseSchemas";

const viewport = { w: 1440, h: 900 };
const camera = { x: 0, y: 0, z: 1 };

function page(index: number): CanvasNode {
  const id = String(index);
  return {
    kind: "visual",
    id,
    x: 0,
    y: 1000 * index,
    w: 1280,
    h: 800,
    visual: {
      id,
      kind: "page",
      title: id,
      resource: { _tag: "media-file", threadId: ThreadId.make("thread"), path: id + ".html" },
    },
  };
}
describe("Canvas viewport", () => {
  it("keeps the cursor over the same point and fits above the composer", () => {
    const fit = fitCamera({ x: 0, y: 0, w: 1200, h: 1600 }, viewport, 180);
    expect(fit.y + fit.z * 1600).toBeLessThanOrEqual(720);
    const zoom = zoomAround(fit, 2, 380, 215);
    expect((380 - zoom.x) / zoom.z).toBeCloseTo((380 - fit.x) / fit.z);
    expect((215 - zoom.y) / zoom.z).toBeCloseTo((215 - fit.y) / fit.z);
  });
  it("keeps visible thumbnails at overview zoom but releases removed and distant media", () => {
    const media = (id: string, y: number, kind: "image" | "video"): CanvasNode => ({
      kind: "visual",
      id,
      x: 0,
      y,
      w: 80,
      h: 80,
      visual: { kind, id, title: id, media: { uri: "data:," } },
    });
    const nodes = [media("icon", 0, "image"), media("clip", 4000, "video")];
    const initial = liveItems(nodes, camera, viewport, []);
    expect(initial).toEqual(["icon"]);
    expect(liveItems(nodes, { ...camera, z: 0.1 }, viewport, initial)).toEqual(["icon", "clip"]);
    expect(liveItems(nodes.slice(1), { ...camera, y: -4000 }, viewport, initial)).toEqual(["clip"]);
  });

  it("loads only nearby frames, reuses the list across pans and bounds distant frames", () => {
    const nodes = Array.from({ length: 1000 }, (_, i) => page(i));
    const live = liveItems(nodes, camera, viewport, []);
    expect(live).toEqual(["0", "1"]);
    expect(liveItems(nodes, { ...camera, y: -1 }, viewport, live)).toBe(live);
    const next = liveItems(
      nodes,
      { ...camera, y: -900000 },
      viewport,
      nodes.slice(0, 500).map((n) => n.id),
    );
    expect(next.filter((id) => Number(id) < 500)).toEqual([
      "494",
      "495",
      "496",
      "497",
      "498",
      "499",
    ]);
    expect(next).toContain("900");
    expect(liveItems(nodes, { ...camera, z: 0.01 }, viewport, next)).toHaveLength(0);
  });
});
