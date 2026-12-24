import { EnvironmentId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { injectMcpAppDocumentBootstrap } from "@t3tools/shared/mcpApp";
import * as BrowserHost from "effect/ui/html/BrowserHost";
import * as Html from "effect/ui/html/Html";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { expect as expectElement, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { makeBrowserApp } from "../../../testkit/PlayApp.ts";
import * as ThreadApi from "../../services/ThreadApi.ts";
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
        environmentId: EnvironmentId.make("local"),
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

const Answer = Schema.Struct({
  answered: Schema.Struct({
    error: Schema.optional(Schema.Struct({ message: Schema.optional(Schema.String) })),
  }),
});
const isAnswer = Schema.is(Answer);

const answeredBy = (frame: HTMLIFrameElement) =>
  Effect.gen(function* () {
    const answered = Effect.callback<typeof Answer.Type>((resume) => {
      const onMessage = (event: MessageEvent) => {
        if (isAnswer(event.data)) resume(Effect.succeed(event.data));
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
    return yield* answered;
  });

// A real frame can't reach the fake server's origin, so the app's document is minted as a data URL.
const appLayer = (target: string, local?: Record<string, string>) =>
  Layer.mergeAll(
    Layer.effect(
      ThreadApi.ThreadApi,
      Effect.map(Effect.service(ThreadApi.ThreadApi), (api) =>
        ThreadApi.ThreadApi.of({
          ...api,
          mintedAsset: () =>
            Effect.succeed({
              url: `data:text/html,${encodeURIComponent(linkingApp(target))}`,
              expiresAt: Number.MAX_SAFE_INTEGER,
              mcpAppDocumentProof: DOCUMENT_PROOF,
            }),
        }),
      ),
    ),
    Confirmations.layer,
  ).pipe(
    Layer.provideMerge(
      makeBrowserApp({
        ...(local === undefined ? {} : { storage: { local } }),
        primary: {
          answers: { [WS_METHODS.mcpAppsToolInfo]: () => ({ callable: true, readOnly: true }) },
        },
      }),
    ),
  );

// This device opens links in the thread's browser; the server hosts browser tabs.
const inAppLinks = { "t3code:client-settings:v1": `{"browserLinkTarget":"app"}` };

const openApp = (target: string, local?: Record<string, string>) =>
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
    const services = yield* Layer.build(appLayer(target, local));
    yield* Layer.build(BrowserHost.mount(Host, {}, container)).pipe(Effect.provide(services));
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
    const answer = yield* answeredBy(element);
    return Object.assign(open, { answer: answer.answered });
  });

it.live("opens a same-environment thread link in T3 instead of a browser tab, as apps/web", () =>
  Effect.gen(function* () {
    const target = "https://app.t3.codes/threads/local/other-thread";
    const open = yield* openApp(target);
    expect(open).not.toHaveBeenCalled();
    expect(location.pathname).toBe("/linked/local/local/other-thread");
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

it.live("refuses a loopback link it cannot reach, naming the port, as apps/web (#60520)", () =>
  Effect.gen(function* () {
    const open = yield* openApp("http://127.0.0.1:4978/#/f/123");
    expect(open).not.toHaveBeenCalled();
    expect(open.answer.error?.message).toContain("localhost:4978");
  }),
);

it.live("opens a loopback link in the thread's in-app browser when this device prefers it", () =>
  Effect.gen(function* () {
    // The loopback link the case above refuses opens in the thread's browser here instead.
    const open = yield* openApp("http://127.0.0.1:4978/#/f/123", inAppLinks);
    expect(open).not.toHaveBeenCalled();
    expect(open.answer.error).toBeUndefined();
  }),
);

it.live("reports a link the browser blocked instead of answering that it opened", () =>
  Effect.gen(function* () {
    const open = yield* openApp("https://example.com/docs");
    expect(open).toHaveBeenCalledWith("https://example.com/docs", "_blank", "noopener,noreferrer");
    expect(open.answer.error?.message).toBe("Unable to open link.");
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
    const services = yield* Layer.build(appLayer("https://example.com"));
    yield* Layer.build(BrowserHost.mount(Host, {}, container)).pipe(Effect.provide(services));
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
