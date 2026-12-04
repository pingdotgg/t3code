import { useRef, useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";

import { act, render } from "../../test/render";
import {
  EDIT_HEIGHT_ATTRIBUTE,
  EDIT_HEIGHT_SETTLED_EVENT,
  isEditHeightAnimating,
  useAnimatedEditHeight,
} from "./useAnimatedEditHeight";

function Probe(props: { enabled?: boolean }) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [lines, setLines] = useState(1);
  const [off, setOff] = useState(false);
  useAnimatedEditHeight({
    containerRef,
    contentSelector: "[data-content]",
    instance: null,
    enabled: (props.enabled ?? true) && !off,
  });
  return (
    <div>
      <button type="button" onClick={() => setLines((current) => current + 2)}>
        grow
      </button>
      <button type="button" onClick={() => setOff(true)}>
        disable
      </button>
      <input data-outside aria-label="elsewhere" />
      <form>
        <div ref={containerRef} data-container {...{ [EDIT_HEIGHT_ATTRIBUTE]: "" }}>
          <div data-content style={{ height: `${lines * 20}px`, position: "relative" }}>
            <span data-tail style={{ position: "absolute", bottom: 0, height: "20px" }} />
          </div>
        </div>
      </form>
    </div>
  );
}

const container = () => document.querySelector<HTMLElement>("[data-container]")!;
const GROWN_HEIGHT_PX = 60;

/** The kind of event a keystroke in the editor produces; it reaches the window's capture phase. */
const typeInEditor = () =>
  document
    .querySelector("[data-content]")!
    .dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));

// A dispatched click is not a pointer or key action, so only the explicit keydown counts as one.
async function press(
  screen: {
    getByRole: (role: "button", options: { name: string }) => { element(): Element };
  },
  name: string,
) {
  await act(() =>
    screen
      .getByRole("button", { name })
      .element()
      .dispatchEvent(new MouseEvent("click", { bubbles: true })),
  );
}
const grow = (screen: Parameters<typeof press>[0]) => press(screen, "grow");

describe("useAnimatedEditHeight", () => {
  it("eases a size change that follows a user action", async () => {
    await using screen = await render(<Probe />, { router: false });
    typeInEditor();
    await grow(screen);
    await vi.waitFor(() => expect(container().getAnimations()).toHaveLength(1));
    expect(container().getBoundingClientRect().height).toBeLessThan(GROWN_HEIGHT_PX);
    expect(isEditHeightAnimating(document.body)).toBe(true);
  });

  it("is not scrollable while easing, so the caret cannot push the top lines away", async () => {
    await using screen = await render(<Probe />, { router: false });
    typeInEditor();
    await grow(screen);
    await vi.waitFor(() => expect(container().getAnimations()).toHaveLength(1));
    // The browser does this when the caret lands on a line below the visible edge.
    document.querySelector("[data-tail]")!.scrollIntoView({ block: "end" });
    expect(container().scrollTop).toBe(0);
  });

  it("announces the end of the easing so the end size can be published", async () => {
    await using screen = await render(<Probe />, { router: false });
    const settled = vi.fn();
    document.addEventListener(EDIT_HEIGHT_SETTLED_EVENT, settled);
    typeInEditor();
    await grow(screen);
    await vi.waitFor(() => expect(container().getAnimations()).toHaveLength(1));
    expect(settled).not.toHaveBeenCalled();
    container().getAnimations()[0]!.finish();
    await vi.waitFor(() => expect(settled).toHaveBeenCalledTimes(1));
    expect(isEditHeightAnimating(document.body)).toBe(false);
    document.removeEventListener(EDIT_HEIGHT_SETTLED_EVENT, settled);
  });

  it("announces the end size when a resize cancels the easing without starting another", async () => {
    await using screen = await render(<Probe />, { router: false });
    const settled = vi.fn();
    document.addEventListener(EDIT_HEIGHT_SETTLED_EVENT, settled);
    typeInEditor();
    await grow(screen);
    await vi.waitFor(() => expect(container().getAnimations()).toHaveLength(1));
    // Held mid-easing, so it cannot finish by itself and announce the end from onfinish.
    container().getAnimations()[0]!.pause();
    await press(screen, "disable");
    expect(settled).not.toHaveBeenCalled();
    await grow(screen);
    await vi.waitFor(() => expect(settled).toHaveBeenCalledTimes(1));
    expect(container().getAnimations()).toHaveLength(0);
    document.removeEventListener(EDIT_HEIGHT_SETTLED_EVENT, settled);
  });

  it("snaps a size change with no recent user action", async () => {
    await using screen = await render(<Probe />, { router: false });
    await grow(screen);
    await vi.waitFor(() =>
      expect(container().getBoundingClientRect().height).toBe(GROWN_HEIGHT_PX),
    );
    expect(container().getAnimations()).toHaveLength(0);
    expect(isEditHeightAnimating(document.body)).toBe(false);
  });

  it("ignores an action outside the form, even when a resize follows it", async () => {
    await using screen = await render(<Probe />, { router: false });
    document
      .querySelector("[data-outside]")!
      .dispatchEvent(new KeyboardEvent("keydown", { key: "a", bubbles: true }));
    await grow(screen);
    await vi.waitFor(() =>
      expect(container().getBoundingClientRect().height).toBe(GROWN_HEIGHT_PX),
    );
    expect(container().getAnimations()).toHaveLength(0);
  });

  it("does not animate when disabled", async () => {
    await using screen = await render(<Probe enabled={false} />, { router: false });
    typeInEditor();
    await grow(screen);
    await vi.waitFor(() =>
      expect(container().getBoundingClientRect().height).toBe(GROWN_HEIGHT_PX),
    );
    expect(container().getAnimations()).toHaveLength(0);
  });
});
