import { describe, expect, it } from "vite-plus/test";

import { createFeatureClientLifetime } from "./featureClientLifetime";

describe("host feature client lifetime", () => {
  it("aborts caller-independent work and closes admission when its surface is disposed", () => {
    const owner = createFeatureClientLifetime();
    const retained = owner.begin()!;
    const caller = new AbortController();
    const supplied = owner.begin(caller.signal)!;
    owner.dispose();
    expect(retained.signal.aborted).toBe(true);
    expect(supplied.signal.aborted).toBe(true);
    expect(caller.signal.aborted).toBe(false);
    expect(owner.begin()).toBeNull();
    retained.release();
    supplied.release();
    owner.resume();
    const next = owner.begin()!;
    expect(next.signal.aborted).toBe(false);
    expect(retained.signal.aborted).toBe(true);
    owner.dispose();
    expect(next.signal.aborted).toBe(true);
  });

  it("isolates individual cancellation and releases completed requests", () => {
    const owner = createFeatureClientLifetime();
    const caller = new AbortController();
    const first = owner.begin(caller.signal)!;
    const second = owner.begin()!;
    caller.abort();
    expect(first.signal.aborted).toBe(true);
    expect(second.signal.aborted).toBe(false);
    expect(owner.begin(caller.signal)?.signal.aborted).toBe(true);
    first.release();
    second.release();
    owner.dispose();
    expect(second.signal.aborted).toBe(false);
  });
});
