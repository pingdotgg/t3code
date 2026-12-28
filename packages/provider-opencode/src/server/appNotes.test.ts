import { assert, it } from "@effect/vitest";

import {
  acceptAppNotes,
  makeAppNoteRecord,
  makeParkedAppNotes,
  offerAppNotes,
  type AppNoteRecord,
} from "./appNotes.ts";

const noted = (inboxID: string) => {
  const record = makeAppNoteRecord<number>();
  offerAppNotes(record, inboxID, [{ key: "mcp_app_item-1", text: "The user picked BLUE" }]);
  acceptAppNotes(record, inboxID, 1);
  return record;
};

it("drops the oldest parked record and leaves a loaded thread's record alone", () => {
  const parked = makeParkedAppNotes<AppNoteRecord<number>>();
  const stream = {};
  parked.park("loaded", noted("msg_loaded"), stream);
  const loaded = parked.take("loaded", stream);
  for (let index = 0; index <= 128; index++) {
    parked.park(`session-${index}`, noted(`msg_${index}`), stream);
  }
  assert.equal(loaded?.record.delivered.get("mcp_app_item-1"), "The user picked BLUE");
  assert.isUndefined(parked.take("session-0", stream));
  assert.isTrue(parked.take("session-1", stream)?.watched);
  assert.isFalse(parked.take("session-2", {})?.watched);
});
