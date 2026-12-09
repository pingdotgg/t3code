import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as DesktopBrowserChannel from "../preview/DesktopBrowserChannel.ts";
import { AgentControl } from "./AgentControl.ts";

/**
 * Feeds the desktop's menu-bar indicator from the server, so it shows and stops agents even while
 * no T3 Code window is open.
 */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const channel = yield* DesktopBrowserChannel.DesktopBrowserChannel;
    if (!channel.available) return;
    const agentControl = yield* AgentControl;
    yield* agentControl.activity.pipe(Stream.runForEach(channel.agentControl), Effect.forkScoped);
    yield* channel.stopAgentControlRequests.pipe(
      Stream.runForEach(() => agentControl.stop),
      Effect.forkScoped,
    );
  }),
);
