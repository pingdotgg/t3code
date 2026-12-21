import { RunId } from "@t3tools/contracts";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { mSource } from "gt-i18n";

import { emptyThreadMeta } from "../../domain/thread/timeline.ts";
import { QueuedMessages } from "./queuedMessages.ts";

const Message = UiSchema.TaggedEnum({ Pressed: {} });

const meta = {
  ...emptyThreadMeta,
  queued: [
    {
      runId: RunId.make("run-2"),
      text: "Then write the tests",
      attachmentCount: 0,
      attribution: null,
      sender: "",
      images: [],
      files: [],
      editable: true,
      send: "steer" as const,
      targetRunId: RunId.make("run-1"),
    },
  ],
};

const Queue = Html.component({
  name: "QueueHost",
  props: Schema.Struct({}),
  model: Schema.Null,
  message: Message,
}).make({
  init: () => null,
  update: { Pressed: ($) => $.model },
  view: (h) =>
    QueuedMessages(h, mSource, {
      meta,
      canOperate: true,
      workspaceMissing: false,
      showAll: false,
      editingRunId: null,
      steerShortcut: {
        key: "enter",
        metaKey: false,
        ctrlKey: true,
        shiftKey: false,
        altKey: false,
        modKey: false,
      },
      editShortcut: null,
      editBlockedReason: null,
      pending: [{ id: "queued-1", text: "And update the docs", images: [], files: ["notes.md"] }],
      on: {
        cancel: () => Message.Pressed(),
        move: () => Message.Pressed(),
        sendNow: () => Message.Pressed(),
        edit: () => Message.Pressed(),
        resume: () => Message.Pressed(),
        toggleShowAll: () => Message.Pressed(),
        cancelEdit: () => Message.Pressed(),
      },
    }),
});

const pendingRow = HtmlLocator.role("listitem", { name: "Queued message 2 of 2, not sent" });

// apps/web QueuedRunsControl: a queued send shows at once, "Saving" until the server has it.
it.effect("shows a queued send the server has not answered as Saving, with nothing to press", () =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(Queue, {});
    s.expect(HtmlLocator.role("region", { name: "2 queued messages" }))
      .toExist()
      .expect(Locator.inside(pendingRow, Locator.text("Saving")))
      .toExist()
      .expect(Locator.inside(pendingRow, Locator.text("notes.md")))
      .toExist()
      .expect(
        Locator.inside(pendingRow, HtmlLocator.role("button", { name: "Remove queued message" })),
      )
      .toBeDisabled()
      .expect(
        Locator.inside(pendingRow, HtmlLocator.role("button", { name: "Edit queued message" })),
      )
      .toBeDisabled();
  }),
);

// apps/web QueuedRunsControl: the first queued message's Send now shows its shortcut's keys.
it.effect("the first queued message's Send now shows the send-now shortcut as key caps", () =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(Queue, {});
    s.expect(HtmlLocator.role("button", { name: /^Send now/ }))
      .toHaveText("Send now⌃↵")
      .expect(HtmlLocator.role("button", { name: /^Send now/ }))
      .toHaveAttribute("title", "Send into the current turn (⌃↵)");
  }),
);
