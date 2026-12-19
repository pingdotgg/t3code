import { afterEach, assert, describe, it } from "@effect/vitest";

import { observeSidebarListMotion } from "./sidebarListMotion.ts";

const row = (id: string, section: string) => {
  const li = document.createElement("li");
  li.dataset.threadItem = id;
  li.dataset.sidebarSection = section;
  li.style.height = "36px";
  li.textContent = id;
  return li;
};

const settle = () => new Promise<void>((resolve) => queueMicrotask(resolve));

const fades = (node: Element) =>
  node
    .getAnimations()
    .some((animation) =>
      animation.effect instanceof KeyframeEffect
        ? animation.effect.getKeyframes().some((frame) => frame.opacity !== undefined)
        : false,
    );

describe("sidebar list motion", () => {
  let stop = () => {};
  afterEach(() => {
    stop();
    document.body.replaceChildren();
  });

  const mount = (...rows: ReadonlyArray<HTMLLIElement>) => {
    const list = document.createElement("ul");
    list.style.cssText = "position: relative; height: 400px; overflow-y: auto; margin: 0";
    list.append(...rows);
    document.body.append(list);
    stop = observeSidebarListMotion(list);
    return list;
  };

  it("slides a moved row from its old place, as apps/web", async () => {
    const [a, b] = [row("a", "active"), row("b", "active")];
    const list = mount(a, b);
    list.insertBefore(b, a);
    await settle();
    assert.isTrue(b.getAnimations().length === 1 && !fades(b));
    assert.isTrue(a.getAnimations().length === 1 && !fades(a));
  });

  it("fades a row into Working instead of sliding it there, and its old place out", async () => {
    const [a, b, c] = [row("a", "active"), row("b", "active"), row("c", "working")];
    const list = mount(a, b, c);
    a.remove();
    a.dataset.sidebarSection = "working";
    list.append(a);
    await settle();
    assert.isTrue(fades(a));
    // The faded copy at its old place.
    assert.strictEqual(list.querySelectorAll("li[aria-hidden='true']").length, 1);
  });

  it("leaves rows alone when only their contents change", async () => {
    const [a, b] = [row("a", "active"), row("b", "active")];
    mount(a, b);
    a.textContent = "a, renamed";
    await settle();
    assert.strictEqual(a.getAnimations().length + b.getAnimations().length, 0);
  });

  it("moves rows without animating when the list changes shape", async () => {
    const [a, b] = [row("a", "active"), row("b", "active")];
    const list = mount(a, b);
    list.dataset.motion = "open";
    list.insertBefore(b, a);
    await settle();
    assert.strictEqual(a.getAnimations().length + b.getAnimations().length, 0);
  });
});
