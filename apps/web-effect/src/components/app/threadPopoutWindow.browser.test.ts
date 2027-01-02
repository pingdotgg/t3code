import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as Router from "effect/ui/Router";
import { vi } from "vite-plus/test";

import { DEFAULT_RESOLVED_KEYBINDINGS } from "../../lib/keybindings.ts";
import { DesktopBridgeRef } from "../../lib/desktop.ts";
import { AppRoute } from "../../routes.ts";
import * as DesktopShell from "../../services/desktop/DesktopShell.ts";
import { fakeDesktopBridge } from "../../../testkit/FakeDesktop.ts";
import { threadViewProps } from "../../../testkit/ThreadHost.ts";
import type { ThreadPopoutResult } from "./threadPopout.ts";
import { runThreadPopout } from "./threadPopoutWindow.ts";

/** Opens thread-1's pop-out in a frame standing in for its window; a middle mouseup there. */
const middleMouseupInPopout = (primaryPasteEnabled: boolean) =>
  Effect.gen(function* () {
    const frame = yield* Effect.acquireRelease(
      Effect.sync(() => document.body.appendChild(document.createElement("iframe"))),
      (frame) => Effect.sync(() => frame.remove()),
    );
    const popout = frame.contentWindow!;
    const opened = yield* Deferred.make<void>();
    vi.spyOn(window, "open").mockImplementation(() => {
      Deferred.doneUnsafe(opened, Effect.void);
      return popout;
    });
    yield* Effect.addFinalizer(() => Effect.sync(() => vi.restoreAllMocks()));
    // Only the thread view it mounts once the window's styles load needs the app's services,
    // and the test is done before then.
    const popoutWindow = runThreadPopout(
      {
        view: threadViewProps,
        primary: true,
        locale: "en",
        broadcasting: false,
        keybindings: DEFAULT_RESOLVED_KEYBINDINGS,
      },
      Stream.never,
    ) as unknown as Stream.Stream<
      ThreadPopoutResult,
      never,
      DesktopShell.DesktopShell | Router.Router
    >;
    yield* Stream.runDrain(popoutWindow).pipe(
      Effect.provide(
        Layer.mergeAll(
          DesktopShell.layerFor(fakeDesktopBridge({ allowThreadPopout: () => Promise.resolve() })),
          Router.memory({ routes: AppRoute, url: "/" }),
        ),
      ),
      Effect.provideService(
        DesktopBridgeRef,
        fakeDesktopBridge({ getPrimaryPasteEnabled: () => primaryPasteEnabled }),
      ),
      Effect.forkScoped,
    );
    // It sets the window up right after opening it, then waits on its styles.
    yield* Deferred.await(opened);
    yield* Effect.yieldNow;
    const mouseup = new MouseEvent("mouseup", { button: 1, bubbles: true, cancelable: true });
    popout.document.body.dispatchEvent(mouseup);
    return mouseup.defaultPrevented;
  }).pipe(Effect.scoped);

it.live(
  "a middle click in a thread pop-out pastes no PRIMARY selection when the desktop turned it off, as apps/web (#69522)",
  () =>
    Effect.gen(function* () {
      assert.isTrue(yield* middleMouseupInPopout(false));
      assert.isFalse(yield* middleMouseupInPopout(true));
    }),
);
