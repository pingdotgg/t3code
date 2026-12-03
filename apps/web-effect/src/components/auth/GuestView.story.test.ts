import { GuestShareId, GuestStreamEvent } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Schema from "effect/Schema";
import { Head } from "effect/ui";
import { Story } from "effect/ui/testing";

import { PersistStoredValue } from "../../lib/storage.ts";
import { GuestMessage, GuestView, ReadGuestEntry, SendGuestMessage } from "./GuestView.ts";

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
});
