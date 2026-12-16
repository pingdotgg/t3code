import { UiSchema } from "effect/ui";
import { BrowserHost, Html } from "effect/ui/html";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { vi } from "vite-plus/test";
import { commands, page, userEvent } from "vite-plus/test/browser";

import * as Menu from "./Menu.ts";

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

/** Time stands still while `run` goes, as apps/web's tests freeze it around a pointer's trip. */
const frozen = async (run: () => Promise<void>) => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  try {
    await run();
  } finally {
    vi.useRealTimers();
  }
};

const SNOOZE = [
  { value: "snooze:1h", label: "In 1 hour" },
  { value: "snooze:tomorrow", label: "Tomorrow" },
  { value: "snooze:week", label: "Next week" },
  { value: "snooze:forever", label: "Until I reopen" },
];

const MenuMessage = UiSchema.TaggedEnum({
  ChangedSubmenu: { open: Schema.Boolean },
  Closed: {},
  Picked: { value: Schema.String },
});

// apps/web's thread context menu: Snooze opens a submenu above Rename and Delete.
const ThreadMenu = Html.component({
  name: "ThreadMenu",
  model: Schema.Struct({
    open: Schema.Boolean,
    submenu: Schema.Boolean,
    picked: Schema.NullOr(Schema.String),
  }),
  message: MenuMessage,
}).make({
  init: () => ({ open: true, submenu: false, picked: null }),
  update: {
    ChangedSubmenu: ($, { open }) => $.evolve({ submenu: open }),
    Closed: ($) => $.evolve({ open: false, submenu: false }),
    Picked: ($, { value }) => $.evolve({ picked: value, open: false, submenu: false }),
  },
  view: (h, model) =>
    h.div.class("p-10").children(
      model.picked === null ? null : h.p.children(`Picked ${model.picked}`),
      Menu.Root(h, {
        key: "menu",
        props: {
          open: model.open,
          items: [
            { value: "snooze", label: "Snooze" },
            { value: "rename", label: "Rename" },
            { value: "delete", label: "Delete" },
          ],
        },
        onEmit: Menu.events(h, {
          onClose: () => MenuMessage.Closed(),
          onPick: (value) => MenuMessage.Picked({ value }),
        }),
        view: (root) =>
          h.div.children(
            root.trigger({ element: h.button }).children("Thread actions"),
            Menu.Popup(h, root, { width: "context" }).children(
              Menu.Root(h, {
                key: "snooze",
                props: { open: model.submenu, items: SNOOZE, parentItem: "snooze" },
                onEmit: Menu.events(h, {
                  onOpen: () => MenuMessage.ChangedSubmenu({ open: true }),
                  onClose: () => MenuMessage.ChangedSubmenu({ open: false }),
                  onPick: (value) => MenuMessage.Picked({ value }),
                }),
                view: (submenu) =>
                  h.div.class("contents").children(
                    Menu.SubmenuTrigger(h, root, submenu, {
                      value: "snooze",
                      onOpen: MenuMessage.ChangedSubmenu({ open: true }),
                    }).children("Snooze", Menu.SubmenuChevron(h)),
                    Menu.Popup(h, submenu, { width: "context" })
                      .attr("aria-label", "Snooze")
                      .children(
                        SNOOZE.map((item) =>
                          Menu.Item(h, submenu, { value: item.value })
                            .key(item.value)
                            .children(item.label),
                        ),
                      ),
                  ),
              }),
              Menu.Item(h, root, { value: "rename" }).key("rename").children("Rename"),
              Menu.Item(h, root, { value: "delete", variant: "destructive" })
                .key("delete")
                .children("Delete"),
            ),
          ),
      }),
    ),
});

const rectOf = (name: string) =>
  page.getByRole("menuitem", { name, exact: true }).element().getBoundingClientRect();

/**
 * The item's box once the popup can take the pointer and its open transition is done. Until its
 * first frames the kit keeps the popup out of hit testing, and a still pointer that arrived then
 * never enters the item; mid-transition the box is still scaled.
 */
