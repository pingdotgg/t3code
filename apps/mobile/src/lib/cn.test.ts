import { describe, expect, it, vi } from "vite-plus/test";

const twMergeSpy = vi.hoisted(() => vi.fn());

vi.mock("tailwind-merge", async () => {
  const actual = await vi.importActual<typeof import("tailwind-merge")>("tailwind-merge");
  return {
    ...actual,
    twMerge: (...args: Parameters<typeof actual.twMerge>) => {
      twMergeSpy(...args);
      return actual.twMerge(...args);
    },
  };
});

import { cn } from "./cn";

describe("cn", () => {
  it("merges conflicting Tailwind utilities across single, multi-arg, and complex inputs", () => {
    expect(cn("")).toBe("");
    expect(cn(false)).toBe("");
    expect(cn("px-2 py-1")).toBe("px-2 py-1");
    expect(cn("px-2 py-1", "px-4")).toBe("py-1 px-4");
    expect(cn("font-sans text-foreground", undefined, "text-primary")).toBe(
      "font-sans text-primary",
    );
    const includeHidden = false as boolean;
    expect(cn("flex-1", ["gap-2", includeHidden && "hidden"], { "opacity-50": true })).toBe(
      "flex-1 gap-2 opacity-50",
    );
  });

  it("serves repeated identical class combinations from the bounded cache", () => {
    twMergeSpy.mockClear();
    const first = cn("relative overflow-hidden", "bg-card px-3");
    const second = cn("relative overflow-hidden", "bg-card px-3");
    const third = cn("relative overflow-hidden bg-card px-3");

    expect(first).toBe("relative overflow-hidden bg-card px-3");
    expect(second).toBe(first);
    expect(third).toBe(first);
    expect(twMergeSpy).toHaveBeenCalledTimes(1);
  });

  it("evicts oldest entries once the cache exceeds 2,000 entries", () => {
    twMergeSpy.mockClear();
    const sentinel = "t3-evict-sentinel-0";
    expect(cn(sentinel)).toBe(sentinel);
    expect(twMergeSpy).toHaveBeenCalledTimes(1);

    for (let i = 1; i <= 2_005; i += 1) {
      cn(`t3-evict-fill-${i}`);
    }

    twMergeSpy.mockClear();
    expect(cn(sentinel)).toBe(sentinel);
    expect(twMergeSpy).toHaveBeenCalledTimes(1);
  });
});
