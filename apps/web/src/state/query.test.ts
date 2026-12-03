import * as Option from "effect/Option";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import { environmentQueryDataAtom } from "./query";

interface Metadata {
  readonly kind: "file" | "directory";
  readonly byteLength?: number;
}

function setup(initial: AsyncResult.AsyncResult<Metadata, Error>) {
  const query = Atom.make(initial);
  const data = environmentQueryDataAtom(query);
  const registry = AtomRegistry.make();
  const heard = vi.fn<(value: Metadata | null) => void>();
  const unsubscribe = registry.subscribe(data, heard);
  return {
    query,
    heard,
    read: () => registry.get(data),
    push: (result: AsyncResult.AsyncResult<Metadata, Error>) => registry.set(query, result),
    [Symbol.dispose]: () => {
      unsubscribe();
      registry.dispose();
    },
  };
}

describe("environmentQueryDataAtom", () => {
  it("holds through a refetch that brings the same data back, and passes a change on", () => {
    const loaded = AsyncResult.success<Metadata>(
      { kind: "file", byteLength: 12 },
      { timestamp: 1 },
    );
    using reader = setup(loaded);
    const first = reader.read();
    expect(first).toEqual({ kind: "file", byteLength: 12 });

    reader.push(AsyncResult.waiting(loaded));
    reader.push(AsyncResult.success({ kind: "file", byteLength: 12 }, { timestamp: 2 }));
    expect(reader.read()).toBe(first);
    expect(reader.heard).not.toHaveBeenCalled();

    reader.push(AsyncResult.success({ kind: "file", byteLength: 13 }, { timestamp: 3 }));
    expect(reader.heard).toHaveBeenCalledExactlyOnceWith({ kind: "file", byteLength: 13 });
  });

  it("is null until the query has data and after it fails with none", () => {
    using reader = setup(AsyncResult.initial(true));
    expect(reader.read()).toBeNull();
    reader.push(AsyncResult.fail(new Error("offline")));
    expect(reader.read()).toBeNull();
    expect(reader.heard).not.toHaveBeenCalled();

    reader.push(AsyncResult.success<Metadata>({ kind: "file" }));
    expect(reader.heard).toHaveBeenCalledExactlyOnceWith({ kind: "file" });
  });

  it("keeps the last data through a failed refetch", () => {
    const loaded = AsyncResult.success<Metadata>({ kind: "file", byteLength: 3 });
    using reader = setup(loaded);
    const first = reader.read();
    reader.push(AsyncResult.fail(new Error("offline"), { previousSuccess: Option.some(loaded) }));
    expect(reader.read()).toBe(first);
    expect(reader.heard).not.toHaveBeenCalled();
  });

  it("gives every reader of one query the same atom", () => {
    const query = Atom.make(AsyncResult.initial<Metadata, Error>());
    expect(environmentQueryDataAtom(query)).toBe(environmentQueryDataAtom(query));
    expect(environmentQueryDataAtom(query)).not.toBe(
      environmentQueryDataAtom(Atom.make(AsyncResult.initial<Metadata, Error>())),
    );
  });
});
