import {
  ORCHESTRATION_V2_WS_METHODS,
  OrchestrationV2ThreadShell,
  ThreadId,
} from "@t3tools/contracts";
import * as Predicate from "effect/Predicate";
import { RpcSchema } from "effect/rpc";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { v2ThreadShell } from "../state/orchestrationV2TestFixtures.ts";
import { WsRpcClientGroup } from "./clientGroup.ts";

const shellSuccess = WsRpcClientGroup.requests.get(
  ORCHESTRATION_V2_WS_METHODS.subscribeShell,
)!.successSchema;
if (!RpcSchema.isStreamSchema(shellSuccess)) throw new Error("subscribeShell must stream");
// The chunk decoder RpcClient derives from the rpc's stream schema.
const decodeChunk = Schema.decodeUnknownSync(
  Schema.toCodecJson(Schema.NonEmptyArray(shellSuccess.success)),
);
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
  it("reuses the decoded thread for an identical payload", () => {
    const id = ThreadId.make("thread-identical");
    const first = decodeThreadUpdated(wireThread({ id }));
    expect(first).toEqual(decodeThread(wireThread({ id })));
    expect(decodeThreadUpdated(wireThread({ id }))).toBe(first);
  });

  it("decodes a payload with a changed field", () => {
    const id = ThreadId.make("thread-changed");
    const first = decodeThreadUpdated(wireThread({ id }));
    const renamed = decodeThreadUpdated(wireThread({ id, title: "Renamed" }));
    expect(renamed).not.toBe(first);
    expect(renamed).toEqual(decodeThread(wireThread({ id, title: "Renamed" })));
  });

  it("rejects an invalid payload for a remembered thread", () => {
    const id = ThreadId.make("thread-invalid");
    decodeThreadUpdated(wireThread({ id }));
    expect(() => decodeThreadUpdated({ id })).toThrow();
  });
});
