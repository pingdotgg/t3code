import { describe, expect, it } from "@effect/vitest";
import * as Result from "effect/Result";

import {
  CABRICODE_TUNNEL_CHUNK_BYTES,
  CABRICODE_TUNNEL_MAX_FRAME_BYTES,
  cabriCodeConnectorTokenGeneration,
  type CabriCodeTunnelFrame,
  decodeCabriCodeTunnelFrame,
  encodeCabriCodeTunnelFrame,
  sendableCabriCodeTunnelClose,
} from "./cabricodeTunnel.ts";

const encode = (frame: CabriCodeTunnelFrame) =>
  Result.getOrThrow(encodeCabriCodeTunnelFrame(frame));
const reasonOf = (result: ReturnType<typeof decodeCabriCodeTunnelFrame>) =>
  Result.isFailure(result) ? result.failure.reason : "decoded";
const decodeReason = (bytes: ReadonlyArray<number>) =>
  reasonOf(decodeCabriCodeTunnelFrame(Uint8Array.from(bytes)));
const json = (type: number, payload: unknown) => [
  type,
  0,
  0,
  0,
  1,
  ...new TextEncoder().encode(JSON.stringify(payload)),
];

describe("cabricode tunnel frames", () => {
  it.each<CabriCodeTunnelFrame>([
    {
      type: "http.open",
      streamId: 1,
      method: "POST",
      path: "/api/upload?name=a%20b",
      headers: [["content-type", "text/plain"]],
    },
    {
      type: "http.response",
      streamId: 0xffff_ffff,
      status: 200,
      headers: [
        ["set-cookie", "a=1"],
        ["set-cookie", "b=2"],
        ["x-latin1", "caf\u00e9"],
      ],
    },
    { type: "http.chunk", streamId: 2, data: Uint8Array.from([0, 255, 10, 13]) },
    { type: "http.end", streamId: 2 },
    { type: "http.abort", streamId: 2, code: "origin_unreachable" },
    { type: "ws.open", streamId: 3, path: "/ws", headers: [], protocols: ["t3"] },
    { type: "ws.opened", streamId: 3, protocol: null },
    {
      type: "ws.frame",
      streamId: 3,
      binary: false,
      final: false,
      data: new TextEncoder().encode("h\u00e9"),
    },
    { type: "ws.frame", streamId: 3, binary: true, final: true, data: new Uint8Array() },
    { type: "ws.close", streamId: 3, code: 1000, reason: "done" },
    { type: "ping" },
    { type: "pong" },
    {
      type: "welcome",
      hostname: "abc.tunnels.example.com",
      heartbeatMs: 20_000,
      maxFrameBytes: 262_144,
      initialWindowBytes: 262_144,
    },
    { type: "window", streamId: 3, credit: 0xffff_ffff },
  ])("round-trips $type", (frame) => {
    expect(Result.getOrThrow(decodeCabriCodeTunnelFrame(encode(frame)))).toEqual(frame);
  });

  it("keeps the documented wire layout", () => {
    const data = Uint8Array.from([7, 8]);
    expect([...encode({ type: "http.chunk", streamId: 0x01020304, data })]).toEqual([
      3, 1, 2, 3, 4, 7, 8,
    ]);
    expect([...encode({ type: "ws.frame", streamId: 5, binary: true, final: true, data })]).toEqual(
      [8, 0, 0, 0, 5, 3, 7, 8],
    );
    expect([...encode({ type: "ping" })]).toEqual([10, 0, 0, 0, 0]);
    expect([...encode({ type: "window", streamId: 6, credit: 258 })]).toEqual([
      13, 0, 0, 0, 6, 0, 0, 1, 2,
    ]);
  });

  it("decodes a frame inside a pooled buffer without copying its body", () => {
    const frame = encode({ type: "http.chunk", streamId: 9, data: Uint8Array.from([1, 2]) });
    const pool = new Uint8Array(32).fill(0xee);
    pool.set(frame, 11);
    const decoded = Result.getOrThrow(
      decodeCabriCodeTunnelFrame(pool.subarray(11, 11 + frame.byteLength)),
    );
    if (decoded.type !== "http.chunk") throw new Error("Expected a chunk");
    expect(decoded.streamId).toBe(9);
    expect([...decoded.data]).toEqual([1, 2]);
    expect(decoded.data.buffer).toBe(pool.buffer);
  });

  // The host resolves these against its loopback origin, where URL parsers read another host.
  it.each([
    "http://evil.example/",
    "//evil.example/",
    "/\\evil.example/",
    "/\t/evil.example/",
    "relative",
    "",
  ])("refuses a path that could leave the loopback origin: %j", (path) => {
    expect(decodeReason(json(1, { method: "GET", path, headers: [] }))).toBe("invalid_payload");
    expect(decodeReason(json(6, { path, headers: [], protocols: [] }))).toBe("invalid_payload");
    expect(
      Result.isFailure(
        encodeCabriCodeTunnelFrame({
          type: "http.open",
          streamId: 1,
          method: "GET",
          path,
          headers: [],
        }),
      ),
    ).toBe(true);
  });

  it.each([
    ["x-a", "1\r\nx-injected: 1"],
    ["x-a: 1\r\nx-b", "1"],
    ["", "1"],
    // Written as latin1, these become a carriage return and a line feed.
    ["x-a", "\u010d\u010a"],
    ["x-a", "\u007f"],
  ])("refuses header injection through %j: %j", (name, value) => {
    expect(decodeReason(json(1, { method: "GET", path: "/", headers: [[name, value]] }))).toBe(
      "invalid_payload",
    );
  });

  it("refuses malformed frames", () => {
    expect(decodeReason([])).toBe("truncated");
    expect(decodeReason([3, 0, 0, 0])).toBe("truncated");
    expect(decodeReason([8, 0, 0, 0, 1])).toBe("truncated");
    expect(decodeReason([0, 0, 0, 0, 1])).toBe("unknown_type");
    expect(decodeReason([14, 0, 0, 0, 1])).toBe("unknown_type");
    expect(decodeReason([3, 0, 0, 0, 0])).toBe("invalid_stream_id");
    expect(decodeReason([10, 0, 0, 0, 1])).toBe("invalid_stream_id");
    expect(decodeReason([12, 0, 0, 0, 1])).toBe("invalid_stream_id");
    expect(decodeReason([13, 0, 0, 0, 0, 0, 0, 0, 1])).toBe("invalid_stream_id");
    expect(decodeReason([13, 0, 0, 0, 1, 0, 0, 1])).toBe("invalid_payload");
    expect(decodeReason([13, 0, 0, 0, 1, 0, 0, 0, 0])).toBe("invalid_payload");
    expect(decodeReason([4, 0, 0, 0, 1, 9])).toBe("invalid_payload");
    expect(decodeReason([8, 0, 0, 0, 1, 4])).toBe("invalid_payload");
    expect(decodeReason([1, 0, 0, 0, 1, 0x7b])).toBe("invalid_payload");
    expect(decodeReason([1, 0, 0, 0, 1, 0xff])).toBe("invalid_payload");
  });

  it("bounds frame size both ways", () => {
    const chunk = (size: number): CabriCodeTunnelFrame => ({
      type: "http.chunk",
      streamId: 1,
      data: new Uint8Array(size),
    });
    expect(Result.isSuccess(encodeCabriCodeTunnelFrame(chunk(CABRICODE_TUNNEL_CHUNK_BYTES)))).toBe(
      true,
    );
    expect(
      reasonOf(decodeCabriCodeTunnelFrame(new Uint8Array(CABRICODE_TUNNEL_MAX_FRAME_BYTES + 1))),
    ).toBe("too_large");
    expect(
      Result.isFailure(encodeCabriCodeTunnelFrame(chunk(CABRICODE_TUNNEL_MAX_FRAME_BYTES))),
    ).toBe(true);
  });
});

