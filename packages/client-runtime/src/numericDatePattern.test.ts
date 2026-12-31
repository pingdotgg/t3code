import { describe, expect, it, vi } from "vite-plus/test";

import { createNumericDatePatternStore } from "./numericDatePattern.ts";

describe("createNumericDatePatternStore", () => {
  it("tells listeners only when a refresh reads another pattern", async () => {
    const read = vi
      .fn<() => Promise<string | null>>()
      .mockResolvedValueOnce("M/d/yy")
      .mockResolvedValueOnce("M/d/yy")
      .mockRejectedValueOnce(new Error("no native module"))
      .mockResolvedValueOnce("d.M.yyyy");
    const store = createNumericDatePatternStore(read);
    const listener = vi.fn();
    store.subscribe(listener);
    const seen: Array<string | undefined> = [];
    for (let refresh = 0; refresh < 4; refresh++) {
      store.refresh();
      await Promise.resolve();
      await Promise.resolve();
      seen.push(store.get());
    }
    expect(seen).toEqual(["M/d/yy", "M/d/yy", "M/d/yy", "d.M.yyyy"]);
    expect(listener).toHaveBeenCalledTimes(2);
  });
});
