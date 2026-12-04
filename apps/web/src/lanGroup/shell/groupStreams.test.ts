import {
  LAN_GROUP_SNAPSHOT_MESSAGE_LIMIT,
  type LanGroupId,
  type LanGroupMessage,
  type LanGroupMessageId,
  type LanGroupSnapshot,
  type LanGroupStreamItem,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import type { LanGroupClient } from "../client/LanGroupClient";
import { setLanGroupClientForTesting } from "../client/hooks";
import { watchLanGroup } from "./groupStreams";

const GROUP = "g" as LanGroupId;

const message = (seq: number): LanGroupMessage =>
  ({
    id: `m${seq}` as LanGroupMessageId,
    seq,
    author: { type: "system" },
    text: "",
    mentions: [],
    replyTo: null,
    card: null,
    createdAt: "2026-12-04T00:00:00.000Z",
    updatedAt: "2026-12-04T00:00:00.000Z",
  }) as LanGroupMessage;

/** A client whose one group stream the test drives by hand. */
function stubClient() {
  let emit: (item: LanGroupStreamItem) => void = () => undefined;
  let fail: (error: unknown) => void = () => undefined;
  const stop = vi.fn();
  const subscribeGroup = vi.fn<LanGroupClient["subscribeGroup"]>((_groupId, onItem, onError) => {
    emit = onItem;
    fail = onError ?? (() => undefined);
    return stop;
  });
  setLanGroupClientForTesting({ subscribeGroup } as unknown as LanGroupClient);
  return {
    subscribeGroup,
    stop,
    emit: (item: LanGroupStreamItem) => emit(item),
    fail: (error: unknown) => fail(error),
    [Symbol.dispose]: () => setLanGroupClientForTesting(null),
  };
}

describe("watchLanGroup", () => {
  it("shares one stream per group and catches a late watcher up", () => {
    using client = stubClient();
    const first = vi.fn();
    const stopFirst = watchLanGroup(GROUP, { onView: first });
    client.emit({
      type: "snapshot",
      snapshot: { messages: [message(1)], lastSeq: 1 } as unknown as LanGroupSnapshot,
    });
    const second = vi.fn();
    const errors = vi.fn();
    const stopSecond = watchLanGroup(GROUP, { onView: second, onError: errors });
    expect(client.subscribeGroup).toHaveBeenCalledTimes(1);
    expect(second.mock.calls[0]?.[0].snapshot.lastSeq).toBe(1);

    client.emit({
      type: "event",
      envelope: { seq: 2, event: { type: "message.upserted", message: message(2) } },
    });
    const [view, item, previous] = second.mock.calls.at(-1)!;
    expect(item.envelope.seq).toBe(2);
    expect(previous.snapshot.lastSeq).toBe(1);
    expect(view.snapshot.lastSeq).toBe(2);
    client.fail("refused");
    expect(errors).toHaveBeenCalledWith("refused");

    stopFirst();
    expect(client.stop).not.toHaveBeenCalled();
    stopSecond();
    expect(client.stop).toHaveBeenCalledTimes(1);
  });

  it("keeps only the newest messages of a long session", () => {
    using client = stubClient();
    const watcher = vi.fn();
    const stop = watchLanGroup(GROUP, { onView: watcher });
    client.emit({
      type: "snapshot",
      snapshot: { messages: [], lastSeq: 0 } as unknown as LanGroupSnapshot,
    });
    const total = LAN_GROUP_SNAPSHOT_MESSAGE_LIMIT * 2 + 5;
    for (let seq = 1; seq <= total; seq += 1) {
      client.emit({
        type: "event",
        envelope: { seq, event: { type: "message.upserted", message: message(seq) } },
      });
    }
    const kept = watcher.mock.calls.at(-1)![0].snapshot.messages as LanGroupMessage[];
    expect(kept).toHaveLength(LAN_GROUP_SNAPSHOT_MESSAGE_LIMIT * 2);
    expect(kept.at(-1)?.seq).toBe(total);
    stop();
  });
});
