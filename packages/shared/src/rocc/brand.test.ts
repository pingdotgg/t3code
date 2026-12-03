import { describe, expect, it } from "vite-plus/test";

import { ROCC_BRAND, rebrandCatalog, rebrandCliText, rebrandText } from "./brand.ts";

describe("rebrandText", () => {
  it("replaces the product names", () => {
    expect(rebrandText("T3 Code is shutting down.")).toBe("rocc is shutting down.");
    expect(rebrandText("Sign in to T3 Connect")).toBe("Sign in to rocc Connect");
    expect(rebrandText("T3 Code and T3 Connect")).toBe("rocc and rocc Connect");
  });

  it("names the rocc home and the rocc command", () => {
    expect(rebrandText("This T3 home is unavailable")).toBe("This rocc home is unavailable");
    expect(rebrandText("Run `t3 serve`, or `t3` alone.")).toBe(
      "Run `rocc serve`, or `rocc` alone.",
    );
    expect(rebrandText("Install the t3 command. The t3 launcher is ready.")).toBe(
      "Install the rocc command. The rocc launcher is ready.",
    );
  });

  it("leaves other text and identifiers alone", () => {
    const text =
      "Set T3CODE_HOME, from @t3tools/shared (t3code://app), npx t3@latest, the t3 stack, `t3 update`";
    expect(rebrandText(text)).toBe(text);
    expect(ROCC_BRAND).toBe("rocc");
  });
});

describe("rebrandCatalog", () => {
  it("rewrites nested string values and keeps keys", () => {
    expect(
      rebrandCatalog({
        "T3 Code key": "Öffne T3 Code",
        nested: ["T3 Connect", { children: ["T3 Code", 3, null] }],
      }),
    ).toEqual({
      "T3 Code key": "Öffne rocc",
      nested: ["rocc Connect", { children: ["rocc", 3, null] }],
    });
  });
});

describe("rebrandCliText", () => {
  it("names the rocc command in CLI hints", () => {
    expect(rebrandCliText("No running T3 Code server found. Start one with `t3 serve`.")).toBe(
      "No running rocc server found. Start one with `rocc serve`.",
    );
    expect(rebrandCliText("t3 pair --label phone")).toBe("rocc pair --label phone");
    const untouched = "/runtime/versions/0.1.13/t3 __service-launcher, t3@0.1.13, T3CODE_HOME";
    expect(rebrandCliText(untouched)).toBe(untouched);
  });
});
