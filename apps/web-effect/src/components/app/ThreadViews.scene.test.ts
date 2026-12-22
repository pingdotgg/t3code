import { ThreadId } from "@t3tools/contracts";
import { describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";

import { LOCAL_ENVIRONMENT_ID } from "../../../testkit/fixtures/ViewModels.ts";
import { ThreadViews } from "./ThreadViews.ts";

const view = (threadId: string) => ({
  threadId: ThreadId.make(threadId),
  projectTitle: "codething-mvp",
  projectIcon: null,
  environmentId: LOCAL_ENVIRONMENT_ID,
  cwd: "/workspace/codething-mvp",
  modelOptions: [],
  diffPanelOpen: false,
  terminalOpen: false,
  theme: "dark" as const,
});

// Switching back to a thread must paint its page as it was left: nothing rebuilt, measured or
// scrolled into place. So every kept view stays in the document, hidden unless shown, in an order
// a switch doesn't change: moving a node would drop its scroll offset and reload its frames.
describe("ThreadViews", () => {
  it.effect("keeps every recent thread's page, showing only the one on screen", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ThreadViews, {
        views: { b: view("thread-b"), a: view("thread-a") },
        shown: "b",
      });
      s.expect(Locator.attr("data-kept-thread", "a"))
        .toHaveAttributes({ hidden: "" })
        .expect(Locator.attr("data-kept-thread", "b"))
        .toHaveAttributes({ hidden: false });

      s.props({ views: { a: view("thread-a"), b: view("thread-b") }, shown: "a" })
        .expect(Locator.attr("data-kept-thread", "a"))
        .toHaveAttributes({ hidden: false })
        .expect(Locator.attr("data-kept-thread", "b"))
        .toHaveAttributes({ hidden: "" });
    }),
  );
});
