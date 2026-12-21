import { Command, Component, UiSchema } from "effect/ui";
import { Html, HtmlServer } from "effect/ui/html";
import { HtmlLocator, HtmlPlay, TestGlobalEvents } from "effect/ui/html/testing";
import { Locator, TestHost } from "effect/ui/testing";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { TestClock } from "effect/testing";

import {
  Button,
  Collapsible,
  Combobox,
  CopyButton,
  Dialog,
  ListRow,
  Menu,
  Popover,
  SegmentedControl,
  Select,
  Settings,
  Sheet,
  Switch,
  Tabs,
  TabStrip,
  Toast,
  Tooltip,
  PlainButton,
} from "./ui/index.ts";
import { Confirmations, ConfirmationsRelay } from "./ui/Confirmations.ts";
import { I18n } from "./i18n/I18n.ts";

const actions = [
  { value: "rename", label: "Rename" },
  { value: "delete", label: "Delete" },
];
const themes = [
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
];

const Msg = UiSchema.TaggedEnum({
  OpenedMenu: {},
  ClosedMenu: {},
  PickedAction: { value: Schema.String },
  OpenedPopover: {},
  ClosedPopover: {},
  PressedOpenDialog: {},
  ClosedDialog: {},
  ToggledNotify: { checked: Schema.Boolean },
  OpenedSelect: {},
  ClosedSelect: {},
  PickedTheme: { value: Schema.String },
  SelectedTab: { value: Schema.String },
});

const Showcase = Html.component({
  name: "Showcase",
  model: Schema.Struct({
    menu: Schema.Boolean,
    picked: Schema.String,
    popover: Schema.Boolean,
    dialog: Schema.Boolean,
    notify: Schema.Boolean,
    select: Schema.Boolean,
    theme: Schema.String,
    tab: Schema.String,
  }),
  message: Msg,
}).make({
  init: () => ({
    menu: false,
    picked: "none",
    popover: false,
    dialog: false,
    notify: false,
    select: false,
    theme: "light",
    tab: "general",
  }),
  update: {
    OpenedMenu: ($) => $.evolve({ menu: true }),
    ClosedMenu: ($) => $.evolve({ menu: false }),
    PickedAction: ($, { value }) => $.evolve({ picked: value }),
    OpenedPopover: ($) => $.evolve({ popover: true }),
    ClosedPopover: ($) => $.evolve({ popover: false }),
    PressedOpenDialog: ($) => $.evolve({ dialog: true }),
    ClosedDialog: ($) => $.evolve({ dialog: false }),
    ToggledNotify: ($, { checked }) => $.evolve({ notify: checked }),
    OpenedSelect: ($) => $.evolve({ select: true }),
    ClosedSelect: ($) => $.evolve({ select: false }),
    PickedTheme: ($, { value }) => $.evolve({ theme: value }),
    SelectedTab: ($, { value }) => $.evolve({ tab: value }),
  },
  view: (h, model) =>
    h.div(
      h.p.children(`Picked ${model.picked}`),
      Menu.Root(h, {
        props: { open: model.menu, items: actions },
        onEmit: Menu.events(h, {
          onOpen: () => Msg.OpenedMenu(),
          onClose: () => Msg.ClosedMenu(),
          onPick: (value) => Msg.PickedAction({ value }),
        }),
        view: (menu) =>
          h.div(
            Button(h, {
              variant: "outline",
              element: menu.trigger({ element: h.button }),
            }).children("Actions"),
            Menu.Popup(h, menu).children(
              Menu.Item(h, menu, { value: "rename" }).children("Rename"),
              Menu.Separator(h, menu),
              Menu.Item(h, menu, { value: "delete", variant: "destructive" }).children("Delete"),
            ),
          ),
      }),
      Popover.Root(h, {
        props: { open: model.popover },
        onEmit: Popover.events(h, {
          onOpen: () => Msg.OpenedPopover(),
          onClose: () => Msg.ClosedPopover(),
        }),
        view: (popover) =>
          h.div(
            Button(h, { element: popover.trigger({ element: h.button }) }).children("Details"),
            Popover.Content(h, popover, {
              children: [Popover.Title(h, popover).children("Popover details")],
            }),
          ),
      }),
      Button(h, { onPress: Msg.PressedOpenDialog() }).children("Open dialog"),
      Dialog.Root(h, {
        props: { open: model.dialog },
        onEmit: Dialog.events(h, { onClose: () => Msg.ClosedDialog() }),
        view: (dialog) =>
          Dialog.Content(h, dialog, {
            size: "sm",
            children: [
              Dialog.Header(h).children(Dialog.Title(h, dialog).children("Dialog title")),
              Dialog.Footer(h).children(
                Button(h, { variant: "outline", onPress: Msg.ClosedDialog() }).children("Cancel"),
              ),
            ],
          }),
      }),
      Switch(h, {
        checked: model.notify,
        label: "Notifications",
        onCheckedChange: (checked) => Msg.ToggledNotify({ checked }),
      }),
      Select.Root(h, {
        props: { open: model.select, value: model.theme, items: themes },
        onEmit: Select.events(h, {
          onOpen: () => Msg.OpenedSelect(),
          onClose: () => Msg.ClosedSelect(),
          onPick: (value) => Msg.PickedTheme({ value }),
        }),
        view: (select) =>
          h.div(
            Select.Trigger(h, select).attr("aria-label", "Theme"),
            Select.Content(h, select, {
              children: themes.map((theme) => Select.Item(h, select, theme)),
            }),
          ),
      }),
      Tabs.Root(h, {
        props: { value: model.tab, tabs: [{ value: "general" }, { value: "advanced" }] },
        onEmit: ({ value }) => Msg.SelectedTab({ value }),
        view: (tabs) =>
          tabs
            .root(h.div)
            .children(
              Tabs.List(h, tabs).children(
                Tabs.Tab(h, tabs, { value: "general" }).children("General"),
                Tabs.Tab(h, tabs, { value: "advanced" }).children("Advanced"),
              ),
              Tabs.Panel(h, tabs, { value: "general" })?.children("General panel") ?? null,
              Tabs.Panel(h, tabs, { value: "advanced" })?.children("Advanced panel") ?? null,
            ),
      }),
    ),
});

