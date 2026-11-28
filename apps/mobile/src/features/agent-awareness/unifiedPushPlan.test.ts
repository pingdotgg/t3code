import { describe, expect, it } from "vite-plus/test";

import { planUnifiedPushSync } from "./unifiedPushPlan";

const base = {
  enabled: true,
  catalogReady: true,
  savedEnvironmentIds: ["a", "b"],
  connectedEnvironmentIds: ["a", "b"],
  handled: new Set<string>(),
  nativeInstances: [] as string[],
};

describe("planUnifiedPushSync", () => {
  it("registers each environment once per connection", () => {
    const first = planUnifiedPushSync(base);
    expect(first.register).toEqual(["a", "b"]);

    const again = planUnifiedPushSync({ ...base, handled: first.handled });
    expect(again.register).toEqual([]);

    const dropped = planUnifiedPushSync({
      ...base,
      connectedEnvironmentIds: ["a"],
      handled: first.handled,
    });
    expect(planUnifiedPushSync({ ...base, handled: dropped.handled }).register).toEqual(["b"]);
  });

  it("forgets instances of removed environments only once the catalog has loaded", () => {
    const input = { ...base, savedEnvironmentIds: ["a"], nativeInstances: ["a", "gone"] };
    expect(planUnifiedPushSync(input).unregisterNative).toEqual(["gone"]);
    expect(
      planUnifiedPushSync({ ...input, catalogReady: false, savedEnvironmentIds: [] })
        .unregisterNative,
    ).toEqual([]);
  });

  it("turning off unregisters every instance and the connected servers that had one", () => {
    const plan = planUnifiedPushSync({
      ...base,
      enabled: false,
      connectedEnvironmentIds: ["a", "b", "c"],
      handled: new Set(["a"]),
      nativeInstances: ["b", "offline"],
    });
    expect(plan.register).toEqual([]);
    expect(plan.unregisterServers).toEqual(["a", "b"]);
    expect([...plan.unregisterNative].toSorted()).toEqual(["a", "b", "offline"]);
    expect(plan.handled.size).toBe(0);
  });
});
