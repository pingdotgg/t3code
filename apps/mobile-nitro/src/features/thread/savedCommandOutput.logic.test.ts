import { describe, expect, it } from "@effect/vitest";

import { savedCommandOutputScreen } from "./savedCommandOutput.logic.ts";

describe("savedCommandOutputScreen", () => {
  it("shows the row a redraw left instead of the bytes that drew it", () => {
    expect(savedCommandOutputScreen("build\tFAILED\r\u001b[9GOK\u001b[K")).toBe("build   OK");
    expect(savedCommandOutputScreen("working\r\u001b[2K")).toBeNull();
  });

  it("keeps the beginning of a long tabular log", () => {
    const screen = savedCommandOutputScreen(`BEGIN\n${"a\tb\n".repeat(20_000)}END`);
    expect(screen?.startsWith("BEGIN\na       b\n")).toBe(true);
    expect(screen?.split("\n").length).toBe(20_002);
  });
});