const testLayer = Layer.mergeAll(TestGlobalEvents.layer).pipe(Layer.provideMerge(TestHost.layer()));

it.effect("draws the kit primitives with the T3 look and keeps their behavior", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(Showcase, {});

    yield* play.click(HtmlLocator.role("button", { name: "Actions" }));
    yield* play.click(HtmlLocator.role("menuitem", { name: "Delete" }));
    yield* play.expect(Locator.text("Picked delete")).toExist();

    yield* play.click(HtmlLocator.role("button", { name: "Details" }));
    yield* play.expect(Locator.text("Popover details")).toExist();

    yield* play.click(HtmlLocator.role("button", { name: "Open dialog" }));
    yield* play.expect(Locator.text("Dialog title")).toExist();
    yield* play.click(Locator.text("Cancel"));
    yield* play.expect(Locator.text("Dialog title")).toBeAbsent();

    yield* play.click(HtmlLocator.role("switch", { name: "Notifications" }));
    yield* play
      .expect(HtmlLocator.role("switch", { name: "Notifications", checked: true }))
      .toExist();

    yield* play.click(HtmlLocator.role("combobox", { name: "Theme" }));
    yield* play.click(HtmlLocator.role("option", { name: "Dark" }));
    yield* play.expect(HtmlLocator.role("combobox", { name: "Theme" })).toHaveText("Dark");

    yield* play.click(HtmlLocator.role("tab", { name: "Advanced" }));
    yield* play.expect(Locator.text("Advanced panel")).toExist();
  }).pipe(Effect.provide(testLayer)),
);

