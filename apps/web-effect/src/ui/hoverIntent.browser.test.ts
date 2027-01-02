import * as UiSchema from "effect/ui/UiSchema";
import * as BrowserHost from "effect/ui/html/BrowserHost";
import * as Html from "effect/ui/html/Html";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { vi } from "vite-plus/test";
import { commands, page } from "vite-plus/test/browser";

import * as Tooltip from "./Tooltip.ts";

/** Mounts what `mountInto` builds into a fresh container, for the test's scope. */
const mount = (mountInto: (container: Element) => Layer.Layer<never>) =>
  Effect.gen(function* () {
    const container = yield* Effect.acquireRelease(
      Effect.sync(() => document.body.appendChild(document.createElement("div"))),
      (container) => Effect.sync(() => container.remove()),
    );
    yield* Layer.build(mountInto(container));
  });

/** Runs a browser step: the page's pointer, locators and assertions are promises. */
const step = <A>(run: () => Promise<A>) => Effect.promise(run);

const rectOf = (text: string) =>
  page.getByText(text, { exact: true }).element().getBoundingClientRect();

/** Records every frame painted while `run` goes, so a popup that flashed open is caught. */
const paintedWhile = async (seen: () => boolean, run: () => Promise<void>) => {
  let painted = false;
  let sampling = true;
  const sample = () => {
    if (!sampling) return;
    painted ||= seen();
    requestAnimationFrame(sample);
  };
  requestAnimationFrame(sample);
  await run();
  await new Promise((resolve) => requestAnimationFrame(resolve));
  sampling = false;
  return painted;
};

const openPopupWith = (text: string) =>
  [...document.querySelectorAll('[data-slot="tooltip-popup"][data-open]')].some((popup) =>
    popup.textContent?.includes(text),
  );

/**
 * Moves the pointer from `from` along a straight path to `to`. The polygon closes on a pointer that
 * rests 40ms or moves slowly, so time stands still during the trip, as apps/web's tests freeze it:
 * a loaded machine spacing the moves out mustn't read as a slow hand. Effect schedules its work
 * with `scheduler.postTask`, which keeps running.
 */
const travel = async (
  from: { readonly x: number; readonly y: number },
  to: { readonly x: number; readonly y: number },
  // What happens with the pointer at `to`, before time moves again.
  then?: () => Promise<void>,
) => {
  await commands.movePointer(from.x, from.y, 1);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  try {
    await commands.movePointer(to.x, to.y, 12);
    await then?.();
  } finally {
    vi.useRealTimers();
  }
};

const RowsMessage = UiSchema.TaggedEnum({ PressedLink: {} });

// apps/web's sidebar: a column of rows in one tooltip group, each with a tall glass card beside it.
const Rows = Html.component({
  name: "Rows",
  model: Schema.Struct({ pressed: Schema.Boolean }),
  message: RowsMessage,
}).make({
  init: () => ({ pressed: false }),
  update: { PressedLink: ($) => $.evolve({ pressed: true }) },
  view: (h, model) =>
    h.div.class("p-2").children(
      Tooltip.Provider(h, {
        key: "rows",
        props: {},
        view: () =>
          h.div.class("flex w-36 flex-col gap-1").children(
            Tooltip.Trigger(h, {
              key: "top",
              side: "right",
              align: "start",
              variant: "glass",
              label: h.div.class("flex w-44 flex-col gap-2 py-2").children(
                h.div.children("Top row details"),
                h.div.class("h-32"),
                h.button
                  .attr("type", "button")
                  .on("click", RowsMessage.PressedLink())
                  .children(model.pressed ? "Pressed" : "PR #7580"),
              ),
              render: (trigger) =>
                trigger(h.button.class("h-12 w-full text-start")).children("Top row"),
            }),
            Tooltip.Trigger(h, {
              key: "second",
              side: "right",
              align: "start",
              variant: "glass",
              label: "Second row details",
              render: (trigger) =>
                trigger(h.button.class("h-12 w-full text-start")).children("Second row"),
            }),
          ),
      }),
    ),
});

