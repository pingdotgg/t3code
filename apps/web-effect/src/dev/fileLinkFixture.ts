import * as Router from "effect/ui/Router";
import * as BrowserHost from "effect/ui/html/BrowserHost";
import * as Layer from "effect/Layer";

import { appHostLayer, AppNoDeps } from "../components/App.ts";
import { AppRoute } from "../routes.ts";
import { thread } from "../../testkit/FakeServer.ts";
import * as Turns from "../../testkit/fixtures/Turns.ts";
import { makeBrowserApp } from "../../testkit/PlayApp.ts";
import { ImageLightbox } from "../ui/ImageLightbox.ts";

// Development only (`?fixture=file-links`): Replay's fixtures carry no file links, so this shows
// a reply with them over the tests' fake server, to open the file link dialog by hand.

const THREAD = "fixture-file-links";
// Fake data shown only in this dev fixture.
const THREAD_TITLE = "Try Effect UI";
const REPLY =
  "Added `clamp` to [src/math.ts](src/math.ts#L1) and noted it in [README.md](README.md).\n\n" +
  "The helper lives in `src/math.ts:2`.";

const { thread: _thread, ...turn } = Turns.projection;
const projection = {
  ...turn,
  messages: turn.messages.map((message) =>
    message.id === "msg-answer" ? { ...message, text: REPLY } : message,
  ),
  visibleTurnItems: turn.visibleTurnItems.map((row) =>
    row.item.type === "assistant_message" ? { ...row, item: { ...row.item, text: REPLY } } : row,
  ),
};

export const mountFileLinkFixture = (root: HTMLElement) =>
  BrowserHost.mount(AppNoDeps, Router.props(AppRoute), root).pipe(
    Layer.provide(
      ImageLightbox.layer.pipe(
        Layer.provideMerge(
          makeBrowserApp({
            url: `/local/${THREAD}`,
            primary: {
              shell: {
                threads: [thread({ id: THREAD, projectId: "proj-1", title: THREAD_TITLE })],
              },
              threads: { timelines: { [THREAD]: { projection } } },
              workspace: {
                files: {
                  "src/math.ts":
                    "export const clamp = (n: number, lo: number, hi: number) =>\n  Math.min(hi, Math.max(lo, n));\n",
                  "README.md": "# codething-mvp\n\nA minimal GUI for coding agents.\n",
                },
              },
            },
          }),
        ),
      ),
    ),
    Layer.provide(appHostLayer),
  );
