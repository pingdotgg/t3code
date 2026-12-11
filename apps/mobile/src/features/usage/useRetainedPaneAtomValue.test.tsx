import { RegistryContext } from "@effect/atom-react";
import { revalidateOnMount } from "@t3tools/client-runtime/state/runtime";
import { Effect } from "effect";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { act, useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";

vi.mock("@react-navigation/native", () => ({}));

import { useRetainedPaneAtomValue } from "./useRetainedPaneAtomValue";

const STALE_MS = 120_000;

afterEach(() => {
  vi.useRealTimers();
});

it("revalidates a retained pane's stale query when it is shown again", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(0);
  let fetches = 0;
  const query = Atom.make(Effect.sync(() => ++fetches)).pipe(
    Atom.keepAlive,
    revalidateOnMount(STALE_MS),
  );
  const registry = AtomRegistry.make();
  const root = createRoot(document.createElement("div"));
  let shownValue: number | null = null;
  function Pane(props: { readonly shown: boolean }) {
    const result = useRetainedPaneAtomValue(query, {
      visible: true,
      shown: props.shown,
      loaded: AsyncResult.isSuccess,
    });
    useLayoutEffect(() => {
      shownValue = AsyncResult.getOrElse(result, () => null);
    });
    return null;
  }
  const render = async (shown: boolean) => {
    await act(async () => {
      root.render(
        <RegistryContext.Provider value={registry}>
          <Pane shown={shown} />
        </RegistryContext.Provider>,
      );
    });
    // Queues behind the query's unmount and its scheduled revalidation on the registry scheduler.
    await act(
      () =>
        new Promise<void>((resolve) =>
          registry.schedulerAsync.makeDispatcher().scheduleTask(resolve, 0),
        ),
    );
  };

  // Pre-rendered while hidden: it loads once, then lets go of the query.
  await render(false);
  expect(fetches).toBe(1);

  // Shown while fresh: no refetch.
  await render(true);
  await render(false);
  expect(fetches).toBe(1);

  // Shown after the data went stale: the revealed pane refetches and shows the new value.
  vi.setSystemTime(STALE_MS + 1);
  await render(true);
  expect(fetches).toBe(2);
  expect(shownValue).toBe(2);

  await act(async () => root.unmount());
  registry.dispose();
});