const settledRectOf = async (name: string) => {
  const item = page.getByRole("menuitem", { name, exact: true });
  await expect
    .poll(() => {
      const box = item.element().getBoundingClientRect();
      const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
      return document.getAnimations().length === 0 && item.element().contains(hit);
    })
    .toBe(true);
  return rectOf(name);
};

const submenuOpen = () => document.querySelector('[role="menu"][aria-label="Snooze"]') !== null;

it.live("keeps a context submenu open while moving diagonally across a lower sibling", () =>
  Effect.gen(function* () {
    yield* mount((container) => BrowserHost.mount(ThreadMenu, {}, container));
    yield* step(async () => {
      const snooze = await settledRectOf("Snooze");
      await commands.movePointer(snooze.left + 10, snooze.top + snooze.height / 2, 2);
      const bottom = page.getByRole("menuitem", { name: "Until I reopen" });
      await expect.element(bottom).toBeVisible();
      const deleteRect = rectOf("Delete");
      const bottomRect = bottom.element().getBoundingClientRect();
      await commands.movePointer(snooze.left + snooze.width * 0.6, snooze.bottom - 1, 1);
      await frozen(async () => {
        // Down onto Delete near its far edge, then on into the submenu's last option.
        await commands.movePointer(snooze.right - 6, deleteRect.top + deleteRect.height / 2, 2);
        expect(submenuOpen()).toBe(true);
        expect(document.activeElement?.textContent).not.toBe("Delete");
        vi.advanceTimersByTime(15);
        await commands.movePointer(bottomRect.left + 8, bottomRect.top + bottomRect.height / 2, 3);
      });
      await bottom.click();
      await expect.element(page.getByText("Picked snooze:forever")).toBeVisible();
    });
  }),
);

it.live("keyboard navigation during a submenu trip keeps the submenu and the trigger", () =>
  Effect.gen(function* () {
    yield* mount((container) => BrowserHost.mount(ThreadMenu, {}, container));
    yield* step(async () => {
      const snooze = await settledRectOf("Snooze");
      await commands.movePointer(snooze.left + 10, snooze.top + snooze.height / 2, 2);
      await expect.element(page.getByRole("menuitem", { name: "Until I reopen" })).toBeVisible();
      const deleteRect = rectOf("Delete");
      await commands.movePointer(snooze.left + snooze.width * 0.6, snooze.bottom - 1, 1);
      await frozen(async () => {
        await commands.movePointer(snooze.right - 6, deleteRect.top + deleteRect.height / 2, 2);
        await userEvent.keyboard("{Home}");
        vi.advanceTimersByTime(60);
      });
      expect(submenuOpen()).toBe(true);
      expect(document.activeElement?.textContent).toContain("Snooze");
    });
  }),
);

it.live("a pointer that stops on a sibling during a submenu trip closes the submenu for it", () =>
  Effect.gen(function* () {
    yield* mount((container) => BrowserHost.mount(ThreadMenu, {}, container));
    yield* step(async () => {
      const snooze = await settledRectOf("Snooze");
      await commands.movePointer(snooze.left + 10, snooze.top + snooze.height / 2, 2);
      await expect.element(page.getByRole("menuitem", { name: "Until I reopen" })).toBeVisible();
      const deleteRect = rectOf("Delete");
      await commands.movePointer(snooze.left + snooze.width * 0.6, snooze.bottom - 1, 1);
      await frozen(async () => {
        await commands.movePointer(snooze.right - 6, deleteRect.top + deleteRect.height / 2, 2);
        expect(submenuOpen()).toBe(true);
        // apps/web's polygon closes 40ms after the pointer comes to rest inside it.
        vi.advanceTimersByTime(60);
      });
      await expect.poll(submenuOpen).toBe(false);
      await expect
        .element(page.getByRole("menuitem", { name: "Delete" }))
        .toHaveAttribute("data-highlighted");
    });
  }),
);
