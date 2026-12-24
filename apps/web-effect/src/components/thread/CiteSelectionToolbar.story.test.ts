import { MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { assert, it } from "@effect/vitest";
import * as Story from "effect/ui/testing/Story";
import { compileResolvedKeybindingRule } from "@t3tools/shared/keybindings";

import { LOCAL_ENVIRONMENT_ID } from "../../../testkit/fixtures/ViewModels.ts";
import {
  CiteSelectionEvents,
  CiteSelectionMessage,
  CiteSelectionReport,
  CiteSelectionToolbar,
  pressesCiteShortcut,
} from "./mounts.ts";

const threadId = ThreadId.make("thread-1");
const citation = {
  version: 1 as const,
  environmentId: LOCAL_ENVIRONMENT_ID,
  threadId,
  messageId: MessageId.make("msg-answer"),
  text: "clamp",
  start: 6,
  end: 11,
  prefix: "Added ",
  suffix: " to src/math.ts.",
};
const placement = {
  bounds: { left: 0, top: 0, right: 800, bottom: 600 },
  selectionTop: 120,
  selectionBottom: 140,
  anchorLeft: 40,
};

it("Ask in side chat keeps the selection while another side chat starts, as apps/web (#50946)", () => {
  const asked = (sideChatStarting: boolean) =>
    Story.start(CiteSelectionToolbar, {
      environmentId: LOCAL_ENVIRONMENT_ID,
      threadId,
      asksInSideChat: true,
      sideChatStarting,
      shortcutValues: {},
      sideChat: null,
    })
      .keepPending("settings")
      .keepPending("config")
      .send(
        CiteSelectionMessage.Reported({
          report: CiteSelectionReport.Selected({ citation, placement }),
        }),
      )
      .send(CiteSelectionMessage.PressedAskInSideChat());
  const busy = asked(true);
  assert.isNotNull(busy.model.shown);
  assert.deepStrictEqual(busy.current.emitted, []);
  const idle = asked(false);
  assert.isNull(idle.model.shown);
  idle.emitted(CiteSelectionEvents.AskedInSideChat({ citation }));
});

it("the Cite Selection shortcut presses Cite, as apps/web (#52017)", () => {
  const story = Story.start(CiteSelectionToolbar, {
    environmentId: LOCAL_ENVIRONMENT_ID,
    threadId,
    shortcutValues: {},
    sideChat: null,
  })
    .keepPending("settings")
    .keepPending("config")
    .send(
      CiteSelectionMessage.Reported({
        report: CiteSelectionReport.Selected({ citation, placement }),
      }),
    )
    .send(CiteSelectionMessage.Reported({ report: CiteSelectionReport.PressedCiteShortcut() }));
  assert.isNull(story.model.shown);
  story.emitted(CiteSelectionEvents.Cited({ citation }));
});

it("the Cite Selection shortcut runs in a field only while its chat holds the selection, as apps/web (#52017, #53962)", () => {
  const rule = compileResolvedKeybindingRule({ key: "alt+q", command: "chat.citeSelection" });
  assert.isNotNull(rule);
  const keybindings = rule === null ? [] : [rule];
  const press = { key: "q", code: "KeyQ", meta: false, ctrl: false, shift: false, alt: true };
  assert.isTrue(pressesCiteShortcut(press, keybindings, {}, () => false));
  assert.isFalse(pressesCiteShortcut({ ...press, editable: true }, keybindings, {}, () => false));
  assert.isTrue(pressesCiteShortcut({ ...press, editable: true }, keybindings, {}, () => true));
  assert.isFalse(pressesCiteShortcut({ ...press, alt: false }, keybindings, {}, () => true));
});

it("the Cite Selection shortcut's when clause reads the chat's shortcut context, as apps/web (#52017)", () => {
  const rule = compileResolvedKeybindingRule({
    key: "alt+q",
    command: "chat.citeSelection",
    when: "!turnRunning && !rightPanelOpen",
  });
  assert.isNotNull(rule);
  const keybindings = rule === null ? [] : [rule];
  const press = { key: "q", code: "KeyQ", meta: false, ctrl: false, shift: false, alt: true };
  assert.isTrue(pressesCiteShortcut(press, keybindings, {}, () => false));
  assert.isFalse(pressesCiteShortcut(press, keybindings, { turnRunning: true }, () => false));
  assert.isFalse(pressesCiteShortcut(press, keybindings, { rightPanelOpen: true }, () => false));
});
