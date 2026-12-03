import { ProviderDriverKind } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { derive } from "./IdAllocator.ts";

const driver = ProviderDriverKind.make("pi");

describe("derive", () => {
  it("keeps short native ids readable", () => {
    expect(derive.turnItemFromProviderItem({ driver, nativeItemId: "toolu_01:a" })).toBe(
      "turn-item:provider:pi:native-item:toolu_01%3Aa",
    );
  });

  it("bounds ids whose native id nests other derived ids", () => {
    let nativeTurnId = "thread:mcp:5cc1c9be-1008-4823-b885-1612cfee6db4";
    for (let depth = 0; depth < 4; depth++) {
      nativeTurnId = `${derive.providerTurn({ driver, nativeTurnId })}:attempt:1`;
    }
    const turnId = derive.providerTurn({ driver, nativeTurnId });
    const itemId = derive.turnItemFromProviderItem({ driver, nativeItemId: `${turnId}:m1:c0` });

    expect(turnId.length).toBeLessThan(100);
    expect(itemId.length).toBeLessThan(150);
    expect(derive.providerTurn({ driver, nativeTurnId })).toBe(turnId);
    expect(derive.providerTurn({ driver, nativeTurnId: `${nativeTurnId}x` })).not.toBe(turnId);
  });
});
