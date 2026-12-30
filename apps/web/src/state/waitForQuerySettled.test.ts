import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it } from "vite-plus/test";

import { waitForQuerySettled } from "./waitForQuerySettled";

const settle = (value: number | null) =>
  value !== null && value >= 2 ? `settled:${value}` : undefined;

describe("waitForQuerySettled", () => {
  it("resolves with the first settled value", async () => {
    const registry = AtomRegistry.make();
    const atom = Atom.make(AsyncResult.success<number, string>(1));
    const result = waitForQuerySettled({
      registry,
      atom,
      settle,
      signal: new AbortController().signal,
    });
    registry.set(atom, AsyncResult.success(2));
    registry.set(atom, AsyncResult.success(3));
    expect(await result).toBe("settled:2");
  });
});
