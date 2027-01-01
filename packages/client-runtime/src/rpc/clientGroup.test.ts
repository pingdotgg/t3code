import { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  ORCHESTRATION_V2_WS_METHODS,
  OrchestrationV2ShellStreamItem,
  OrchestrationV2ThreadShell,
  OrchestrationV2ThreadStreamItem,
} from "@t3tools/contracts/orchestrationV2";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Predicate from "effect/Predicate";
import * as RpcSchema from "effect/rpc/RpcSchema";
import * as Schema from "effect/Schema";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  v2Projection,
  v2ShellSnapshot,
  v2ThreadId,
  v2ThreadShell,
} from "../state/orchestrationV2TestFixtures.ts";
import { WsRpcClientGroup } from "./clientGroup.ts";

// The chunk decoder RpcClient derives from the rpc's stream schema.
function chunkDecoder(method: string) {
  const success = WsRpcClientGroup.requests.get(method)!.successSchema;
  if (!RpcSchema.isStreamSchema(success)) throw new Error(`${method} must stream`);
  return Schema.decodeUnknownSync(Schema.toCodecJson(Schema.NonEmptyArray(success.success)));
}
const decodeChunk = chunkDecoder(ORCHESTRATION_V2_WS_METHODS.subscribeShell);
const threadCodec = Schema.toCodecJson(OrchestrationV2ThreadShell);
const encodeThread = Schema.encodeSync(threadCodec);
const decodeThread = Schema.decodeUnknownSync(threadCodec);

