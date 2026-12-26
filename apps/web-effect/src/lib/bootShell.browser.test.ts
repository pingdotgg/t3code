import type { DesktopBridge } from "@t3tools/contracts/ipc";
import * as Router from "effect/ui/Router";
import * as BrowserHost from "effect/ui/html/BrowserHost";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import indexHtml from "../../index.html?raw";
import { AppNoDeps } from "../components/App.ts";
import { AppRoute } from "../routes.ts";
import { makeBrowserApp, type PlayHost } from "../../testkit/PlayApp.ts";

const SETUP = { timeout: 30_000 };

// index.html's own boot shell, as the page loads it before the app's modules.
const addBootShell = Effect.acquireRelease(
  Effect.sync(() => {
    const page = new DOMParser().parseFromString(indexHtml, "text/html");
    const shell = page.getElementById("boot-shell");
    if (shell === null) throw new Error("index.html has no #boot-shell");
    return document.body.appendChild(document.adoptNode(shell));
  }),
  (shell) => Effect.sync(() => shell.remove()),
);

const mountApp = Effect.gen(function* () {
  const container = yield* Effect.acquireRelease(
    Effect.sync(() => document.body.appendChild(document.createElement("div"))),
    (container) => Effect.sync(() => container.remove()),
  );
  yield* Layer.build(BrowserHost.mount(AppNoDeps, Router.props(AppRoute), container));
  return container;
});

// The app past its auth check: the sidebar's new-thread action is up.
const pastAuthCheck = () => document.querySelector('[aria-label="New thread"]') !== null;

// The local server answered: its threads are in the sidebar.
const serverAnswered = () =>
  Array.from(document.querySelectorAll("[data-sidebar-row]")).some((row) =>
    row.textContent?.includes("Try Effect UI"),
  );

// The local server is starting: its socket never opens.
const localServerStarting: Omit<PlayHost, "environmentId"> = {
  transport: (host) => {
    host.endpointBehavior().socketOpenSilent = true;
  },
};

const desktop = (localEnvironment: boolean): Partial<DesktopBridge> => ({
  getLocalEnvironmentEnabled: () => localEnvironment,
});

it.live(
  "the desktop's boot shell stays, naming its wait, while the local server starts, as apps/web (#60691)",
  () =>
    Effect.gen(function* () {
      const shell = yield* addBootShell;
      yield* mountApp;
      yield* Effect.promise(() => expect.poll(pastAuthCheck, SETUP).toBe(true));
      yield* Effect.promise(() =>
        expect
          .poll(
            () => shell.querySelector<HTMLElement>("#boot-shell-progress")?.dataset.connecting,
            SETUP,
          )
          .toBe("Connecting to environment"),
      );
      expect(shell.isConnected).toBe(true);
    }).pipe(
      Effect.provide(makeBrowserApp({ desktop: desktop(true), primary: localServerStarting })),
    ),
);

it.live("the desktop's boot shell goes once the local server answers, as apps/web", () =>
  Effect.gen(function* () {
    const shell = yield* addBootShell;
    yield* mountApp;
    yield* Effect.promise(() => expect.poll(serverAnswered, SETUP).toBe(true));
    yield* Effect.promise(() => expect.poll(() => shell.isConnected).toBe(false));
  }).pipe(Effect.provide(makeBrowserApp({ desktop: desktop(true) }))),
);

it.live(
  "with this computer off, the desktop's boot shell never waits on a local server, as apps/web",
  () =>
    Effect.gen(function* () {
      const shell = yield* addBootShell;
      yield* mountApp;
      yield* Effect.promise(() => expect.poll(pastAuthCheck, SETUP).toBe(true));
      yield* Effect.promise(() => expect.poll(() => shell.isConnected).toBe(false));
      expect(
        shell.querySelector<HTMLElement>("#boot-shell-progress")?.dataset.connecting,
      ).toBeUndefined();
    }).pipe(
      Effect.provide(makeBrowserApp({ desktop: desktop(false), primary: localServerStarting })),
    ),
);
