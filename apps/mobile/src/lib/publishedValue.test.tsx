import { act, memo, useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import { createPublishedValue, PublishValue, usePublishedValue } from "./publishedValue";

it("renders every reader once, with the value its publisher rendered", async () => {
  using _env = { [Symbol.dispose]: () => vi.unstubAllGlobals() };
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const published = createPublishedValue("first");
  const renders: string[] = [];
  function Reader(props: { readonly name: string; readonly tag?: string }) {
    const value = usePublishedValue(published);
    renders.push(`${props.name}:${value}`);
    return null;
  }
  const Unchanged = memo(function Unchanged() {
    return <Reader name="unchanged" />;
  });
  function Publisher(props: { readonly value: string }) {
    useLayoutEffect(() => published.notify());
    return (
      <>
        <PublishValue published={published} value={props.value} />
        <Unchanged />
        <Reader name="rerendered" tag={props.value} />
        {props.value === "second" ? <Reader name="mounted" /> : null}
      </>
    );
  }

  const root = createRoot(document.createElement("div"));
  await act(async () => root.render(<Publisher value="first" />));
  renders.length = 0;
  await act(async () => root.render(<Publisher value="second" />));

  expect(renders).toEqual(["rerendered:second", "mounted:second", "unchanged:second"]);
  act(() => root.unmount());
});
