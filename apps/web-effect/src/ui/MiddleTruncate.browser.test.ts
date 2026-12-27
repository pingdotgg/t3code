import * as UiSchema from "effect/ui/UiSchema";
import * as BrowserHost from "effect/ui/html/BrowserHost";
import * as Html from "effect/ui/html/Html";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { expect as expectBrowser } from "vite-plus/test";

import { MiddleTruncate } from "./MiddleTruncate.ts";

const LABEL = "feature/a-rather-long-branch-name-that-overflows";

const Host = Html.component({
  name: "MiddleTruncateHost",
  model: Schema.Struct({}),
  message: UiSchema.TaggedEnum({ Noop: {} }),
}).make({
  init: () => ({}),
  update: { Noop: ($) => $.model },
  view: (h) => h.div.class("flex font-mono text-[16px]").children(MiddleTruncate(h, LABEL)),
});

const mountHost = (width: string, transform = "") =>
  Effect.gen(function* () {
    const container = yield* Effect.acquireRelease(
      Effect.sync(() => {
        const element = document.body.appendChild(document.createElement("div"));
        element.style.width = width;
        element.style.transform = transform;
        element.style.transformOrigin = "0 0";
        return element;
      }),
      (element) => Effect.sync(() => element.remove()),
    );
    yield* Layer.build(BrowserHost.mount(Host, {}, container));
    const head = yield* Effect.promise(async () => {
      await expectBrowser.poll(() => container.querySelector(".peer")).not.toBe(null);
      const element = container.querySelector<HTMLElement>(".peer");
      if (element === null) throw new Error("no head");
      return element;
    });
    return { container, head };
  });

it.live("middle-truncated labels expand again once the full text fits, as apps/web (#52643)", () =>
  Effect.gen(function* () {
    const { container, head } = yield* mountHost("120px");
    yield* Effect.promise(() =>
      expectBrowser.poll(() => head.hasAttribute("data-overflow")).toBe(true),
    );
    // Just wide enough for the whole label, but not for the label plus the tail's ellipsis.
    const range = document.createRange();
    range.selectNodeContents(head.nextElementSibling ?? head);
    const fullWidth = head.scrollWidth + range.getBoundingClientRect().width;
    container.style.width = `${Math.ceil(fullWidth) + 1}px`;
    yield* Effect.promise(() =>
      expectBrowser.poll(() => head.hasAttribute("data-overflow")).toBe(false),
    );
    expect(head.style.clipPath).toBe("");
  }),
);

it.live(
  "a shortened name in a scaled popup is clipped by layout pixels, as apps/web (#53168)",
  () =>
    Effect.gen(function* () {
      const plain = yield* mountHost("150px");
      const scaled = yield* mountHost("150px", "scale(0.5)");
      const translate = (head: HTMLElement) =>
        head.nextElementSibling instanceof HTMLElement
          ? head.nextElementSibling.style.translate
          : "";
      yield* Effect.promise(() => expectBrowser.poll(() => translate(plain.head)).not.toBe(""));
      yield* Effect.promise(() =>
        expectBrowser.poll(() => translate(scaled.head)).toBe(translate(plain.head)),
      );
    }),
);

it.live("a copied middle-truncated value has no line break in it, as apps/web (#56942)", () =>
  Effect.gen(function* () {
    const { container } = yield* mountHost("1000px");
    const box = container.querySelector(`[title="${LABEL}"]`);
    if (box === null) throw new Error("no label");
    const range = document.createRange();
    range.selectNodeContents(box);
    const selection = document.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
    const event = new ClipboardEvent("copy", {
      bubbles: true,
      cancelable: true,
      clipboardData: new DataTransfer(),
    });
    container.querySelector(".peer")?.dispatchEvent(event);
    selection?.removeAllRanges();
    expect(event.clipboardData?.getData("text/plain")).toBe(LABEL);
  }),
);

const NARROW = `${"i".repeat(60)}-the-same-tail`;
const WIDE = `${"W".repeat(60)}-the-same-tail`;

/** A label that a button swaps for another one too long for its box. */
const RenamedHost = Html.component({
  name: "MiddleTruncateRenamedHost",
  props: Schema.Struct({ label: Schema.String }),
  model: Schema.String,
  message: Schema.String,
}).make({
  init: ({ props }) => props.label,
  update: ($, label) => $.set(label),
  view: (h, label) =>
    h.div.children(
      h.button.on("click", WIDE).children("Rename"),
      h.div
        .style({ display: "flex", fontFamily: "sans-serif", fontSize: "16px" })
        .children(MiddleTruncate(h, label)),
    ),
});

const mountRenamed = (label: string) =>
  Effect.gen(function* () {
    const container = yield* Effect.acquireRelease(
      Effect.sync(() => {
        const element = document.body.appendChild(document.createElement("div"));
        element.style.width = "150px";
        return element;
      }),
      (element) => Effect.sync(() => element.remove()),
    );
    yield* Layer.build(BrowserHost.mount(RenamedHost, { label }, container));
    const clip = () => container.querySelector<HTMLElement>(".peer")?.style.clipPath ?? null;
    yield* Effect.promise(() => expectBrowser.poll(clip).not.toBe(null));
    return { container, clip };
  });

it.live("a new label too long for the same box is fitted again, as apps/web", () =>
  Effect.gen(function* () {
    const fresh = yield* mountRenamed(WIDE);
    const renamed = yield* mountRenamed(NARROW);
    yield* Effect.promise(() => expectBrowser.poll(fresh.clip).not.toBe(""));
    yield* Effect.promise(() => expectBrowser.poll(renamed.clip).not.toBe(fresh.clip()));
    // Past the frame where its observer reports the box's first size.
    yield* Effect.promise(
      () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
    );
    renamed.container.querySelector("button")!.click();
    yield* Effect.promise(() => expectBrowser.poll(renamed.clip).toBe(fresh.clip()));
  }),
);
