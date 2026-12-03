import { GuestShareId } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import { Story } from "effect/ui/testing";

import { GuestMessage, GuestView, ReadGuestEntry, SendGuestMessage } from "./GuestView.ts";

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
