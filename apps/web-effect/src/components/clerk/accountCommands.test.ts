import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as DesktopHost from "../../services/DesktopHost.ts";
import * as T3Connect from "../../services/T3Connect.ts";
import { CreateT3ChatLinkRequest } from "./accountCommands.ts";

const url = "https://t3.chat/link?request=abc";
const connect = Layer.effect(
  T3Connect.T3Connect,
  Effect.map(T3Connect.T3Connect, (unavailable) =>
    T3Connect.T3Connect.of({ ...unavailable, createT3ChatLinkRequest: Effect.succeed(url) }),
  ),
).pipe(Layer.provide(T3Connect.layerUnavailable));

const recordingHost = (opened: Array<string>) =>
  Layer.effect(
    DesktopHost.DesktopHost,
    Effect.map(DesktopHost.DesktopHost, (unavailable) =>
      DesktopHost.DesktopHost.of({
        ...unavailable,
        openExternal: (target) => Effect.sync(() => opened.push(target) > 0),
      }),
    ),
  ).pipe(Layer.provide(DesktopHost.layerUnavailable));

// A page's window.open after the awaited request is blocked as a popup, so the desktop opens
// the link and the web keeps it for the page to show.
it.effect(
  "CreateT3ChatLinkRequest hands the link to the desktop shell and returns it for the page",
  () => {
    const opened: Array<string> = [];
    return Effect.gen(function* () {
      assert.deepStrictEqual(yield* CreateT3ChatLinkRequest.make({}).effect, {
        url,
        error: null,
        traceId: null,
      });
      assert.deepStrictEqual(opened, [url]);
    }).pipe(
      Effect.provide(
        CreateT3ChatLinkRequest.layer.pipe(
          Layer.provide(Layer.mergeAll(connect, recordingHost(opened))),
        ),
      ),
    );
  },
);
