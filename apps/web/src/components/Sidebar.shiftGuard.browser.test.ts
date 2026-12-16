import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { render } from "../../test/render";
import { createSidebarShiftGuard } from "./Sidebar.shiftGuard";

function mountList(container: HTMLElement, names: readonly string[]) {
  const list = document.createElement("ul");
  list.style.cssText = "position: relative; margin: 0; padding: 0; width: 200px; list-style: none";
  const pressed: string[] = [];
  const rows = new Map<string, HTMLLIElement>();
  const add = (name: string) => {
    const row = document.createElement("li");
    row.style.height = "40px";
    const button = document.createElement("button");
    button.textContent = name;
    button.addEventListener("click", () => pressed.push(name));
    row.append(button);
    list.append(row);
    rows.set(name, row);
  };
  for (const name of names) add(name);
  container.append(list);
  const guard = createSidebarShiftGuard(list);
  return {
    pressed,
    guard,
    button: (name: string) => rows.get(name)!.querySelector("button")!,
    add,
    remove: (name: string) => rows.get(name)!.remove(),
    [Symbol.dispose]: () => guard.dispose(),
  };
}

// Fake timers would not do: the browser runner advances them with real time while a userEvent
// command runs, so a slow click could outlast the guard's window before its press lands.
function manualClock() {
  let now = 0;
  const spy = vi.spyOn(performance, "now").mockImplementation(() => now);
  return {
    advance: (ms: number) => void (now += ms),
    [Symbol.dispose]: () => spy.mockRestore(),
  };
}

describe("sidebar shift guard", () => {
  it("drops a press on a row that slid up on its own, then accepts it after the delay", async () => {
    await using screen = await render(null);
    using list = mountList(screen.container, ["A", "B", "C"]);
    using clock = manualClock();

    list.remove("A");
    list.guard.update();
    await userEvent.click(list.button("B"));
    expect(list.pressed).toEqual([]);

    clock.advance(500);
    await userEvent.click(list.button("B"));
    expect(list.pressed).toEqual(["B"]);
  });

  it("keeps rows that did not move, or barely moved, clickable", async () => {
    await using screen = await render(null);
    using list = mountList(screen.container, ["A", "B", "C"]);
    using _clock = manualClock();

    list.remove("C");
    list.button("A").closest("ul")!.style.paddingTop = "2px";
    list.guard.update();
    await userEvent.click(list.button("A"));
    await userEvent.click(list.button("B"));
    expect(list.pressed).toEqual(["A", "B"]);
  });

  it("lets the user act on the row their own press moved", async () => {
    await using screen = await render(null);
    using list = mountList(screen.container, ["A", "B", "C"]);
    using _clock = manualClock();
    list.button("A").addEventListener("click", () => {
      list.remove("A");
      list.guard.update();
    });

    await userEvent.click(list.button("A"));
    await userEvent.click(list.button("B"));
    expect(list.pressed).toEqual(["A", "B"]);
  });

  it("refreshes the baseline on reset() after a virtual scroll without masking later shifts", async () => {
    await using screen = await render(null);
    using list = mountList(screen.container, ["A", "B"]);
    using _clock = manualClock();

    // Virtual scroll mounts a new window of rows and refreshes the baseline.
    list.remove("A");
    list.remove("B");
    list.add("C");
    list.add("D");
    list.guard.reset();

    // A remote insert below the viewport triggers update(); stationary rows stay clickable.
    list.add("E");
    list.guard.update();
    await userEvent.click(list.button("C"));
    expect(list.pressed).toEqual(["C"]);
  });
});