// A fresh object per call, like each socket message.
const wireThread = (thread: Partial<OrchestrationV2ThreadShell>) =>
  structuredClone(encodeThread({ ...v2ThreadShell, ...thread }));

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
    const streamItemCodec = Schema.toCodecJson(OrchestrationV2ShellStreamItem);
    const encodeStreamItem = Schema.encodeSync(streamItemCodec);
    const decodeStreamItem = Schema.decodeUnknownSync(streamItemCodec);
    const id = ThreadId.make("thread-compact-client-group");
    const active: OrchestrationV2ThreadShell = {
      ...v2ThreadShell,
      id,
      lineage: { ...v2ThreadShell.lineage, rootThreadId: id },
      runningSubagentCount: 2,
    };
    const owedZero: OrchestrationV2ThreadShell = {
      ...v2ThreadShell,
      id: ThreadId.make("thread-compact-zero"),
      lineage: { ...v2ThreadShell.lineage, rootThreadId: ThreadId.make("thread-compact-zero") },
      runningSubagentCount: 0,
    };

    const makeSnapshotWire = () =>
      JSON.parse(
        JSON.stringify(
          encodeStreamItem({
            kind: "snapshot",
            snapshot: {
              ...v2ShellSnapshot,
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

describe("WsRpcClientGroup thread stream", () => {
  const contractCodec = Schema.toCodecJson(Schema.NonEmptyArray(OrchestrationV2ThreadStreamItem));
  const encodeContract = Schema.encodeSync(contractCodec);
  const decodeContract = Schema.decodeUnknownSync(contractCodec);
  const decodeClient = chunkDecoder(ORCHESTRATION_V2_WS_METHODS.subscribeThread);

  const itemBodies = [
    { type: "assistant_message", messageId: "message", text: "Done", streaming: false },
    { type: "command_execution", input: "ls", savedOutputPath: null, outputOmitted: true },
    { type: "file_change", fileName: "src/a.ts", additions: 1, deletions: 0 },
    { type: "dynamic_tool", toolName: "search", input: { id: " a ", nested: [{}] }, output: null },
    {
      type: "checkpoint",
      checkpointId: "checkpoint",
      scopeId: "scope",
      files: [{ path: " a.ts", kind: "modified", additions: 1, deletions: 0 }],
    },
  ];
  /** Rows as the server sends them, starting with those a fork inherits. */
  const wireRows = (count: number) =>
    Array.from({ length: count }, (_, position) => {
      const threadId = position < 2 ? "thread-parent" : v2ThreadId;
      return {
        position,
        visibility: position < 2 ? "inherited" : "local",
        sourceThreadId: threadId,
        sourceItemId: `item-${position}`,
        item: {
          id: `item-${position}`,
          threadId,
          runId: "run",
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: { driver: "codex", nativeId: `native-${position}`, strength: "strong" },
          parentItemId: null,
          ordinal: position,
          status: "completed",
          title: null,
          startedAt: "2026-06-20T00:00:00.000Z",
          completedAt: null,
          updatedAt: "2026-06-20T00:00:01.000Z",
          ...itemBodies[position % itemBodies.length],
        },
      };
    });
  const wireNodes = (count: number) =>
    Array.from({ length: count }, (_, position) => ({
      id: `node-${position}`,
      threadId: v2ThreadId,
      runId: "run",
      parentNodeId: null,
      rootNodeId: "node-0",
      kind: "tool_call",
      status: "completed",
      countsForRun: false,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      runtimeRequestId: null,
      checkpointScopeId: null,
      startedAt: "2026-06-20T00:00:00.000Z",
      completedAt: null,
    }));
  /** The JSON text of a message that opens a thread. */
  const openingChunk = (visibleTurnItems: unknown, nodes: unknown = wireNodes(3)) => {
    const [snapshot, ...rest] = JSON.parse(
      JSON.stringify(
        encodeContract([
          { kind: "snapshot", snapshotSequence: 7, projection: v2Projection },
          { kind: "synchronized" },
        ]),
      ),
    );
    const projection = { ...snapshot.projection, visibleTurnItems, nodes };
    return JSON.stringify([{ ...snapshot, projection }, ...rest]);
  };
  const compactIds = (chunk: string) => {
    const [snapshot, ...rest] = decodeContract(JSON.parse(chunk));
    if (snapshot.kind !== "snapshot") throw new Error("expected snapshot");
    return JSON.stringify(encodeContract([{ ...snapshot, idTable: true }, ...rest]));
  };

  it.each([ORCHESTRATION_V2_WS_METHODS.subscribeThread, WS_METHODS.peerLinksSubscribeThread])(
    "%s reads the rows of an opening thread without a codec pass per row",
    (method) => {
      const decode = chunkDecoder(method);
      // The codec trims every id it decodes; the rest of the chunk is the same in both.
      // The first decode may also check a driver that the second one reuses.
      const trims = [6, 60].map((count) => {
        const wire = JSON.parse(compactIds(openingChunk(wireRows(count), wireNodes(count))));
        using trim = vi.spyOn(String.prototype, "trim");
        decode(wire);
        return trim.mock.calls.length;
      });
      expect(
        trims[1]! - trims[0]!,
        "ids the codec decoded in 54 added visible rows and nodes",
      ).toBeLessThanOrEqual(0);
    },
  );

  it("decodes thread chunks exactly as the contract does", () => {
    const outcome = (decode: (wire: unknown) => unknown, chunk: string) => {
      try {
        return { decoded: decode(JSON.parse(chunk)) };
      } catch (error) {
        return { rejected: String(error) };
      }
    };
    const withEditedItem = (edit: object) =>
      openingChunk(
        wireRows(12).map((row, index) =>
          index === 5 ? { ...row, item: { ...row.item, ...edit } } : row,
        ),
      );
    const withEveryItem = (edit: object) =>
      openingChunk(wireRows(40).map((row) => ({ ...row, item: { ...row.item, ...edit } })));
    const compact = JSON.parse(compactIds(openingChunk(wireRows(40))));
    const screenshot = {
      type: "image",
      id: "shot",
      name: "shot.png",
      mimeType: "image/png",
      sizeBytes: 1,
    };
    const accepted = [
      openingChunk(wireRows(40)),
      JSON.stringify(compact),
      JSON.stringify([
        { ...compact[0], ids: compact[0].ids.map((id: string) => ` ${id} `) },
        { kind: "event", sequence: 8, event: { type: "future.event" } },
        {
          kind: "text-delta",
          sequence: 9,
          target: "turn-item",
          id: "item-2",
          offset: 4,
          chunk: "!",
          occurredAt: "2026-06-20T00:00:02.000Z",
        },
      ]),
      withEditedItem({ attachments: [screenshot] }),
      withEditedItem({ updatedAt: "2026-06-20T02:00:00+02:00", toolSurface: null, extra: 1 }),
      withEditedItem({ type: "future_item" }),
      withEveryItem({ extra: 1 }),
      withEveryItem({ type: "future_item" }),
      openingChunk(wireRows(6), [...wireNodes(2), { ...wireNodes(1)[0], extra: 1 }]),
    ];
    const rejected = [
      withEditedItem({ ordinal: -1 }),
      withEditedItem({ updatedAt: "2026-13-01T00:00:00.000Z" }),
      withEveryItem({ status: "future_status" }),
      openingChunk({}),
      openingChunk(wireRows(6), [{ ...wireNodes(1)[0], status: "future_status" }]),
    ];
    for (const [key, chunks] of Object.entries({ decoded: accepted, rejected })) {
      for (const chunk of chunks) {
        const expected = outcome(decodeContract, chunk);
        expect(expected).toHaveProperty(key);
        expect(outcome(decodeClient, chunk)).toEqual(expected);
      }
    }
  });
});
