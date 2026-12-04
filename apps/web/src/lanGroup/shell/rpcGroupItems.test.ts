import type { LanGroupSnapshot, LanGroupStreamItem } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { createGroupItemForwarder } from "./rpcGroupItems";

const snapshot = (lastSeq: number): LanGroupStreamItem => ({
  type: "snapshot",
  snapshot: { lastSeq } as unknown as LanGroupSnapshot,
});

function run(signals: Parameters<ReturnType<typeof createGroupItemForwarder>>[0][]) {
  const items: LanGroupStreamItem[] = [];
  const forward = createGroupItemForwarder((item) => items.push(item));
  for (const signal of signals) forward(signal);
  return items.map((item) =>
    item.type === "snapshot"
      ? `snapshot@${item.snapshot.lastSeq}`
      : item.type === "connection"
        ? item.state
        : "event",
  );
}

describe("createGroupItemForwarder", () => {
  it("leaves connected when this app loses its server, until the next snapshot", () => {
    expect(
      run([
        { type: "item", item: snapshot(4) },
        { type: "session-lost" },
        { type: "item", item: snapshot(7) },
        { type: "failed" },
        { type: "item", item: snapshot(8) },
      ]),
    ).toEqual([
      "snapshot@4",
      "connected",
      "reconnecting",
      "snapshot@7",
      "connected",
      "offline",
      "snapshot@8",
      "connected",
    ]);
  });

  it("takes the server's word on the link to the host once it gives one", () => {
    expect(
      run([
        { type: "item", item: { type: "connection", state: "reconnecting" } },
        { type: "item", item: snapshot(4) },
        { type: "item", item: { type: "connection", state: "connected" } },
      ]),
    ).toEqual(["reconnecting", "snapshot@4", "connected"]);
  });
});
