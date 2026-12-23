import {
  SURFACE_MEDIA_ENVELOPE_HEADER_BYTES,
  SURFACE_MEDIA_ENVELOPE_META_BYTES,
  SURFACE_MEDIA_RECORD_TYPE,
} from "@t3tools/contracts/surface";
import { describe, expect, it, vi } from "vite-plus/test";

import { connectSurfaceMediaStream, SurfaceMediaRecordParser } from "./surfaceMediaStream.ts";

function makeRecord(type: number, generation: number, timestampUs: bigint, payload: Uint8Array) {
  const buf = new Uint8Array(SURFACE_MEDIA_ENVELOPE_HEADER_BYTES + payload.byteLength);
  const view = new DataView(buf.buffer);
  view.setUint32(0, SURFACE_MEDIA_ENVELOPE_META_BYTES + payload.byteLength, false);
  view.setUint8(4, type);
  view.setUint32(5, generation, false);
  view.setBigUint64(9, timestampUs, false);
  buf.set(payload, SURFACE_MEDIA_ENVELOPE_HEADER_BYTES);
  return buf;
}

describe("SurfaceMediaRecordParser", () => {
  it("parses fragmented binary records across arbitrary chunk boundaries", () => {
    const recA = makeRecord(
      SURFACE_MEDIA_RECORD_TYPE.config,
      3,
      1000n,
      new TextEncoder().encode('{"version":1}'),
    );
    const recB = makeRecord(SURFACE_MEDIA_RECORD_TYPE.image, 3, 2000n, new Uint8Array([9, 8, 7]));
    const stream = new Uint8Array(recA.byteLength + recB.byteLength);
    stream.set(recA, 0);
    stream.set(recB, recA.byteLength);

    const parser = new SurfaceMediaRecordParser();
    const out = [
      ...parser.push(stream.slice(0, 8)),
      ...parser.push(stream.slice(8, recA.byteLength + 4)),
      ...parser.push(stream.slice(recA.byteLength + 4)),
    ];

    expect(out).toHaveLength(2);
    expect(out[0]?.type).toBe(SURFACE_MEDIA_RECORD_TYPE.config);
    expect(out[0]?.generation).toBe(3);
    expect(out[0]?.timestampUs).toBe(1000n);
    expect(out[1]?.type).toBe(SURFACE_MEDIA_RECORD_TYPE.image);
    expect(Array.from(out[1]?.payload ?? [])).toEqual([9, 8, 7]);
  });
});

describe("connectSurfaceMediaStream", () => {
  it("invokes onUnauthorized on 401 and onError on 403 without looping", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockResolvedValueOnce(new Response(null, { status: 403 }));
    try {
      const unauth = Promise.withResolvers<void>();
      const stop401 = connectSurfaceMediaStream("https://example.test/stream", {
        onUnauthorized: () => unauth.resolve(),
      });
      await unauth.promise;
      stop401();

      const err403 = Promise.withResolvers<Error>();
      const stop403 = connectSurfaceMediaStream("https://example.test/stream", {
        onError: (err) => err403.resolve(err),
      });
      expect((await err403.promise).message).toMatch(/forbidden/i);
      stop403();
      expect(fetchSpy).toHaveBeenCalledTimes(2);
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