it.live("keeps a group's tooltip open while the pointer crosses a lower row toward it", () =>
  Effect.gen(function* () {
    yield* mount((container) => BrowserHost.mount(Rows, {}, container));
    yield* step(async () => {
      const top = rectOf("Top row");
      await commands.movePointer(top.left + 20, top.top + top.height / 2, 1);
      const link = page.getByRole("button", { name: "PR #7580" });
      await expect.element(link).toBeVisible();

      const second = rectOf("Second row");
      const target = link.element().getBoundingClientRect();
      // From the row's lower edge, diagonally over the second row to the card's last button.
      const secondShowed = await paintedWhile(
        () => openPopupWith("Second row details"),
        () =>
          travel(
            { x: top.left + top.width * 0.6, y: top.bottom - 2 },
            { x: target.left + 8, y: target.top + target.height / 2 },
          ),
      );
      expect(second.bottom).toBeGreaterThan(top.bottom);
      expect(secondShowed).toBe(false);
      await link.click();
      await expect.element(page.getByRole("button", { name: "Pressed" })).toBeVisible();
    });
  }),
);

// A tooltip resting over the list its trigger scrolls in, and one with a scrolling list of its own.
const ScrollingList = Html.component({
  name: "ScrollingList",
  model: Schema.Struct({}),
  message: Schema.Never,
}).make({
  init: () => ({}),
  update: ($) => $.model,
  view: (h) =>
    h.div.class("p-2").children(
      h.div
        .attr("data-testid", "list")
        .class("h-48 w-64 overflow-y-auto")
        .children(
          h.div.class("h-24"),
          Tooltip.Trigger(h, {
            key: "snooze",
            side: "bottom",
            label: "Snooze thread",
            render: (trigger) => trigger(h.button.attr("type", "button")).children("Snooze"),
          }),
          h.div.class("h-96"),
        ),
      Tooltip.Trigger(h, {
        key: "badge",
        side: "bottom",
        label: h.div
          .attr("data-testid", "links")
          .class("h-16 overflow-y-auto")
          .children(h.div.class("h-96").children("Linked pull requests")),
        render: (trigger) => trigger(h.button.attr("type", "button")).children("Badge"),
      }),
    ),
});

it.live(
  "the wheel over a tooltip resting on a scrolling list scrolls the list, and one over the tooltip's own list scrolls that, as apps/web (#70032)",
  () =>
    Effect.gen(function* () {
      yield* mount((container) => BrowserHost.mount(ScrollingList, {}, container));
      yield* step(async () => {
        const list = page.getByTestId("list").element();
        await page.getByRole("button", { name: "Snooze" }).hover();
        const label = page.getByText("Snooze thread");
        await expect.element(label).toBeVisible();
        const tip = label.element().getBoundingClientRect();
        await commands.movePointer(tip.left + tip.width / 2, tip.top + tip.height / 2, 1);
        await commands.wheelPointer(60);
        await commands.wheelPointer(60);
        await vi.waitFor(() => expect(list.scrollTop).toBeGreaterThan(0));

        await commands.resetPointer();
        await page.getByRole("button", { name: "Badge" }).hover();
        const links = page.getByTestId("links");
        await expect.element(links).toBeVisible();
        const box = links.element().getBoundingClientRect();
        await commands.movePointer(box.left + box.width / 2, box.top + box.height / 2, 1);
        await commands.wheelPointer(60);
        await vi.waitFor(() => expect(links.element().scrollTop).toBeGreaterThan(0));
        await commands.wheelPointer(60);
        expect(links.element().closest("[data-open]")).not.toBeNull();
        expect(
          getComputedStyle(links.element().closest("[data-slot=tooltip-popup]")!).pointerEvents,
        ).toBe("auto");
      });
    }),
);

const StackMessage = UiSchema.TaggedEnum({ PickedRow: { name: Schema.String } });