const fruits = [
  { value: "apple", label: "Apple" },
  { value: "grape", label: "Grape" },
];

const PosterMsg = UiSchema.TaggedEnum({ PressedSave: {} });
const Poster = Html.component({ name: "Poster", model: Schema.Null, message: PosterMsg }).make({
  init: () => null,
  update: {
    PressedSave: ($) =>
      $.send(Toast.Owner, Toast.add({ id: "saved", title: "Saved settings", variant: "success" })),
  },
  view: (h) => Button(h, { onPress: PosterMsg.PressedSave() }).children("Save"),
});

const Wave2Msg = UiSchema.TaggedEnum({
  PickedRange: { value: Schema.String },
  ToggledSection: { open: Schema.Boolean },
  OpenedSheet: {},
  ClosedSheet: {},
  OpenedCombo: {},
  ClosedCombo: {},
  PickedFruit: { value: Schema.NullOr(Schema.String) },
  TypedFruit: { text: Schema.String },
  PressedRow: {},
});

const Wave2 = Html.component({
  name: "Wave2",
  model: Schema.Struct({
    range: Schema.String,
    section: Schema.Boolean,
    sheet: Schema.Boolean,
    combo: Schema.Boolean,
    fruit: Schema.NullOr(Schema.String),
    text: Schema.String,
    rowPresses: Schema.Number,
  }),
  message: Wave2Msg,
}).make({
  init: () => ({
    range: "7d",
    section: false,
    sheet: false,
    combo: false,
    fruit: null,
    text: "",
    rowPresses: 0,
  }),
  update: {
    PickedRange: ($, { value }) => $.evolve({ range: value }),
    ToggledSection: ($, { open }) => $.evolve({ section: open }),
    OpenedSheet: ($) => $.evolve({ sheet: true }),
    ClosedSheet: ($) => $.evolve({ sheet: false }),
    OpenedCombo: ($) => $.evolve({ combo: true }),
    ClosedCombo: ($) => $.evolve({ combo: false }),
    PickedFruit: ($, { value }) => $.evolve({ fruit: value }),
    TypedFruit: ($, { text }) => $.evolve({ text }),
    PressedRow: ($) => $.evolve({ rowPresses: (n) => n + 1 }),
  },
  view: (h, model) =>
    Toast.Provider(h, {
      children: [
        h.p.children(
          `Range ${model.range} fruit ${model.fruit ?? "none"} rows ${model.rowPresses}`,
        ),
        Poster(h, {}),
        SegmentedControl(h, {
          label: "Range",
          value: model.range,
          options: [
            { value: "7d", label: "7 days" },
            { value: "30d", label: "30 days" },
          ],
          onChange: (value) => Wave2Msg.PickedRange({ value }),
        }),
        Collapsible.Root(h, {
          props: { open: model.section },
          onEmit: Collapsible.events(h, { onToggle: (open) => Wave2Msg.ToggledSection({ open }) }),
          view: (collapsible) =>
            h.div(
              Collapsible.SectionHeader(h, collapsible, { title: "Archived", count: 3 }),
              Collapsible.Panel(h, collapsible)?.children("Archived rows") ?? null,
            ),
        }),
        ListRow(h, {
          title: "Port the sidebar",
          meta: "2h",
          onPress: Wave2Msg.PressedRow(),
          label: "Open Port the sidebar",
        }),
        Combobox.Root(h, {
          props: { open: model.combo, value: model.fruit, inputValue: model.text, items: fruits },
          onEmit: Combobox.events(h, {
            onOpen: () => Wave2Msg.OpenedCombo(),
            onClose: () => Wave2Msg.ClosedCombo(),
            onPick: (value) => Wave2Msg.PickedFruit({ value }),
            onInputValue: (text) => Wave2Msg.TypedFruit({ text }),
          }),
          view: (combobox) =>
            h.div(
              Combobox.Input(h, combobox, { label: "Fruit" }),
              Combobox.Content(h, combobox, {
                children: combobox.items.map((item) => Combobox.Item(h, combobox, item)),
              }),
            ),
        }),
        Button(h, { onPress: Wave2Msg.OpenedSheet() }).children("Open sheet"),
        Sheet.Root(h, {
          props: { open: model.sheet, swipeDirection: Sheet.swipeDirection("right") },
          onEmit: Sheet.events(h, { onClose: () => Wave2Msg.ClosedSheet() }),
          view: (drawer) =>
            Sheet.Content(h, drawer, {
              side: "right",
              children: [
                Sheet.Header(h).children(Sheet.Title(h, drawer).children("Sheet title")),
                Sheet.Footer(h).children(
                  Button(h, { variant: "outline", onPress: Wave2Msg.ClosedSheet() }).children(
                    "Done",
                  ),
                ),
              ],
            }),
        }),
      ],
    }),
});

