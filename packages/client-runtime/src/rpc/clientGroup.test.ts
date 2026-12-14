import {
  ORCHESTRATION_WS_METHODS,
  OrchestrationShellStreamItem,
  OrchestrationThreadShell,
  ThreadId,
} from "@t3tools/contracts";
import * as Predicate from "effect/Predicate";
import { RpcSchema } from "effect/rpc";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { fixtureShellSnapshot, fixtureThreadShell } from "../state/orchestrationTestFixtures.ts";
import { WsRpcClientGroup } from "./clientGroup.ts";

const shellSuccess = WsRpcClientGroup.requests.get(
  ORCHESTRATION_WS_METHODS.subscribeShell,
)!.successSchema;
if (!RpcSchema.isStreamSchema(shellSuccess)) throw new Error("subscribeShell must stream");
// The chunk decoder RpcClient derives from the rpc's stream schema.
const decodeChunk = Schema.decodeUnknownSync(
  Schema.toCodecJson(Schema.NonEmptyArray(shellSuccess.success)),
);
const threadCodec = Schema.toCodecJson(OrchestrationThreadShell);
const encodeThread = Schema.encodeSync(threadCodec);
const decodeThread = Schema.decodeUnknownSync(threadCodec);

// A fresh object per call, like each socket message.
const wireThread = (thread: Partial<OrchestrationThreadShell>) =>
  structuredClone(encodeThread({ ...fixtureThreadShell, ...thread }));

function decodeThreadUpdated(thread: unknown) {
  const [item] = decodeChunk([{ kind: "thread.updated", sequence: 1, location: "active", thread }]);
  return Predicate.hasProperty(item, "thread") ? item.thread : undefined;
}

describe("WsRpcClientGroup shell stream", () => {
  it("reuses the decoded thread only while the payload is identical and valid", () => {
    const id = ThreadId.make("thread-remembered");
    const first = decodeThreadUpdated(wireThread({ id }));
    expect(first).toEqual(decodeThread(wireThread({ id })));
    expect(decodeThreadUpdated(wireThread({ id }))).toBe(first);

    const renamed = decodeThreadUpdated(wireThread({ id, title: "Renamed" }));
    expect(renamed).not.toBe(first);
    expect(renamed).toEqual(decodeThread(wireThread({ id, title: "Renamed" })));

    expect(() => decodeThreadUpdated({ id })).toThrow();
  });

  it("decodes synchronized markers with and without throughSequence", () => {
    expect(
      decodeChunk([{ kind: "synchronized" }, { kind: "synchronized", throughSequence: 10_900 }]),
    ).toEqual([{ kind: "synchronized" }, { kind: "synchronized", throughSequence: 10_900 }]);
  });

  it("decodes compact shell snapshots, compact thread.updated with reuse, thread.patched, and cursor", () => {
    const streamItemCodec = Schema.toCodecJson(OrchestrationShellStreamItem);
    const encodeStreamItem = Schema.encodeSync(streamItemCodec);
    const decodeStreamItem = Schema.decodeUnknownSync(streamItemCodec);
    const id = ThreadId.make("thread-compact-client-group");
    const active: OrchestrationThreadShell = {
      ...fixtureThreadShell,
      id,
      lineage: { ...fixtureThreadShell.lineage, rootThreadId: id },
      runningSubagentCount: 2,
    };
    const owedZero: OrchestrationThreadShell = {
      ...fixtureThreadShell,
      id: ThreadId.make("thread-compact-zero"),
      lineage: {
        ...fixtureThreadShell.lineage,
        rootThreadId: ThreadId.make("thread-compact-zero"),
      },
      runningSubagentCount: 0,
    };

    const makeSnapshotWire = () =>
      JSON.parse(
        JSON.stringify(
          encodeStreamItem({
            kind: "snapshot",
            snapshot: {
              ...fixtureShellSnapshot,
              snapshotSequence: 7,
              threads: [active, owedZero],
            },
            compactShell: true,
            idTable: true,
          }),
        ),
      );
    const snapshotWire = makeSnapshotWire();
    expect(snapshotWire.compactShell).toBe(true);
    expect(Array.isArray(snapshotWire.ids)).toBe(true);
    const [decodedSnapshot] = decodeChunk([snapshotWire]);
    const expectedSnapshot = decodeStreamItem(makeSnapshotWire());
    expect(decodedSnapshot).toEqual(expectedSnapshot);
    if (expectedSnapshot.kind !== "snapshot") throw new Error("expected snapshot");
    expect(expectedSnapshot.snapshot.threads[0]?.runningSubagentCount).toBe(2);
    expect(expectedSnapshot.snapshot.threads[1]?.runningSubagentCount).toBe(0);

    const compactUpdateWire = () =>
      JSON.parse(
        JSON.stringify(
          encodeStreamItem({
            kind: "thread.updated",
            sequence: 8,
            location: "active",
            thread: active,
            compactShell: true,
          }),
        ),
      );
    const firstWire = compactUpdateWire();
    expect(firstWire.compactShell).toBe(true);
    const [firstUpdate] = decodeChunk([firstWire]);
    const [secondUpdate] = decodeChunk([compactUpdateWire()]);
    expect(firstUpdate).toEqual(decodeStreamItem(compactUpdateWire()));
    expect(Predicate.hasProperty(firstUpdate, "thread") ? firstUpdate.thread : undefined).toBe(
      Predicate.hasProperty(secondUpdate, "thread") ? secondUpdate.thread : undefined,
    );

    expect(
      decodeChunk([
        {
          kind: "thread.patched",
          sequence: 9,
          location: "active",
          threadId: id,
          patch: { runningSubagentCount: 0 },
        },
        { kind: "cursor", sequence: 10 },
      ]),
    ).toEqual([
      {
        kind: "thread.patched",
        sequence: 9,
        location: "active",
        threadId: id,
        patch: { runningSubagentCount: 0 },
      },
      { kind: "cursor", sequence: 10 },
    ]);
  });
});
