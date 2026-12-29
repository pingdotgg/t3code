import { describe, expect, it } from "vite-plus/test";

import { authenticatorDataFromAttestation } from "./PasskeyAttestation.ts";

const text = (value: string) => {
  const encoded = Buffer.from(value, "utf8");
  return [0x60 + encoded.length, ...encoded];
};

const bytes = (value: ReadonlyArray<number>) => [0x40 + value.length, ...value];

describe("authenticatorDataFromAttestation", () => {
  it("extracts authData from indefinite-length CBOR maps, arrays, and chunked strings", () => {
    const indefinite = new Uint8Array([
      0xbf,
      ...text("fmt"),
      0x7f,
      ...text("pa"),
      ...text("cked"),
      0xff,
      ...text("attStmt"),
      0xbf,
      ...text("x5c"),
      0x9f,
      0x5f,
      ...bytes([0xaa, 0xbb]),
      ...bytes([0xcc]),
      0xff,
      0xff,
      0xff,
      0x7f,
      ...text("auth"),
      ...text("Data"),
      0xff,
      0x5f,
      ...bytes([1, 2]),
      ...bytes([3, 4]),
      0xff,
      0xff,
    ]);

    expect(authenticatorDataFromAttestation(indefinite)).toEqual(new Uint8Array([1, 2, 3, 4]));
  });

  it("extracts empty chunked authData and skips 8-byte floats and integers in other entries", () => {
    const attestation = new Uint8Array([
      0xa4,
      ...text("float64"),
      0xfb,
      0x3f,
      0xf0,
      0x00,
      0x00,
      0x00,
      0x00,
      0x00,
      0x00,
      ...text("uint64"),
      0x1b,
      0xff,
      0xff,
      0xff,
      0xff,
      0xff,
      0xff,
      0xff,
      0xff,
      ...text("tag64"),
      0xdb,
      0xff,
      0xff,
      0xff,
      0xff,
      0xff,
      0xff,
      0xff,
      0xff,
      0x00,
      ...text("authData"),
      0x5f,
      0xff,
    ]);

    expect(authenticatorDataFromAttestation(attestation)).toEqual(new Uint8Array([]));
  });

  it("skips non-text and BOM-prefixed top-level map keys before authData", () => {
    const attestation = new Uint8Array([
      0xa5,
      0x01,
      ...text("int-key"),
      ...bytes([0xde, 0xad]),
      0x9f,
      0x01,
      0x02,
      0xff,
      0x82,
      0x01,
      0x02,
      0xbf,
      ...text("k"),
      0x03,
      0xff,
      ...text("\uFEFFauthData"),
      ...bytes([9, 9]),
      ...text("authData"),
      ...bytes([5, 6, 7, 8]),
    ]);

    expect(authenticatorDataFromAttestation(attestation)).toEqual(new Uint8Array([5, 6, 7, 8]));
  });

  it("rejects malformed indefinite-length CBOR items and stray break stop codes", () => {
    const malformedCases = [
      // Unterminated top-level indefinite map
      new Uint8Array([0xbf, ...text("authData"), ...bytes([1, 2])]),
      // Odd key/value pair in top-level indefinite map (break where value expected)
      new Uint8Array([0xbf, ...text("authData"), ...bytes([1, 2]), ...text("fmt"), 0xff]),
      // Odd key/value pair in nested indefinite map
      new Uint8Array([
        0xa2,
        ...text("attStmt"),
        0xbf,
        ...text("k"),
        0xff,
        ...text("authData"),
        ...bytes([1]),
      ]),
      // Unterminated indefinite array inside skipped value
      new Uint8Array([0xa2, ...text("attStmt"), 0x9f, 0x01, ...text("authData"), ...bytes([1])]),
      // Mismatched chunk type inside chunked byte string (text chunk inside bstr)
      new Uint8Array([0xa1, ...text("authData"), 0x5f, ...text("ab"), 0xff]),
      // Mismatched chunk type inside chunked text string (bstr chunk inside tstr)
      new Uint8Array([
        0xa2,
        ...text("fmt"),
        0x7f,
        ...bytes([1]),
        0xff,
        ...text("authData"),
        ...bytes([1]),
      ]),
      // Nested indefinite chunk inside chunked byte string (disallowed by RFC 8949 §3.2.3)
      new Uint8Array([0xa1, ...text("authData"), 0x5f, 0x5f, ...bytes([1]), 0xff, 0xff]),
      // Unterminated chunked byte string
      new Uint8Array([0xa1, ...text("authData"), 0x5f, ...bytes([1, 2])]),
      // Stray break stop code inside definite array
      new Uint8Array([0xa2, ...text("attStmt"), 0x81, 0xff, ...text("authData"), ...bytes([1])]),
      // Invalid info === 31 on non-indefinite major types (0, 1, 6)
      new Uint8Array([0xa2, ...text("bad"), 0x1f, ...text("authData"), ...bytes([1])]),
      new Uint8Array([0xa2, ...text("bad"), 0x3f, ...text("authData"), ...bytes([1])]),
      new Uint8Array([0xa2, ...text("bad"), 0xdf, 0x00, ...text("authData"), ...bytes([1])]),
      // Duplicate authData keys
      new Uint8Array([
        0xa2,
        ...text("authData"),
        ...bytes([1]),
        ...text("authData"),
        ...bytes([2]),
      ]),
      // BOM-prefixed authData key must not match canonical authData
      new Uint8Array([0xa1, ...text("\uFEFFauthData"), ...bytes([1, 2])]),
      // Trailing bytes after definite and indefinite top-level maps
      new Uint8Array([0xa1, ...text("authData"), ...bytes([1, 2]), 0x00]),
      new Uint8Array([0xa1, ...text("authData"), ...bytes([1, 2]), 0xff]),
      new Uint8Array([0xbf, ...text("authData"), ...bytes([1, 2]), 0xff, 0x00]),
      new Uint8Array([0xbf, ...text("authData"), ...bytes([1, 2]), 0xff, 0xff]),
    ];

    for (const payload of malformedCases) {
      expect(authenticatorDataFromAttestation(payload)).toBeUndefined();
    }
  });

  it("rejects 8-byte info === 27 lengths exceeding Number.MAX_SAFE_INTEGER", () => {
    const unsafeLen = [0x00, 0x20, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00];
    const maxUint64 = [0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff];

    // Overflowed top-level map header even when followed by valid authData entry
    expect(
      authenticatorDataFromAttestation(
        new Uint8Array([0xbb, ...unsafeLen, ...text("authData"), ...bytes([1, 2, 3, 4])]),
      ),
    ).toBeUndefined();
    expect(
      authenticatorDataFromAttestation(
        new Uint8Array([0xbb, ...maxUint64, ...text("authData"), ...bytes([1, 2, 3, 4])]),
      ),
    ).toBeUndefined();
    // Overflowed byte-string, text-string, and array lengths
    expect(
      authenticatorDataFromAttestation(
        new Uint8Array([0xa1, ...text("authData"), 0x5b, ...unsafeLen]),
      ),
    ).toBeUndefined();
    expect(
      authenticatorDataFromAttestation(
        new Uint8Array([
          0xa2,
          ...text("fmt"),
          0x7b,
          ...unsafeLen,
          ...text("authData"),
          ...bytes([1]),
        ]),
      ),
    ).toBeUndefined();
    expect(
      authenticatorDataFromAttestation(
        new Uint8Array([
          0xa2,
          ...text("attStmt"),
          0x9b,
          ...unsafeLen,
          ...text("authData"),
          ...bytes([1]),
        ]),
      ),
    ).toBeUndefined();

    // Safe 8-byte length still decodes cleanly
    const safe8Byte = new Uint8Array([
      0xa1,
      ...text("authData"),
      0x5b,
      0x00,
      0x00,
      0x00,
      0x00,
      0x00,
      0x00,
      0x00,
      0x03,
      9,
      8,
      7,
    ]);
    expect(authenticatorDataFromAttestation(safe8Byte)).toEqual(new Uint8Array([9, 8, 7]));
  });

  it("returns undefined instead of throwing RangeError on deeply nested CBOR", () => {
    const depth = 20_000;
    const nestedArrays = new Uint8Array(1 + 2 + depth + 1);
    nestedArrays[0] = 0xa1;
    nestedArrays[1] = 0x61;
    nestedArrays[2] = 0x61;
    nestedArrays.fill(0x81, 3, 3 + depth);
    nestedArrays[3 + depth] = 0x00;

    const nestedTags = new Uint8Array(1 + 2 + depth + 1);
    nestedTags[0] = 0xa1;
    nestedTags[1] = 0x61;
    nestedTags[2] = 0x61;
    nestedTags.fill(0xc0, 3, 3 + depth);
    nestedTags[3 + depth] = 0x00;

    const nestedNonTextKey = new Uint8Array(1 + depth + 2);
    nestedNonTextKey[0] = 0xa1;
    nestedNonTextKey.fill(0x9f, 1, 1 + depth);
    nestedNonTextKey[1 + depth] = 0x00;
    nestedNonTextKey[2 + depth] = 0x00;

    expect(authenticatorDataFromAttestation(nestedArrays)).toBeUndefined();
    expect(authenticatorDataFromAttestation(nestedTags)).toBeUndefined();
    expect(authenticatorDataFromAttestation(nestedNonTextKey)).toBeUndefined();
  });
});