it.effect("covers the wave-two primitives: toasts, segments, folds, rows, combobox, sheet", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(Wave2, {});

    yield* play.click(HtmlLocator.role("button", { name: "Save" }));
    yield* play.expect(Locator.text("Saved settings")).toExist();

    yield* play.click(HtmlLocator.role("button", { name: "30 days" }));
    yield* play.click(HtmlLocator.role("button", { name: "Open Port the sidebar" }));
    yield* play.type(HtmlLocator.label("Fruit"), "gra");
    yield* play.click(HtmlLocator.role("option", { name: "Grape" }));
    yield* play.expect(Locator.text("Range 30d fruit grape rows 1")).toExist();

    yield* play.click(HtmlLocator.role("button", { name: /Archived/ }));
    yield* play.expect(Locator.text("Archived rows")).toExist();

    yield* play.click(HtmlLocator.role("button", { name: "Open sheet" }));
    yield* play.expect(Locator.text("Sheet title")).toExist();
    yield* play.click(Locator.text("Done"));
    yield* play.expect(Locator.text("Sheet title")).toBeAbsent();
  }).pipe(Effect.provide(testLayer)),
);

const Wave3Msg = UiSchema.TaggedEnum({
  SelectedStripTab: { id: Schema.String },
  ClosedStripTab: { id: Schema.String },
  ReorderedStripTab: { id: Schema.String, to: Schema.Number },
  PressedDelete: {},
  AnsweredDelete: { ok: Schema.Boolean },
});

// A question asked from outside an update, answered through the app's relay.
class AskDelete extends Command.Service<AskDelete>()("ui.play/AskDelete", {
  args: {},
  success: Wave3Msg,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const confirmations = yield* Confirmations;
      return () =>
        confirmations
          .ask({ title: "Delete thread?", destructive: true, confirmLabel: "Yes, remove" })
          .pipe(Effect.map((ok) => Wave3Msg.AnsweredDelete({ ok })));
    }),
  );
}

