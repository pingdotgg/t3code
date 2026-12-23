import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ExternalBrowserWsClientMessage } from "@t3tools/contracts/externalBrowser";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { type LivePicture, PageEngine } from "./PageEngine.ts";
import { withUser, WorkerState } from "./WorkerState.ts";

type StreamStatus = Extract<ExternalBrowserWsClientMessage, { readonly type: "streamStatus" }>;

export type LiveMessage =
  | { readonly kind: "picture"; readonly picture: LivePicture }
  | {
      readonly kind: "status";
      readonly state: StreamStatus["state"];
      readonly detail: string;
    };

// A tab with nothing to show is looked at again this often, and so is one whose page is still.
const RECHECK = "1 second";
// A page that stays the same is captured less and less often, down to this.
const MAX_IDLE_INTERVAL_MS = 2_000;

const sameBytes = (left: Uint8Array, right: Uint8Array) =>
  left === right ||
  (left.byteLength === right.byteLength && left.every((byte, index) => byte === right[index]));

/** Shows an agent's tab to whoever watches it from T3 Code. Nothing is captured otherwise. */
export class LiveView extends Context.Service<
  LiveView,
  {
    /**
     * Sends what the tab shows until interrupted or the tab is gone. `send` returns once the
     * environment has the message, so a slow link slows the capture instead of queueing it.
     */
    readonly watch: (
      environmentId: EnvironmentId,
      tabId: string,
      send: (message: LiveMessage) => Effect.Effect<void>,
    ) => Effect.Effect<void>;
  }
>()("@t3tools/browser-extension/background/LiveView") {}

export const layer = Layer.effect(
  LiveView,
  Effect.gen(function* () {
    const state = yield* WorkerState;
    const engine = yield* PageEngine;

    const watch: LiveView["Service"]["watch"] = Effect.fn("LiveView.watch")(
      function* (environmentId, tabId, send) {
        // Only a tab a thread of the environment that asks has is shown, and only to it.
        const find = Effect.map(state.get, (current) =>
          current.tabs.find(
            (tab) =>
              tab.tabId === tabId && tab.environmentId === environmentId && tab.threadId !== null,
          ),
        );
        const first = yield* find;
        if (first === undefined) {
          return yield* send({
            kind: "status",
            state: "unavailable",
            detail: "This browser has no such agent tab.",
          });
        }
        const capture = yield* engine.watch(first.browserTabId);
        let sent: Uint8Array | undefined;
        let said = "";
        let waitMs = capture.intervalMs;
        // Untraced: said once per change, inside the watch's own span.
        const say = Effect.fnUntraced(function* (status: StreamStatus["state"], detail: string) {
          // The picture that follows is sent even if it is the one from before.
          sent = undefined;
          if (said !== status) yield* send({ kind: "status", state: status, detail });
          said = status;
          yield* Effect.sleep(RECHECK);
        });
        for (;;) {
          const tab = yield* find;
          if (tab === undefined) return;
          if (withUser(tab)) {
            // What the user does in a tab the agent gave them is not captured.
            yield* say("paused", "You have this tab.");
            continue;
          }
          if (!tab.active) {
            yield* say("occluded", "The tab is not the one its window shows.");
            continue;
          }
          // A page that is still sends nothing; the tab is looked at again meanwhile.
          const next = yield* capture.next.pipe(Effect.timeoutOption(RECHECK));
          if (Option.isNone(next)) continue;
          if (next.value === "hidden") {
            yield* say("occluded", "The tab is not the one its window shows.");
            continue;
          }
          const picture = next.value;
          if (sent !== undefined && sameBytes(sent, picture.jpeg)) {
            waitMs = Math.min(waitMs * 2, MAX_IDLE_INTERVAL_MS);
          } else {
            sent = picture.jpeg;
            said = "";
            waitMs = capture.intervalMs;
            yield* send({ kind: "picture", picture });
          }
          yield* Effect.sleep(waitMs);
        }
      },
      (watching, _environmentId, _tabId, send) =>
        watching.pipe(
          Effect.scoped,
          Effect.catch((failure) =>
            send({ kind: "status", state: "unavailable", detail: failure.message.slice(0, 200) }),
          ),
        ),
    );

    return LiveView.of({ watch });
  }),
);
