import type { AnyRouter } from "@tanstack/react-router";
import { describe, expect, it } from "vite-plus/test";

import { act, render } from "../test/render";
import {
  subscribePanelNavigationSuppression,
  usePanelAnimationSettings,
  usePanelNavigationSuppressed,
} from "./panelAnimations";

describe("panel navigation suppression", () => {
  it("re-renders only the transition gate when a navigation is suppressed and released", async () => {
    const handlers = new Map<string, (event: { readonly pathChanged: boolean }) => void>();
    const router = {
      subscribe: (name: string, handler: (event: { readonly pathChanged: boolean }) => void) => {
        handlers.set(name, handler);
        return () => handlers.delete(name);
      },
    } as unknown as AnyRouter;
    let readerRenders = 0;
    function Reader() {
      readerRenders += 1;
      usePanelAnimationSettings();
      return null;
    }
    function Gate() {
      return <span>{usePanelNavigationSuppressed() ? "suppressed" : "released"}</span>;
    }
    const unsubscribe = subscribePanelNavigationSuppression(router);
    await using screen = await render(
      <>
        <Reader />
        <Gate />
      </>,
      { router: false },
    );
    await expect.element(screen.getByText("released")).toBeInTheDocument();
    const rendered = readerRenders;

    await act(() => handlers.get("onBeforeNavigate")?.({ pathChanged: true }));
    await expect.element(screen.getByText("suppressed")).toBeInTheDocument();
    await act(() => handlers.get("onResolved")?.({ pathChanged: true }));
    await expect.element(screen.getByText("released")).toBeInTheDocument();

    expect(readerRenders).toBe(rendered);
    unsubscribe();
  });
});