const Wave3 = Html.component({
  name: "Wave3",
  model: Schema.Struct({
    order: Schema.Array(Schema.String),
    active: Schema.String,
    answer: Schema.String,
  }),
  message: Wave3Msg,
})
  .make({
    init: () => ({ order: ["a", "b", "c"], active: "a", answer: "none" }),
    update: {
      SelectedStripTab: ($, { id }) => $.evolve({ active: id }),
      ClosedStripTab: ($, { id }) =>
        $.evolve({ order: (order) => order.filter((tab) => tab !== id) }),
      ReorderedStripTab: ($, { id, to }) =>
        $.evolve({
          order: (order) => {
            const rest = order.filter((tab) => tab !== id);
            return [...rest.slice(0, to), id, ...rest.slice(to)];
          },
        }),
      PressedDelete: ($) => $.run(AskDelete.make({})),
      AnsweredDelete: ($, { ok }) => $.evolve({ answer: ok ? "yes" : "no" }),
    },
    view: (h, model) =>
      I18n(h, {
        props: {},
        view: () =>
          h.div(
            h.p.children(
              `Order ${model.order.join("")} active ${model.active} answer ${model.answer}`,
            ),
            TabStrip(h, {
              label: "Terminals",
              tabs: model.order.map((id) => ({ id, title: `Tab ${id}`, closable: true })),
              activeId: model.active,
              onSelect: (id) => Wave3Msg.SelectedStripTab({ id }),
              onClose: (id) => Wave3Msg.ClosedStripTab({ id }),
              onReorder: (id, to) => Wave3Msg.ReorderedStripTab({ id, to }),
            }),
            CopyButton(h, { text: "npx t3", label: "Copy command" }),
            Button(h, { onPress: Wave3Msg.PressedDelete() }).children("Delete it"),
            ConfirmationsRelay(h, {}),
          ),
      }),
  })
  .pipe(Component.provide(AskDelete.layer.pipe(Layer.provideMerge(Confirmations.layer))));

it.effect("covers tab strips, copy buttons and confirm prompts", () =>
  Effect.gen(function* () {
    const copied: Array<string> = [];
    Object.defineProperty(globalThis.navigator, "clipboard", {
      configurable: true,
      value: { writeText: (text: string) => (copied.push(text), Promise.resolve()) },
    });
    const play = yield* HtmlPlay.make(Wave3, {});

    yield* play.click(HtmlLocator.role("tab", { name: "Tab b" }));
    yield* play.keydown(HtmlLocator.role("tab", { name: "Tab b" }), "ArrowRight", {
      alt: true,
      shift: true,
    });
    yield* play.click(HtmlLocator.role("button", { name: "Close Tab c" }));
    yield* play.expect(Locator.text("Order ab active b answer none")).toExist();

    yield* play.click(HtmlLocator.role("button", { name: "Copy command" }));
    yield* play.expect(Locator.text("Copied")).toExist();
    assert.deepStrictEqual(copied, ["npx t3"]);
    yield* TestClock.adjust("2 seconds");
    yield* play.expect(Locator.text("Copied")).toBeAbsent();

    yield* play.click(HtmlLocator.role("button", { name: "Delete it" }));
    yield* play.expect(Locator.text("Delete thread?")).toExist();
    yield* play.click(Locator.text("Yes, remove"));
    yield* play.expect(Locator.text("Order ab active b answer yes")).toExist();

    yield* play.click(HtmlLocator.role("button", { name: "Delete it" }));
    yield* play.click(HtmlLocator.role("button", { name: "Cancel" }));
    yield* play.expect(Locator.text("Order ab active b answer no")).toExist();
  }).pipe(Effect.provide(testLayer)),
);

const TriggerClasses = Html.component({
  name: "TriggerClasses",
  model: Schema.Null,
  message: Wave3Msg,
}).make({
  init: () => null,
  update: {
    SelectedStripTab: ($) => $.model,
    ClosedStripTab: ($) => $.model,
    ReorderedStripTab: ($) => $.model,
    PressedDelete: ($) => $.model,
    AnsweredDelete: ($) => $.model,
  },
  view: (h) =>
    Menu.Root(h, {
      props: { open: false, items: actions },
      view: (menu) =>
        Button(h, {
          variant: "outline",
          element: menu.trigger({ element: h.button }).class("caller-before"),
        })
          .class("caller-after")
          .children("Actions"),
    }),
});

it.effect("keeps a kit part's classes when a Button is stacked on it", () =>
  Effect.gen(function* () {
    const { html } = yield* HtmlServer.renderToHtml(TriggerClasses, {});
    const classes = /<button[^>]*class="([^"]*)"/.exec(html)?.[1] ?? "";
    for (const expected of ["border-input", "caller-before", "caller-after"]) {
      assert.include(classes.split(" "), expected);
    }
  }),
);

