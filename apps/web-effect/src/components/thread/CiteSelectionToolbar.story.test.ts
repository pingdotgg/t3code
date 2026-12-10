import { MessageId, ThreadId } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import { Story } from "effect/ui/testing";

import { memoryEnvironmentId } from "../../services/T3Server.test-fixtures.ts";
import {
  CiteSelectionEvents,
  CiteSelectionMessage,
  CiteSelectionReport,
  CiteSelectionToolbar,
} from "./mounts.ts";

const threadId = ThreadId.make("thread-1");
const citation = {
  version: 1 as const,
  environmentId: memoryEnvironmentId,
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
      environmentId: memoryEnvironmentId,
      threadId,
      asksInSideChat: true,
      sideChatStarting,
    })
      .keepPending("settings")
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
