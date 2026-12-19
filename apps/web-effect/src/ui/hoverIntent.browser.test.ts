import { UiSchema } from "effect/ui";
import { BrowserHost, Html } from "effect/ui/html";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { vi } from "vite-plus/test";
import { commands, page, userEvent } from "vite-plus/test/browser";

import * as PreviewCard from "./PreviewCard.ts";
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

const CardMessage = UiSchema.TaggedEnum({
  RequestedOpenCard: { triggerId: Schema.NullOr(Schema.String) },
  RequestedCloseCard: {},
  PressedCardLink: {},
});

// apps/web's thread rows: one hover card shared by every row, opened beside the hovered one.
const CardRows = Html.component({
  name: "CardRows",
  model: Schema.Struct({
    open: Schema.Boolean,
    triggerId: Schema.NullOr(Schema.String),
    pressed: Schema.Boolean,
  }),
  message: CardMessage,
}).make({
  init: () => ({ open: false, triggerId: null, pressed: false }),
  update: {
    RequestedOpenCard: ($, { triggerId }) => $.evolve({ open: true, triggerId }),
    RequestedCloseCard: ($) => $.evolve({ open: false }),
    PressedCardLink: ($) => $.evolve({ pressed: true }),
  },
  view: (h, model) =>
    h.div.class("p-2").children(
      PreviewCard.Root(h, {
        key: "card",
        props: {
          open: model.open,
          triggerId: model.triggerId,
          id: "rows-card",
          side: "right",
          align: "start",
          sideOffset: 14,
        },
        onEmit: (event) =>
          event._tag === "RequestedOpen"
            ? CardMessage.RequestedOpenCard({ triggerId: event.triggerId })
            : event._tag === "RequestedClose"
              ? CardMessage.RequestedCloseCard()
              : undefined,
        view: (previewCard) =>
          h.div.class("flex w-36 flex-col gap-1").children(
            previewCard
              .trigger({ element: h.a.attr("id", "row-a").class("block h-12"), delay: 100 })
              .children("Row A"),
            previewCard
              .trigger({ element: h.a.attr("id", "row-b").class("block h-12"), delay: 100 })
              .children("Row B"),
            PreviewCard.Content(h, previewCard, {
              children: [
                h.div.class("flex h-48 flex-col justify-between").children(
                  h.div.children(`Card for ${model.triggerId}`),
                  h.button
                    .attr("type", "button")
                    .on("click", CardMessage.PressedCardLink())
                    .children(model.pressed ? "Card pressed" : "Open thread"),
                ),
              ],
            }),
          ),
      }),
    ),
});

it.live(
  "keeps a shared hover card on its row while the pointer crosses the next row toward it",
  () =>
    Effect.gen(function* () {
      yield* mount((container) => BrowserHost.mount(CardRows, {}, container));
      yield* step(async () => {
        const rowA = rectOf("Row A");
        await commands.movePointer(rowA.left + 20, rowA.top + rowA.height / 2, 1);
        await expect.element(page.getByText("Card for row-a")).toBeVisible();
        const link = page.getByRole("button", { name: "Open thread" });
        const target = link.element().getBoundingClientRect();

        const movedToB = await paintedWhile(
          () => document.body.textContent?.includes("Card for row-b") === true,
          () =>
            travel(
              { x: rowA.left + rowA.width * 0.6, y: rowA.bottom - 2 },
              { x: target.left + 8, y: target.top + target.height / 2 },
            ),
        );
        expect(movedToB).toBe(false);
        await link.click();
        await expect.element(page.getByRole("button", { name: "Card pressed" })).toBeVisible();
      });
    }),
);

it.live("hands a shared hover card to the row the pointer moves straight onto", () =>
  Effect.gen(function* () {
    yield* mount((container) => BrowserHost.mount(CardRows, {}, container));
    yield* step(async () => {
      const rowA = rectOf("Row A");
      await commands.movePointer(rowA.left + 20, rowA.top + rowA.height / 2, 1);
      await expect.element(page.getByText("Card for row-a")).toBeVisible();
      const rowB = rectOf("Row B");
      await commands.movePointer(rowB.left + 20, rowB.top + rowB.height / 2, 4);
      await expect.element(page.getByText("Card for row-b")).toBeVisible();
    });
  }),
);

/** Opens the top row's tooltip, then stops the pointer halfway along its diagonal trip there. */
const stopHalfwayToTopTooltip = async (then: () => Promise<void>) => {
  const top = rectOf("Top row");
  await commands.movePointer(top.left + 20, top.top + top.height / 2, 1);
  const link = page.getByRole("button", { name: "PR #7580" });
  await expect.element(link).toBeVisible();
  const target = link.element().getBoundingClientRect();
  const from = { x: top.left + top.width * 0.6, y: top.bottom - 2 };
  const to = { x: target.left + 8, y: target.top + target.height / 2 };
  await travel(from, { x: (from.x + to.x) / 2, y: (from.y + to.y) / 2 }, then);
};

it.live("Escape closes a tooltip while the pointer is on its way to it", () =>
  Effect.gen(function* () {
    yield* mount((container) => BrowserHost.mount(Rows, {}, container));
    yield* step(async () => {
      await stopHalfwayToTopTooltip(async () => {
        expect(openPopupWith("Top row details")).toBe(true);
        await userEvent.keyboard("{Escape}");
      });
      await expect.poll(() => openPopupWith("Top row details")).toBe(false);
    });
  }),
);