const MixedSwitch = Html.component({
  name: "MixedSwitch",
  model: Schema.Null,
  message: Schema.Never,
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) => Switch(h, { checked: false, mixed: true, label: "Writer model" }),
});

it.effect("a mixed switch reports aria-checked mixed, as apps/web (#53845)", () =>
  Effect.gen(function* () {
    const { html } = yield* HtmlServer.renderToHtml(MixedSwitch, {});
    const root = /<button[^>]*role="switch"[^>]*>/.exec(html)?.[0] ?? "";
    assert.include(root, 'aria-checked="mixed"');
    assert.include(root, "data-mixed");
  }),
);

const SubMsg = UiSchema.TaggedEnum({
  OpenedRoot: {},
  ClosedRoot: {},
  OpenedShare: {},
  ClosedShare: {},
  PickedTarget: { value: Schema.String },
});

const Submenus = Html.component({
  name: "Submenus",
  model: Schema.Struct({ root: Schema.Boolean, share: Schema.Boolean, picked: Schema.String }),
  message: SubMsg,
}).make({
  init: () => ({ root: false, share: false, picked: "none" }),
  update: {
    OpenedRoot: ($) => $.evolve({ root: true }),
    ClosedRoot: ($) => $.evolve({ root: false, share: false }),
    OpenedShare: ($) => $.evolve({ share: true }),
    ClosedShare: ($) => $.evolve({ share: false }),
    PickedTarget: ($, { value }) => $.evolve({ picked: value }),
  },
  view: (h, model) =>
    h.div(
      h.p.children(`Picked ${model.picked}`),
      Menu.Root(h, {
        props: { open: model.root, items: [{ value: "share", label: "Share" }] },
        onEmit: Menu.events(h, {
          onOpen: () => SubMsg.OpenedRoot(),
          onClose: () => SubMsg.ClosedRoot(),
        }),
        view: (menu) =>
          h.div(
            Button(h, { element: menu.trigger({ element: h.button }) }).children("Edit"),
            Menu.Popup(h, menu).children(
              Menu.Root(h, {
                props: {
                  open: model.share,
                  items: [{ value: "email", label: "Email" }],
                  parentItem: "share",
                },
                onEmit: Menu.events(h, {
                  onOpen: () => SubMsg.OpenedShare(),
                  onClose: () => SubMsg.ClosedShare(),
                  onPick: (value) => SubMsg.PickedTarget({ value }),
                }),
                view: (share) =>
                  h.div(
                    Menu.SubmenuTrigger(h, menu, share, {
                      value: "share",
                      onOpen: SubMsg.OpenedShare(),
                    }).children("Share"),
                    Menu.Popup(h, share).children(
                      Menu.Item(h, share, { value: "email" }).children("Email"),
                    ),
                  ),
              }),
            ),
          ),
      }),
    ),
});

it.effect("opens a submenu when its trigger row is clicked", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(Submenus, {});
    yield* play.click(HtmlLocator.role("button", { name: "Edit" }));
    yield* play.click(HtmlLocator.role("menuitem", { name: "Share" }));
    yield* play.click(HtmlLocator.role("menuitem", { name: "Email" }));
    yield* play.expect(Locator.text("Picked email")).toExist();
  }).pipe(Effect.provide(testLayer)),
);

const TipMsg = UiSchema.TaggedEnum({ PressedRow: {} });

