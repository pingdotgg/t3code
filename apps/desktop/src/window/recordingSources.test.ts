import { describe, expect, it } from "vite-plus/test";

import { toRecordingSources } from "./recordingSources.ts";

const image = (dataUrl: string) => ({
  isEmpty: () => false,
  resize: () => ({ toDataURL: () => dataUrl }),
});

const source = (id: string, name: string, displayId = "", icon: string | null = null) => ({
  id,
  name,
  display_id: displayId,
  appIcon: icon === null ? null : image(icon),
});

describe("toRecordingSources", () => {
  it("lists the primary screen first, then other screens, then windows with this app's own last", () => {
    const result = toRecordingSources({
      sources: [
        source("window:1:0", "T3 Code", "", "data:image/png;base64,own"),
        source("screen:0:0", "Screen 1", "10"),
        source("window:2:0", "Notes", "", "data:image/png;base64,notes"),
        source("screen:1:0", "Screen 2", "20"),
      ],
      previews: new Map([["window:2:0", "data:image/jpeg;base64,preview"]]),
      primaryDisplayId: "20",
      displayLabels: new Map([
        ["10", "Left monitor"],
        ["20", ""],
      ]),
      ownWindowIds: new Set(["window:1:0"]),
    });

    expect(result.map((entry) => entry.id)).toEqual([
      "screen:1:0",
      "screen:0:0",
      "window:2:0",
      "window:1:0",
    ]);
    expect(result[0]).toMatchObject({ kind: "screen", name: "Screen 2", primary: true });
    expect(result[1]).toMatchObject({ kind: "screen", name: "Left monitor", primary: false });
    expect(result[2]).toEqual({
      id: "window:2:0",
      kind: "window",
      name: "Notes",
      primary: false,
      appIconDataUrl: "data:image/png;base64,notes",
      thumbnailDataUrl: "data:image/jpeg;base64,preview",
    });
    expect(result[3]?.thumbnailDataUrl).toBeNull();
  });
});
