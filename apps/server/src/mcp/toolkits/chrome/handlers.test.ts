import { describe, expect, it } from "@effect/vitest";
import { ChromeActInputStrict, type ChromePageRead } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import { CHANGES_HEADER, makeTreeBaselines } from "../../TreeBaselines.ts";
import { type ChromeChatLink, normalizeChromeUrl, owningChat, viewPage } from "./handlers.ts";

describe("normalizeChromeUrl", () => {
  it("adds the scheme agents leave out", () => {
    expect(normalizeChromeUrl("example.com/a")).toBe("https://example.com/a");
    expect(normalizeChromeUrl("localhost:5173")).toBe("http://localhost:5173/");
    expect(normalizeChromeUrl("127.0.0.1:3000/x")).toBe("http://127.0.0.1:3000/x");
  });

  it("refuses every scheme but http(s)", () => {
    for (const url of [
      "javascript:alert(1)",
      "file:///etc/passwd",
      "chrome://settings",
      "data:text/html,hi",
    ]) {
      expect(normalizeChromeUrl(url)).toBeUndefined();
    }
  });
});

describe("ChromeActInputStrict", () => {
  const decode = Schema.decodeUnknownExit(ChromeActInputStrict);
  const accepts = (...actions: ReadonlyArray<object>) => Exit.isSuccess(decode({ actions }));

  it("runs a batch and checks each action", () => {
    expect(
      accepts(
        { action: "setValue", ref: "e4", text: "me@example.com" },
        { action: "press", key: "Return" },
        { action: "scroll", direction: "down", amount: 0.5 },
        { action: "selectText", ref: "e9", text: "cat", prefix: "the ", cursor: "after" },
        { action: "secondary", ref: "e7", name: "expand" },
        { action: "click", x: 4, y: 8, clickCount: 2, key: "shift", duration: 0.5 },
      ),
    ).toBe(true);
    expect(Exit.isFailure(decode({ actions: [] }))).toBe(true);
    expect(accepts({ action: "setValue", ref: "e4" })).toBe(false);
    expect(accepts({ action: "scroll" })).toBe(false);
    expect(accepts({ action: "secondary", ref: "e7" })).toBe(false);
    expect(accepts({ action: "click", ref: "e1", x: 1, y: 2 })).toBe(false);
  });

  it("takes an upload of files into a ref", () => {
    expect(accepts({ action: "upload", ref: "e4", files: ["/Users/me/report.pdf"] })).toBe(true);
    expect(accepts({ action: "upload", files: ["/Users/me/report.pdf"] })).toBe(false);
    expect(accepts({ action: "upload", ref: "e4", files: [] })).toBe(false);
  });

  it("pastes exactly one of text, html or an image", () => {
    expect(accepts({ action: "paste", text: "hello" })).toBe(true);
    expect(accepts({ action: "paste", ref: "e2", imagePath: "/tmp/a.png" })).toBe(true);
    expect(accepts({ action: "paste" })).toBe(false);
    expect(accepts({ action: "paste", text: "a", html: "<b>a</b>" })).toBe(false);
  });
});

describe("viewPage", () => {
  const page = (tree: string, document = "1"): ChromePageRead => ({
    tabId: 12,
    url: "https://mail.example.com/",
    title: "Inbox",
    document,
    tree,
  });
  const links = Array.from(
    { length: 12 },
    (_, index) => `  - link "Folder ${index}" [ref=e${100 + index}]`,
  );
  const inbox = ['- RootWebArea "Inbox" [ref=e1]', ...links, '  - button "Compose" [ref=e5]'].join(
    "\n",
  );
  const composing = [
    '- RootWebArea "Inbox" [ref=e1]',
    ...links,
    '  - button "Compose" pressed [ref=e5]',
    '  - dialog "New message" [ref=e20]',
    '    - textbox "To" focused [ref=e21]',
  ].join("\n");

  it.effect("diffs per thread: two threads reading one tab each start whole", () =>
    Effect.gen(function* () {
      const trees = makeTreeBaselines().read;
      const first = yield* viewPage(trees, "thread-a\u0000profile", "profile", page(inbox), false);
      expect(first.tree).toBe(inbox);
      // What chrome_act returns after clicking Compose: only the changes.
      const acted = yield* viewPage(
        trees,
        "thread-a\u0000profile",
        "profile",
        page(composing),
        false,
      );
      expect(acted.tree).toBe(
        [
          CHANGES_HEADER,
          '~ button "Compose" pressed [ref=e5]',
          '+ dialog "New message" [ref=e20]',
          '+   textbox "To" focused [ref=e21]',
        ].join("\n"),
      );
      const other = yield* viewPage(
        trees,
        "thread-b\u0000profile",
        "profile",
        page(composing),
        false,
      );
      expect(other.tree).toBe(composing);
      const navigated = yield* viewPage(
        trees,
        "thread-a\u0000profile",
        "profile",
        page(inbox, "2"),
        false,
      );
      expect(navigated.tree).toBe(inbox);
    }),
  );
});

describe("owningChat", () => {
  const links = new Map<string, ChromeChatLink>([
    ["root", { id: "root", title: "Fix checkout bug", parentId: null }],
    ["helper", { id: "helper", title: "Check sizes", parentId: "root" }],
    ["nested", { id: "nested", title: "Read reviews", parentId: "helper" }],
  ]);
  const lookup = (threadId: string) => Effect.succeed(links.get(threadId) ?? null);

  it.effect("puts a subagent's tabs in the group of the chat it works for", () =>
    Effect.gen(function* () {
      expect(yield* owningChat("root", lookup)).toEqual({ id: "root", title: "Fix checkout bug" });
      expect(yield* owningChat("nested", lookup)).toEqual({
        id: "root",
        title: "Fix checkout bug",
      });
      expect(yield* owningChat("gone", lookup)).toEqual({ id: "gone", title: "" });
    }),
  );
});
