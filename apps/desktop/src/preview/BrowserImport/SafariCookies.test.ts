import { assert, describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as PlatformError from "effect/PlatformError";

import { parseBinaryCookies, readSafariCookies } from "./SafariCookies.ts";

const APPLE_EPOCH_OFFSET_SECONDS = 978_307_200;

interface FixtureCookie {
  readonly domain: string;
  readonly name: string;
  readonly path: string;
  readonly value: string;
  readonly flags: number;
  readonly expiry: number;
}

function encodeCookie(cookie: FixtureCookie): Buffer {
  const strings = [cookie.domain, cookie.name, cookie.path, cookie.value];
  const headerSize = 56;
  const offsets: number[] = [];
  let cursor = headerSize;
  for (const value of strings) {
    offsets.push(cursor);
    cursor += Buffer.byteLength(value) + 1;
  }
  const size = cursor;

  const buffer = Buffer.alloc(size);
  buffer.writeUInt32LE(size, 0);
  buffer.writeUInt32LE(0, 4);
  buffer.writeUInt32LE(cookie.flags, 8);
  buffer.writeUInt32LE(0, 12);
  buffer.writeUInt32LE(offsets[0]!, 16);
  buffer.writeUInt32LE(offsets[1]!, 20);
  buffer.writeUInt32LE(offsets[2]!, 24);
  buffer.writeUInt32LE(offsets[3]!, 28);
  buffer.writeUInt32LE(0, 32);
  buffer.writeUInt32LE(0, 36);
  buffer.writeDoubleLE(cookie.expiry, 40);
  buffer.writeDoubleLE(0, 48);
  strings.forEach((value, index) => {
    buffer.write(value, offsets[index]!, "utf8");
  });
  return buffer;
}

function encodeBinaryCookies(cookies: ReadonlyArray<FixtureCookie>): Buffer {
  const encoded = cookies.map(encodeCookie);
  const headerSize = 12 + encoded.length * 4;
  const offsets: number[] = [];
  let cursor = headerSize;
  for (const cookie of encoded) {
    offsets.push(cursor);
    cursor += cookie.length;
  }

  const page = Buffer.alloc(cursor);
  page.writeUInt32BE(0x0000_0100, 0);
  page.writeUInt32LE(encoded.length, 4);
  offsets.forEach((offset, index) => page.writeUInt32LE(offset, 8 + index * 4));
  encoded.forEach((cookie, index) => cookie.copy(page, offsets[index]!));

  const header = Buffer.alloc(8 + 4);
  header.write("cook", 0, "latin1");
  header.writeUInt32BE(1, 4);
  header.writeUInt32BE(page.length, 8);
  return Buffer.concat([header, page]);
}

describe("parseBinaryCookies", () => {
  it("reads Safari's format and rebases its 2001 epoch", () => {
    const file = encodeBinaryCookies([
      {
        domain: ".apple.com",
        name: "session",
        path: "/",
        value: "abc",
        flags: 0x1 | 0x4,
        expiry: 800_000_000,
      },
      {
        domain: "example.test",
        name: "plain",
        path: "/app",
        value: "v",
        flags: 0,
        expiry: 0,
      },
    ]);

    expect(parseBinaryCookies(file)).toEqual([
      {
        url: "https://apple.com/",
        name: "session",
        value: "abc",
        domain: ".apple.com",
        path: "/",
        secure: true,
        httpOnly: true,
        expirationDate: 800_000_000 + APPLE_EPOCH_OFFSET_SECONDS,
        sameSite: "lax",
      },
      {
        url: "http://example.test/app",
        name: "plain",
        value: "v",
        domain: undefined,
        path: "/app",
        secure: false,
        httpOnly: false,
        expirationDate: undefined,
        sameSite: "lax",
      },
    ]);
  });

  it("reads cookies spread across multiple pages", () => {
    const first = encodeBinaryCookies([
      { domain: "a.test", name: "one", path: "/", value: "1", flags: 0, expiry: 1 },
    ]);
    const second = encodeBinaryCookies([
      { domain: "b.test", name: "two", path: "/", value: "2", flags: 0, expiry: 1 },
    ]);
    const firstPage = first.subarray(12);
    const secondPage = second.subarray(12);
    const header = Buffer.alloc(16);
    header.write("cook", 0, "latin1");
    header.writeUInt32BE(2, 4);
    header.writeUInt32BE(firstPage.length, 8);
    header.writeUInt32BE(secondPage.length, 12);

    const parsed = parseBinaryCookies(Buffer.concat([header, firstPage, secondPage]));

    expect(parsed.map((cookie) => cookie.name)).toEqual(["one", "two"]);
  });

  it("accepts the checksum and property-list trailer Safari writes", () => {
    const file = encodeBinaryCookies([
      { domain: "a.test", name: "c", path: "/", value: "v", flags: 0, expiry: 0 },
    ]);
    const checksum = Buffer.alloc(8);
    const plist = Buffer.from("bplist00 stub");
    const plistLength = Buffer.alloc(4);
    plistLength.writeUInt32BE(plist.length, 0);

    expect(parseBinaryCookies(Buffer.concat([file, checksum]))).toHaveLength(1);
    expect(parseBinaryCookies(Buffer.concat([file, checksum, plistLength, plist]))).toHaveLength(1);
  });

  it("accepts records in any table order but rejects records that overlap", () => {
    const file = encodeBinaryCookies([
      { domain: "a.test", name: "one", path: "/", value: "1", flags: 0, expiry: 0 },
      { domain: "a.test", name: "two", path: "/", value: "2", flags: 0, expiry: 0 },
      { domain: "a.test", name: "three", path: "/", value: "3", flags: 0, expiry: 0 },
    ]);
    const offsetTable = 12 + 8;
    const [first, second, third] = [0, 4, 8].map((at) => file.readUInt32LE(offsetTable + at));
    const withOffsets = (offsets: ReadonlyArray<number>) => {
      const copy = Buffer.from(file);
      offsets.forEach((offset, index) => copy.writeUInt32LE(offset, offsetTable + index * 4));
      return copy;
    };

    expect(
      parseBinaryCookies(withOffsets([third!, first!, second!])).map((cookie) => cookie.name),
    ).toEqual(["three", "one", "two"]);
    expect(() => parseBinaryCookies(withOffsets([third!, first!, third!]))).toThrow();
  });

  it("normalizes relative paths, skips bare-dot hosts, and clears non-finite expiries", () => {
    const file = encodeBinaryCookies([
      { domain: ".", name: "dot", path: "/", value: "v", flags: 0x1, expiry: 0 },
      {
        domain: "example.test",
        name: "inf",
        path: "app",
        value: "v",
        flags: 0x1,
        expiry: Number.POSITIVE_INFINITY,
      },
      {
        domain: "example.test",
        name: "nan",
        path: "",
        value: "v",
        flags: 0x1,
        expiry: Number.NaN,
      },
    ]);

    expect(
      parseBinaryCookies(file).map(({ name, url, path, expirationDate }) => ({
        name,
        url,
        path,
        expirationDate,
      })),
    ).toEqual([
      { name: "inf", url: "https://example.test/app", path: "/app", expirationDate: undefined },
      { name: "nan", url: "https://example.test/", path: "/", expirationDate: undefined },
    ]);
  });
});

describe("readSafariCookies", () => {
  it.effect("reports a TCC denial as a permission the user can grant", () =>
    Effect.gen(function* () {
      const denied = PlatformError.systemError({
        _tag: "Unknown",
        module: "FileSystem",
        method: "readFile",
        pathOrDescriptor: "/protected/Cookies.binarycookies",
        cause: Object.assign(new Error("operation not permitted"), { code: "EPERM" }),
      });

      const error = yield* readSafariCookies("/protected/Cookies.binarycookies").pipe(
        Effect.flip,
        Effect.provide(FileSystem.layerNoop({ readFile: () => Effect.fail(denied) })),
      );

      assert.equal(error.reason, "needsFullDiskAccess");
    }),
  );
});
