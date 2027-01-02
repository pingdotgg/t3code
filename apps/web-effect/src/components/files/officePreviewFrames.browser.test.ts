import * as BrowserHost from "effect/ui/html/BrowserHost";
import * as Html from "effect/ui/html/Html";
import { it as effectIt } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { MountNotebookOutputFrame, sanitizeDocumentHtml } from "./officePreviewFrames.ts";

it("a notebook output styled display:none stays hidden, its other styles dropped, as apps/web (#65115)", () => {
  const html = sanitizeDocumentHtml(
    `<div hidden>Parameters</div><div style="display:none">xarray.Dataset</div><p style="color:red">After</p>`,
  );
  const doc = new DOMParser().parseFromString(html, "text/html");
  expect([...doc.querySelectorAll("[hidden]")].map((element) => element.textContent)).toEqual([
    "Parameters",
    "xarray.Dataset",
  ]);
  expect(doc.querySelector("[style]")).toBeNull();
});

const Theme = Schema.Literals(["dark", "light"]);

/** One cell's HTML output in the app's theme, which a button flips. */
const OutputHost = Html.component({
  name: "NotebookOutputHost",
  props: Schema.Struct({}),
  model: Theme,
  message: Theme,
}).make({
  init: () => "light" as const,
  update: ($, theme) => $.set(theme),
  view: (h, theme) =>
    h.div.children(
      h.button.on("click", theme === "light" ? "dark" : "light").children("Flip theme"),
      h.iframe.onMount(
        MountNotebookOutputFrame({ html: "<p>Output</p>", title: "Cell 1 HTML output", theme }),
      ),
    ),
});

effectIt.live("a notebook's HTML output follows the app's theme while it shows, as apps/web", () =>
  Effect.gen(function* () {
    const container = yield* Effect.acquireRelease(
      Effect.sync(() => document.body.appendChild(document.createElement("div"))),
      (container) => Effect.sync(() => container.remove()),
    );
    yield* Layer.build(BrowserHost.mount(OutputHost, {}, container));
    const scheme = () => {
      const root = container.querySelector("iframe")?.contentDocument?.documentElement;
      return root === undefined ? null : getComputedStyle(root).colorScheme;
    };
    yield* Effect.promise(() => expect.poll(scheme).toBe("light"));
    yield* Effect.promise(() => page.getByRole("button", { name: "Flip theme" }).click());
    yield* Effect.promise(() => expect.poll(scheme).toBe("dark"));
  }).pipe(Effect.scoped),
);