it("reads the generation from a connector token, and from nothing else", () => {
  expect(cabriCodeConnectorTokenGeneration("cctun_12_a-B_9")).toBe(12);
  for (const token of ["cctun_0_a", "cctun_01_a", "cctun_1_", "eyJhIjoiYiJ9", " cctun_1_a"]) {
    expect(cabriCodeConnectorTokenGeneration(token)).toBeNull();
  }
});

it("turns any received close into one that may be sent", () => {
  const codeOf = (code: number) => sendableCabriCodeTunnelClose(code, "")[0];
  for (const code of [1000, 1001, 1003, 1007, 1011, 3000, 4999]) expect(codeOf(code)).toBe(code);
  expect(codeOf(1005)).toBe(1000);
  for (const code of [999, 1004, 1006, 1012, 1015, 2999, 5000]) expect(codeOf(code)).toBe(1011);

  const reasonOf = (reason: string) => sendableCabriCodeTunnelClose(1000, reason)[1];
  expect(reasonOf("a".repeat(123))).toBe("a".repeat(123));
  expect(reasonOf("a".repeat(124))).toBe("a".repeat(123));
  expect(reasonOf(`${"a".repeat(122)}\u00e9`)).toBe("a".repeat(122));
  expect(reasonOf(`${"a".repeat(120)}\u{1f600}`)).toBe("a".repeat(120));
  expect(reasonOf(`${"a".repeat(119)}\u{1f600}b`)).toBe(`${"a".repeat(119)}\u{1f600}`);
});
