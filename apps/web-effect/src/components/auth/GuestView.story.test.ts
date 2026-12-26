import { GuestShareId } from "@t3tools/contracts/baseSchemas";
import { GuestStreamEvent } from "@t3tools/contracts/guestStream";
import { assert, it } from "@effect/vitest";
import * as Schema from "effect/Schema";
import * as Head from "effect/ui/Head";
import * as Story from "effect/ui/testing/Story";

import { EMPTY_EARLIER_HISTORY_CONTINUATION_BUDGET } from "@t3tools/client-runtime/state/thread-history-merge";

import * as Timeline from "../../../testkit/fixtures/Turns.ts";
import { APP_NAME } from "../../lib/appName.ts";
import { PersistStoredValue } from "../../lib/storage.ts";
import {
  GuestMessage,
  GuestView,
  LoadEarlierTurns,
  ReadGuestEntry,
  SendGuestMessage,
  sendsGuestMessage,
} from "./GuestView.ts";

const decodeGuestEvent = Schema.decodeSync(GuestStreamEvent);

it("Enter while a message is sending sends nothing more until it settles", () => {
  const shareId = GuestShareId.make("share-1");
  const s = Story.start(GuestView, { entry: { shareId, credential: null } });
  s.resolve(
    ReadGuestEntry,
    GuestMessage.CompletedReadEntry({ shareId, credential: null, hasSession: true }),
  );
  const sends = () => s.pending.filter((entry) => entry.command.name === SendGuestMessage.key);
  s.send(GuestMessage.UpdatedText({ value: "hello" }));
  s.send(GuestMessage.SubmittedMessage()).keepPending(SendGuestMessage);
  s.send(GuestMessage.SubmittedMessage());
  assert.strictEqual(sends().length, 1);
  s.resolve(SendGuestMessage, GuestMessage.FailedSend({ message: "offline" }));
  s.send(GuestMessage.SubmittedMessage()).keepPending(SendGuestMessage);
  assert.strictEqual(sends().length, 1);
});

it("Alt+Enter, Shift+Enter and IME composition send no guest message", () => {
  const press = { key: "Enter", shift: false, alt: false, composing: false };
  assert.isTrue(sendsGuestMessage(press));
  assert.isFalse(sendsGuestMessage({ ...press, alt: true }));
  assert.isFalse(sendsGuestMessage({ ...press, shift: true }));
  assert.isFalse(sendsGuestMessage({ ...press, composing: true }));
});

it("keeps the same text retyped while the send is pending (#49203)", () => {
  const shareId = GuestShareId.make("share-1");
  const s = Story.start(GuestView, { entry: { shareId, credential: null } });
  s.resolve(
    ReadGuestEntry,
    GuestMessage.CompletedReadEntry({ shareId, credential: null, hasSession: true }),
  );
  s.send(GuestMessage.UpdatedText({ value: "Same text" }));
  s.send(GuestMessage.SubmittedMessage()).keepPending(SendGuestMessage);
  s.send(GuestMessage.UpdatedText({ value: "" }));
  s.send(GuestMessage.UpdatedText({ value: "Same text" }));
  s.resolve(SendGuestMessage, GuestMessage.SucceededSend({ sent: 0 }));
  assert.strictEqual(s.model.text, "Same text");

  s.send(GuestMessage.SubmittedMessage()).keepPending(SendGuestMessage);
  s.resolve(SendGuestMessage, GuestMessage.SucceededSend({ sent: 0 }));
  assert.strictEqual(s.model.text, "");
});

it("the guest's waiting messages are kept for a reload of the tab", () => {
  const shareId = GuestShareId.make("share-1");
  const s = Story.start(GuestView, { entry: { shareId, credential: null } });
  s.resolve(
    ReadGuestEntry,
    GuestMessage.CompletedReadEntry({ shareId, credential: null, hasSession: true }),
  );
  s.send(
    GuestMessage.ReceivedStreamEvent({
      event: decodeGuestEvent({
        type: "view",
        view: {
          shareId: "share-1",
          title: "Shared",
          guestName: "Ada",
          expiresAt: "2099-01-01T00:00:00.000Z",
          model: { driver: null, name: "Showcase" },
          messages: [
            {
              id: "guest-msg-1",
              text: "hi",
              status: "pending",
              submittedAt: "2026-11-01T12:01:00.000Z",
            },
          ],
        },
      }),
    }),
  ).expectExact(PersistStoredValue);
  // apps/web titles the guest's tab with the shared thread.
  assert.deepStrictEqual(Story.head(GuestView, s.model, { entry: { shareId, credential: null } }), [
    Head.title("Shared"),
  ]);
  assert.deepStrictEqual(
    Story.head(GuestView, s.model, { entry: { shareId, credential: null }, broadcasting: true }),
    [Head.title(APP_NAME)],
  );
});

it("Load earlier reads on past notifications until it reaches the earlier user message", () => {
  const shareId = GuestShareId.make("share-1");
  const s = Story.start(GuestView, { entry: { shareId, credential: null } });
  s.resolve(
    ReadGuestEntry,
    GuestMessage.CompletedReadEntry({ shareId, credential: null, hasSession: true }),
  );
  s.send(
    GuestMessage.ReceivedStreamEvent({
      event: {
        type: "thread",
        item: {
          kind: "snapshot",
          snapshotSequence: 1,
          projection: Timeline.projection,
          hasMoreHistory: true,
          historyCursor: "cursor-2",
        },
      },
    }),
  );
  for (const pending of s.pending) s.keepPending(pending.command);
  s.send(GuestMessage.PressedLoadEarlier());
  const first = s.pending.find((pending) => pending.command.name === LoadEarlierTurns.key);
  assert.deepInclude(first?.command.args, { cursor: "cursor-2" });
  s.resolve(
    LoadEarlierTurns,
    GuestMessage.SucceededLoadEarlier({
      cursor: "cursor-2",
      page: {
        snapshotSequence: 1,
        items: [
          Timeline.item(0, {
            id: "notice-1",
            type: "notification",
            source: { kind: "monitor" },
            outcome: "completed",
            summary: "Checks finished",
          }),
        ],
        nextCursor: "cursor-1",
        hasMoreHistory: true,
        hasEarlierUserMessage: true,
      },
      budget: EMPTY_EARLIER_HISTORY_CONTINUATION_BUDGET,
    }),
  );
  const next = s.pending.find((pending) => pending.command.name === LoadEarlierTurns.key);
  assert.deepInclude(next?.command.args, { cursor: "cursor-1" });
});