it.live("a press outside closes a tooltip while the pointer is on its way to it", () =>
  Effect.gen(function* () {
    yield* mount((container) => BrowserHost.mount(Rows, {}, container));
    yield* step(async () => {
      await stopHalfwayToTopTooltip(async () => {
        expect(openPopupWith("Top row details")).toBe(true);
        await commands.pressPointer();
      });
      await expect.poll(() => openPopupWith("Top row details")).toBe(false);
    });
  }),
);

/** Popups a user can see, a fading one included. */
const shownPopups = () =>
  [
    ...document.querySelectorAll('[data-slot="tooltip-popup"], [data-slot="preview-card-popup"]'),
  ].filter((popup) => popup.checkVisibility({ opacityProperty: true, visibilityProperty: true }))
    .length;

// Two tooltips with no group between them, as the subagent links of a timeline row.
const Ungrouped = Html.component({
  name: "Ungrouped",
  model: Schema.Struct({}),
  message: UiSchema.TaggedEnum({}),
}).make({
  init: () => ({}),
  update: {},
  view: (h) =>
    h.div.class("flex gap-8 p-16").children(
      Tooltip.Trigger(h, {
        key: "first",
        label: "First details",
        render: (trigger) => trigger(h.button.class("h-10 px-3")).children("First"),
      }),
      Tooltip.Trigger(h, {
        key: "second",
        label: "Second details",
        render: (trigger) => trigger(h.button.class("h-10 px-3")).children("Second"),
      }),
    ),
});

it.live("two ungrouped tooltips never show at once, and the next opens at once", () =>
  Effect.gen(function* () {
    yield* mount((container) => BrowserHost.mount(Ungrouped, {}, container));
    yield* step(async () => {
      // Keyboard focus holds the first open while the pointer goes to the second.
      await userEvent.tab();
      await expect.poll(() => openPopupWith("First details")).toBe(true);
      const second = rectOf("Second");
      const both = await paintedWhile(
        () => shownPopups() > 1,
        async () => {
          await commands.movePointer(second.left + 8, second.top + second.height / 2, 3);
          // apps/web's shared popup is open, so the next shows without the hover delay.
          await expect.poll(() => openPopupWith("Second details"), { timeout: 300 }).toBe(true);
        },
      );
      expect(both).toBe(false);
      expect(openPopupWith("First details")).toBe(false);
    });
  }),
);

const RowMessage = UiSchema.TaggedEnum({
  RequestedOpenCard: { triggerId: Schema.NullOr(Schema.String) },
  RequestedCloseCard: {},
});

// The sidebar's thread row: a hover card for the whole row, and a badge with its own tooltip.
const BadgeRow = Html.component({
  name: "BadgeRow",
  model: Schema.Struct({ open: Schema.Boolean, triggerId: Schema.NullOr(Schema.String) }),
  message: RowMessage,
}).make({
  init: () => ({ open: false, triggerId: null }),
  update: {
    RequestedOpenCard: ($, { triggerId }) => $.evolve({ open: true, triggerId }),
    RequestedCloseCard: ($) => $.evolve({ open: false }),
  },
  view: (h, model) =>
    h.div.class("p-2").children(
      PreviewCard.TriggerOn(
        h.div
          .attr("id", "thread-row")
          .class("flex h-12 w-72 items-center justify-between px-2")
          .children(
            h.span.children("Thread title"),
            Tooltip.Trigger(h, {
              key: "badge",
              side: "right",
              align: "start",
              sideOffset: 0,
              variant: "glass",
              label: "Linked pull requests",
              render: (trigger) => trigger(h.button.class("h-8 px-2")).children("PR"),
            }),
          ),
        { open: model.open, popupId: "row-card", delay: 600, closeDelay: 200 },
      ),
      PreviewCard.Root(h, {
        key: "card",
        props: {
          open: model.open,
          triggerId: model.triggerId,
          id: "row-card",
          side: "right",
          align: "start",
          sideOffset: 14,
        },
        onEmit: (event) =>
          event._tag === "RequestedOpen"
            ? RowMessage.RequestedOpenCard({ triggerId: event.triggerId })
            : event._tag === "RequestedClose"
              ? RowMessage.RequestedCloseCard()
              : undefined,
        view: (previewCard) =>
          h.div
            .class("contents")
            .children(
              PreviewCard.Content(h, previewCard, { children: [h.div.children("Thread card")] }),
            ),
      }),
    ),
});

it.live("a row's hover card and its badge tooltip hand off as one shared popup", () =>
  Effect.gen(function* () {
    yield* mount((container) => BrowserHost.mount(BadgeRow, {}, container));
    yield* step(async () => {
      const cardShows = () => document.body.textContent?.includes("Thread card") === true;
      const title = rectOf("Thread title");
      await commands.movePointer(title.left + 4, title.top + title.height / 2, 1);
      // The card's 600ms open delay alone takes most of the default second.
      await expect.poll(cardShows, { timeout: 5000 }).toBe(true);
      const badge = rectOf("PR");
      const both = await paintedWhile(
        () => shownPopups() > 1,
        async () => {
          // Onto the badge: its tooltip takes the shared popup at once, and the card goes.
          await commands.movePointer(badge.left + 4, badge.top + badge.height / 2, 2);
          await expect
            .poll(() => openPopupWith("Linked pull requests"), { timeout: 300 })
            .toBe(true);
          await expect.poll(cardShows).toBe(false);
          // Back onto the row: the card comes back at once, as apps/web's hovered row does.
          await commands.movePointer(title.left + 4, title.top + title.height / 2, 2);
          await expect.poll(cardShows, { timeout: 400 }).toBe(true);
        },
      );
      expect(both).toBe(false);
      expect(openPopupWith("Linked pull requests")).toBe(false);
    });
  }),
);
