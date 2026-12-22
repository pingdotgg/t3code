import * as Cause from "effect/Cause";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { mSource } from "gt-react";
import { describe, expect, it, vi } from "vite-plus/test";

import { environmentQueryDataAtom, formatEnvironmentQueryError } from "./query";

interface Metadata {
  readonly kind: "file" | "directory";
  readonly byteLength?: number;
}

describe("environmentQueryDataAtom", () => {
  it("holds through a refetch that brings the same data back, and passes a change on", () => {
    const loaded = AsyncResult.success<Metadata>(
      { kind: "file", byteLength: 12 },
      { timestamp: 1 },
    );
    const query = Atom.make<AsyncResult.AsyncResult<Metadata, Error>>(loaded);
    const data = environmentQueryDataAtom(query);
    expect(environmentQueryDataAtom(query)).toBe(data);

    const registry = AtomRegistry.make();
    const heard = vi.fn<(value: Metadata | null) => void>();
    const unsubscribe = registry.subscribe(data, heard);
    const first = registry.get(data);
    expect(first).toEqual({ kind: "file", byteLength: 12 });

    registry.set(query, AsyncResult.waiting(loaded));
    registry.set(query, AsyncResult.success({ kind: "file", byteLength: 12 }, { timestamp: 2 }));
    expect(registry.get(data)).toBe(first);
    expect(heard).not.toHaveBeenCalled();

    registry.set(query, AsyncResult.success({ kind: "file", byteLength: 13 }, { timestamp: 3 }));
    expect(heard).toHaveBeenCalledExactlyOnceWith({ kind: "file", byteLength: 13 });

    unsubscribe();
    registry.dispose();
  });
});

describe("formatEnvironmentQueryError", () => {
  it("formats interrupt-only causes as a dropped connection while preserving combined failures", () => {
    const combined = Cause.fromReasons([
      ...Cause.fail(new Error("boom")).reasons,
      ...Cause.interrupt().reasons,
    ]);
    expect(formatEnvironmentQueryError(Cause.interrupt(), mSource)).toBe(
      "The connection dropped before this finished.",
    );
    expect(formatEnvironmentQueryError(combined, mSource)).toBe("boom");
  });
});