const Tips = Html.component({ name: "Tips", model: Schema.Null, message: TipMsg }).make({
  init: () => null,
  update: { PressedRow: ($) => $.model },
  view: (h) =>
    Tooltip.Provider(h, {
      props: {},
      view: () =>
        h.div(
          Tooltip.Trigger(h, {
            key: "save",
            label: "Save tip",
            render: (trigger) => Button(h, { element: trigger(h.button) }).children("Save"),
          }),
          Tooltip.Trigger(h, {
            key: "locked",
            label: "Locked tip",
            render: (trigger) =>
              Button(h, {
                disabled: true,
                focusableWhenDisabled: true,
                element: trigger(h.button.attr("data-testid", "locked")),
              }).children("Locked"),
          }),
          Tooltip.Trigger(h, {
            key: "docs",
            label: "Docs tip",
            render: (trigger) => trigger(h.a.attr("href", "#docs")).children("Docs"),
          }),
          Tooltip.Trigger(h, {
            key: "row",
            label: "Row tip",
            render: (trigger) =>
              PlainButton(h, { onPress: TipMsg.PressedRow(), element: trigger(h.button) }).children(
                "Row",
              ),
          }),
        ),
    }),
});

it.effect("tooltips open on buttons, disabled buttons and links, keyed beside each other", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(Tips, {});
    yield* play.expect(Locator.text("Row")).toExist();
    yield* play.expect(Locator.text("Save tip")).toBeAbsent();

    // A trigger that appears under a resting pointer waits for the pointer to move, as apps/web.
    yield* play.fire(HtmlLocator.role("button", { name: "Save" }), "pointerenter");
    yield* TestClock.adjust("1 second");
    yield* play.expect(Locator.text("Save tip")).toBeAbsent();
    yield* play.fire(HtmlLocator.role("button", { name: "Save" }), "pointermove");
    yield* TestClock.adjust("600 millis");
    yield* play.expect(Locator.text("Save tip")).toExist();

    // A disabled button keeps its pointer events, and inside the provider a neighbour opens at
    // once while another tooltip shows.
    yield* play.fire(Locator.testId("locked"), "pointerenter");
    yield* play.fire(Locator.testId("locked"), "pointermove");
    yield* play.expect(Locator.text("Locked tip")).toExist();

    yield* play.fire(HtmlLocator.role("link", { name: "Docs" }), "pointerenter");
    yield* play.fire(HtmlLocator.role("link", { name: "Docs" }), "pointermove");
    yield* TestClock.adjust("600 millis");
    yield* play.expect(Locator.text("Docs tip")).toExist();
  }).pipe(Effect.provide(testLayer)),
);

const FoldMsg = UiSchema.TaggedEnum({ ToggledFold: { fold: Schema.String } });

const Folds = Html.component({
  name: "Folds",
  model: Schema.Struct({ open: Schema.Array(Schema.String) }),
  message: FoldMsg,
}).make({
  init: () => ({ open: [] }),
  update: {
    ToggledFold: ($, { fold }) =>
      $.evolve({
        open: (open) => (open.includes(fold) ? open.filter((f) => f !== fold) : [...open, fold]),
      }),
  },
  view: (h, model) =>
    h.div(
      Settings.AdvancedFold(h, {
        open: model.open.includes("creation"),
        label: "Creation",
        onToggle: FoldMsg.ToggledFold({ fold: "creation" }),
        children: [h.p.children("Creation body")],
      }),
      Settings.AdvancedFold(h, {
        open: model.open.includes("cleanup"),
        label: "Cleanup",
        onToggle: FoldMsg.ToggledFold({ fold: "cleanup" }),
        children: [h.p.children("Cleanup body")],
      }),
    ),
});

it.effect("advanced folds open and close on their own, side by side without keys", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(Folds, {});
    const creation = HtmlLocator.role("button", { name: "Creation" });
    yield* play.expect(Locator.text("Creation body")).toBeAbsent();
    yield* play.expect(creation).toHaveAttributes({ "aria-expanded": "false" });

    yield* play.click(creation);
    yield* play.expect(Locator.text("Creation body")).toExist();
    yield* play.expect(Locator.text("Cleanup body")).toBeAbsent();
    yield* play
      .expect(creation)
      .toHaveAttributes({ "aria-expanded": "true", "data-panel-open": "" });

    yield* play.click(creation);
    yield* play.expect(Locator.text("Creation body")).toBeAbsent();
  }).pipe(Effect.provide(testLayer)),
);
