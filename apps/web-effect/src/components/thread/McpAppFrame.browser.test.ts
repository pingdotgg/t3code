import { EnvironmentId, ThreadId, TurnItemId } from "@t3tools/contracts";
import { injectMcpAppDocumentBootstrap } from "@t3tools/shared/mcpApp";
import { BrowserHost, Html } from "effect/ui/html";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { expect as expectElement, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import * as LayersFixtures from "../../services/layers.test-fixtures.ts";
import * as ThreadApiFixtures from "../../services/ThreadApi.test-fixtures.ts";
import { Confirmations } from "../../ui/Confirmations.ts";
import { McpAppEvent, MountMcpApp } from "./frames.ts";

const DOCUMENT_PROOF = "document-proof";

// Asks for the link on a "tap" and reports back once the host answers it.
const linkingApp = (target: string) =>
  injectMcpAppDocumentBootstrap(
    `<script>
addEventListener("message", (event) => {
  if (event.data === "tap") parent.postMessage({ jsonrpc: "2.0", id: "link", method: "ui/open-link", params: { url: ${JSON.stringify(target)} } }, "*");
  else if (event.data?.id === "init") parent.postMessage({ jsonrpc: "2.0", method: "ui/notifications/size-changed", params: { height: 200 } }, "*");
  else if (event.data?.id === "link") parent.postMessage({ answered: event.data }, "*");
});
parent.postMessage({ jsonrpc: "2.0", id: "init", method: "ui/initialize", params: {} }, "*");
</script>`,
    DOCUMENT_PROOF,
  );

const Host = Html.component({
  name: "McpAppFrameHost",
  props: Schema.Struct({}),
  model: Schema.Null,
  message: McpAppEvent,
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) =>
    h.div.class("w-[600px]").onMount(
      MountMcpApp({
        environmentId: EnvironmentId.make("environment"),
        threadId: ThreadId.make("thread"),
        conversationThreadId: ThreadId.make("thread"),
        itemId: TurnItemId.make("item"),
        revision: "1",
        appJson: JSON.stringify({
          attachmentId: "attachment",
          server: "Demo",
          tool: "show",
          resourceUri: "ui://demo/app",
        }),
        locale: "",
        theme: "light",
        onScreen: true,
      }),
    ),
});

const isAnswer = Schema.is(Schema.Struct({ answered: Schema.Unknown }));

const answeredBy = (frame: HTMLIFrameElement) =>
  Effect.gen(function* () {
    const answered = Effect.callback<void>((resume) => {
      const onMessage = (event: MessageEvent) => {
        if (isAnswer(event.data)) resume(Effect.void);
      };
      addEventListener("message", onMessage);
      return Effect.sync(() => removeEventListener("message", onMessage));
    });
    // A tap inside the app: the frame has focus and the page has user activation.
    frame.focus();
    yield* Effect.acquireRelease(
      Effect.sync(() =>
        Object.defineProperty(navigator, "userActivation", {
          configurable: true,
          value: { isActive: true, hasBeenActive: true },
        }),
      ),
      () => Effect.sync(() => Reflect.deleteProperty(navigator, "userActivation")),
    );
    frame.contentWindow?.postMessage("tap", "*");
    yield* answered;
  });

const appLayer = (target: string) =>
  Layer.mergeAll(
    LayersFixtures.layerMemory,
    Confirmations.layer,
    ThreadApiFixtures.makeMemory({
      assetUrls: { attachment: `data:text/html,${encodeURIComponent(linkingApp(target))}` },
      mcpAppDocumentProof: DOCUMENT_PROOF,
    }),
  );

const openApp = (target: string) =>
  Effect.gen(function* () {
    const open = yield* Effect.acquireRelease(
      Effect.sync(() => vi.spyOn(window, "open").mockReturnValue(null)),
      (open) => Effect.sync(() => open.mockRestore()),
    );
    const startUrl = location.href;
    yield* Effect.addFinalizer(() => Effect.sync(() => history.replaceState(null, "", startUrl)));
    const container = yield* Effect.acquireRelease(
      Effect.sync(() => document.body.appendChild(document.createElement("div"))),
      (container) => Effect.sync(() => container.remove()),
    );
    yield* Layer.build(BrowserHost.mount(Host, {}, container)).pipe(
      Effect.provide(appLayer(target)),
    );
    const frame = page.getByTitle("Demo app");
    // The app's reported height proves the bridge is up.
    yield* Effect.promise(() =>
      expectElement
        // The app's document loads in the frame first, which takes a while on a loaded machine.
        .poll(() => container.firstElementChild?.getBoundingClientRect().height, {
          timeout: 10_000,
        })
        .toBe(200),
    );
    const element = frame.element();
    if (!(element instanceof HTMLIFrameElement)) throw new Error("The app frame did not render.");
    yield* answeredBy(element);
    return open;
  });

it.live("opens a same-environment thread link in T3 instead of a browser tab, as apps/web", () =>
  Effect.gen(function* () {
    const target = "https://app.t3.codes/threads/environment/other-thread";
    const open = yield* openApp(target);
    expect(open).not.toHaveBeenCalled();
    expect(location.pathname).toBe("/linked/environment/environment/other-thread");
  }),
);

it.live("opens a thread link on another environment in a browser tab", () =>
  Effect.gen(function* () {
    const target = "https://app.t3.codes/threads/elsewhere/other-thread";
    const startPath = location.pathname;
    const open = yield* openApp(target);
    expect(open).toHaveBeenCalledWith(target, "_blank", "noopener,noreferrer");
    expect(location.pathname).toBe(startPath);
  }),
);

it.live("an app in a thread pop-out talks to the window it is drawn in", () =>
  Effect.gen(function* () {
    // A same-origin frame stands in for the pop-out window this page draws the thread into.
    const popout = yield* Effect.acquireRelease(
      Effect.sync(() => document.body.appendChild(document.createElement("iframe"))),
      (popout) => Effect.sync(() => popout.remove()),
    );
    const body = popout.contentDocument?.body;
    if (body === undefined) throw new Error("The pop-out has no document.");
    const container = body.appendChild(document.createElement("div"));
    yield* Layer.build(BrowserHost.mount(Host, {}, container)).pipe(
      Effect.provide(appLayer("https://example.com")),
    );
    // The app posts to its parent, the pop-out's window; its reported height proves the bridge.
    yield* Effect.promise(() =>
      expectElement
        // The app's document loads in the frame first, which takes a while on a loaded machine.
        .poll(() => container.firstElementChild?.getBoundingClientRect().height, {
          timeout: 10_000,
        })
        .toBe(200),
    );
  }),
);