// apps/web's project picker: each row's machine badge has a tooltip that covers the row above.
const Stack = Html.component({
  name: "Stack",
  model: Schema.Struct({ picked: Schema.Array(Schema.String) }),
  message: StackMessage,
}).make({
  init: () => ({ picked: [] }),
  update: {
    PickedRow: ($, { name }) => $.evolve({ picked: (picked) => [...picked, name] }),
  },
  view: (h, model) =>
    h.div.class("w-64 p-10").children(
      ["docs-site", "web-shop"].map((name) =>
        h.div
          .key(name)
          .class("flex h-8 items-center")
          .children(
            Tooltip.Trigger(h, {
              key: name,
              label: `On ${name} machine`,
              clickThrough: true,
              render: (trigger) =>
                trigger(h.button.attr("type", "button"))
                  .attr("aria-label", `${name} badge`)
                  .class("size-6 shrink-0")
                  .children("•"),
            }),
            h.button
              .attr("type", "button")
              .attr("data-testid", name)
              .class("h-8 flex-1 text-start")
              .on("click", StackMessage.PickedRow({ name }))
              .children(name),
          ),
      ),
      h.output.attr("data-testid", "picked").children(model.picked.join(",")),
    ),
});

it.live(
  "a click-through tooltip stays open under the pointer and lets the row it covers take the click, as apps/web (#71022)",
  () =>
    Effect.gen(function* () {
      yield* mount((container) => BrowserHost.mount(Stack, {}, container));
      yield* step(async () => {
        await page.getByRole("button", { name: "web-shop badge" }).hover();
        const label = page.getByText("On web-shop machine");
        await expect.element(label).toBeVisible();
        await vi.waitFor(() => expect(document.getAnimations()).toEqual([]));
        const tip = label.element().getBoundingClientRect();
        const above = page.getByTestId("docs-site").element().getBoundingClientRect();
        // The tooltip sits over the row above.
        expect(tip.top).toBeLessThan(above.bottom);
        const at = { x: tip.right - 4, y: Math.max(tip.top, above.top) + 2 };
        // Resting there well past the close grace keeps it open.
        const badge = page
          .getByRole("button", { name: "web-shop badge" })
          .element()
          .getBoundingClientRect();
        const from = { x: badge.left + badge.width / 2, y: badge.top + badge.height / 2 };
        await travel(from, at, async () => {
          expect(page.getByTestId("docs-site").element().matches(":hover")).toBe(true);
          vi.advanceTimersByTime(1_000);
        });
        await new Promise((resolve) => requestAnimationFrame(resolve));
        await new Promise((resolve) => requestAnimationFrame(resolve));
        expect(openPopupWith("On web-shop machine")).toBe(true);
        await commands.pressPointer();
        await expect.element(page.getByTestId("picked")).toHaveTextContent("docs-site");
        expect(page.getByTestId("picked").element().textContent).toBe("docs-site");
      });
    }),
);

// apps/web's sidebar: a scrolling list marked as a scroll-dismiss area.
const DismissingList = Html.component({
  name: "DismissingList",
  model: Schema.Struct({}),
  message: Schema.Never,
}).make({
  init: () => ({}),
  update: ($) => $.model,
  view: (h) =>
    h.div
      .attr("data-testid", "list")
      .attr(Tooltip.scrollDismissArea, "")
      .class("h-48 w-64 overflow-y-auto")
      .children(
        Tooltip.Trigger(h, {
          key: "row",
          side: "right",
          label: "Thread details",
          render: (trigger) => trigger(h.button.attr("type", "button")).children("Thread"),
        }),
        h.div.class("h-96"),
      ),
});

it.live("closes a sidebar row's tooltip as soon as the sidebar scrolls, as apps/web (#70568)", () =>
  Effect.gen(function* () {
    yield* mount((container) => BrowserHost.mount(DismissingList, {}, container));
    yield* step(async () => {
      const row = page.getByRole("button", { name: "Thread" });
      await row.hover();
      await expect.element(row).toHaveAttribute("data-popup-open");
      // One pixel keeps the pointer over the row, so only the scroll can close it.
      page.getByTestId("list").element().scrollTop = 1;
      await expect.element(row).not.toHaveAttribute("data-popup-open");
    });
  }),
);
