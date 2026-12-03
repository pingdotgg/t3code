import { RegistryContext } from "@effect/atom-react";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";

import { act, render } from "../../test/render";
import { useEnvironmentQuery } from "./query";

describe("useEnvironmentQuery", () => {
  it("renders a data reader again only when the data changes", async () => {
    const query = Atom.make(AsyncResult.success({ files: ["a.ts"] }));
    const registry = AtomRegistry.make();
    const seen: Array<{ readonly files: ReadonlyArray<string> } | null> = [];
    function Reader() {
      const { data } = useEnvironmentQuery(query);
      seen.push(data);
      return <span>files {data?.files.join(",")}</span>;
    }
    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <Reader />
      </RegistryContext.Provider>,
      { router: false },
    );
    await expect.element(screen.getByText("files a.ts")).toBeInTheDocument();
    const first = seen.at(-1);
    const renders = seen.length;

    // A refetch: waiting, then equal data decoded into new objects with a new timestamp.
    await act(async () => registry.set(query, AsyncResult.waiting(registry.get(query))));
    await act(async () => registry.set(query, AsyncResult.success({ files: ["a.ts"] })));
    expect(seen.length).toBe(renders);
    await act(async () => registry.set(query, AsyncResult.success({ files: ["a.ts", "b.ts"] })));

    await expect.element(screen.getByText("files a.ts,b.ts")).toBeInTheDocument();
    expect(seen.length).toBe(renders + 1);
    expect(seen.slice(0, renders).every((data) => data === first)).toBe(true);
  });

  it("renders a pending reader when waiting flips", async () => {
    const query = Atom.make(AsyncResult.success(1));
    const registry = AtomRegistry.make();
    function Reader() {
      const { isPending } = useEnvironmentQuery(query);
      return <span>{isPending ? "pending" : "settled"}</span>;
    }
    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <Reader />
      </RegistryContext.Provider>,
      { router: false },
    );
    await expect.element(screen.getByText("settled")).toBeInTheDocument();
    registry.set(query, AsyncResult.waiting(registry.get(query)));
    await expect.element(screen.getByText("pending")).toBeInTheDocument();
  });
});
