// oxlint-disable effecttsgo/node-builtin-import -- Encrypts fixtures with the same
// OSCrypt primitives the module under test decrypts.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as NodeCrypto from "node:crypto";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as SqlClient from "effect/sql/SqlClient";

import { decryptChromiumValue, readChromiumCookieDatabase } from "./ChromiumCookies.ts";

const encryptChromium = (
  prefix: "v10" | "v11",
  value: string | Buffer,
  key: Buffer,
): Uint8Array => {
  const cipher = NodeCrypto.createCipheriv("aes-128-cbc", key, Buffer.alloc(16, 0x20));
  return Buffer.concat([Buffer.from(prefix), cipher.update(value), cipher.final()]);
};

const encryptV10 = (value: string | Buffer, key: Buffer): Uint8Array =>
  encryptChromium("v10", value, key);

const encryptWindowsV10 = (value: string | Buffer, key: Buffer): Uint8Array => {
  const nonce = Buffer.from("0123456789ab");
  const cipher = NodeCrypto.createCipheriv("aes-256-gcm", key, nonce);
  const encrypted = Buffer.concat([cipher.update(value), cipher.final()]);
  return Buffer.concat([Buffer.from("v10"), nonce, encrypted, cipher.getAuthTag()]);
};

describe("readChromiumCookieDatabase", () => {
  it("decrypts Windows v10 AES-GCM records and rejects app-bound v20 records", () => {
    const key = Buffer.from("0123456789abcdef0123456789abcdef");
    const host = ".example.test";
    const bound = Buffer.concat([
      NodeCrypto.createHash("sha256").update(host).digest(),
      Buffer.from("windows value"),
    ]);

    expect(
      decryptChromiumValue(encryptWindowsV10(bound, key), { gcmV10: key }, host, 24, "win32"),
    ).toBe("windows value");
    expect(
      decryptChromiumValue(Buffer.from("v20app-bound"), { gcmV10: key }, host, 24, "win32"),
    ).toBeNull();
    expect(
      decryptChromiumValue(
        encryptWindowsV10(bound, Buffer.alloc(32, 1)),
        { gcmV10: key },
        host,
        24,
        "win32",
      ),
    ).toBeNull();
  });

  it.effect("enforces domain binding only for schema 24 and newer", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const directory = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3code-chromium-cookies-",
      });
      const filename = `${directory}/Cookies`;
      const key = Buffer.from("0123456789abcdef");
      const boundValue = (host: string, value: string) =>
        Buffer.concat([NodeCrypto.createHash("sha256").update(host).digest(), Buffer.from(value)]);

      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`create table meta (key text primary key, value text not null)`;
        yield* sql`insert into meta values ('version', 24)`;
        yield* sql`
          create table cookies (
            host_key text not null, name text not null, value text not null,
            encrypted_value blob not null, path text not null, expires_utc integer not null,
            is_secure integer not null, is_httponly integer not null, samesite integer not null,
            top_frame_site_key text not null default ''
          )
        `;
        yield* sql`insert into cookies (host_key, name, value, encrypted_value, path, expires_utc, is_secure, is_httponly, samesite) values
          ('bound.example', 'valid', '', ${encryptV10(boundValue("bound.example", "kept"), key)}, '/', 0, 1, 0, 0)`;
        yield* sql`insert into cookies (host_key, name, value, encrypted_value, path, expires_utc, is_secure, is_httponly, samesite) values
          ('wrong.example', 'mismatch', '', ${encryptV10(boundValue("another.example", "drop"), key)}, '/', 0, 1, 0, 0)`;
        yield* sql`insert into cookies (host_key, name, value, encrypted_value, path, expires_utc, is_secure, is_httponly, samesite) values
          ('short.example', 'short', '', ${encryptV10("short value", key)}, '/', 0, 1, 0, 0)`;
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename })));

      const result = yield* readChromiumCookieDatabase(filename, { cbcV10: key }, "darwin");

      expect(result.cookies.map(({ name, value }) => ({ name, value }))).toEqual([
        { name: "valid", value: "kept" },
      ]);
      expect(result.undecryptable).toBe(2);
      expect(result.undecryptableHosts).toEqual(["wrong.example", "short.example"]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("decrypts mixed v10 and v11 cookies with their respective keys", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const directory = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3code-chromium-cookies-",
      });
      const filename = `${directory}/Cookies`;
      const cbcV10 = Buffer.from("0123456789abcdef");
      const cbcV11 = Buffer.from("fedcba9876543210");
      const boundValue = (host: string, value: string) =>
        Buffer.concat([NodeCrypto.createHash("sha256").update(host).digest(), Buffer.from(value)]);

      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`create table meta (key text primary key, value text not null)`;
        yield* sql`insert into meta values ('version', '24')`;
        yield* sql`
          create table cookies (
            host_key text not null, name text not null, value text not null,
            encrypted_value blob not null, path text not null, expires_utc integer not null,
            is_secure integer not null, is_httponly integer not null, samesite integer not null,
            top_frame_site_key text not null default ''
          )
        `;
        yield* sql`insert into cookies (host_key, name, value, encrypted_value, path, expires_utc, is_secure, is_httponly, samesite) values
          ('v10.example', 'v10-cookie', '', ${encryptChromium("v10", boundValue("v10.example", "v10 value"), cbcV10)}, '/', 0, 1, 0, 0)`;
        yield* sql`insert into cookies (host_key, name, value, encrypted_value, path, expires_utc, is_secure, is_httponly, samesite) values
          ('v11.example', 'v11-cookie', '', ${encryptChromium("v11", boundValue("v11.example", "v11 value"), cbcV11)}, '/', 0, 1, 0, 0)`;
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename })));

      const complete = yield* readChromiumCookieDatabase(filename, { cbcV10, cbcV11 }, "linux");
      expect(complete.cookies.map(({ name, value }) => ({ name, value }))).toEqual([
        { name: "v10-cookie", value: "v10 value" },
        { name: "v11-cookie", value: "v11 value" },
      ]);
      expect(complete.undecryptable).toBe(0);

      const v10Only = yield* readChromiumCookieDatabase(filename, { cbcV10 }, "linux");
      expect(v10Only.cookies.map(({ name, value }) => ({ name, value }))).toEqual([
        { name: "v10-cookie", value: "v10 value" },
      ]);
      expect(v10Only.undecryptable).toBe(1);
      expect(v10Only.undecryptableHosts).toEqual(["v11.example"]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("skips partitioned cookies without breaking pre-CHIPS schemas", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const directory = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3code-chromium-cookies-",
      });
      const legacyFilename = `${directory}/LegacyCookies`;
      const chipsFilename = `${directory}/ChipsCookies`;
      const key = Buffer.from("0123456789abcdef");

      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`create table meta (key text primary key, value integer not null)`;
        yield* sql`insert into meta values ('version', 14)`;
        yield* sql`
          create table cookies (
            host_key text not null, name text not null, value text not null,
            encrypted_value blob not null, path text not null, expires_utc integer not null,
            is_secure integer not null, is_httponly integer not null, samesite integer not null
          )
        `;
        yield* sql`insert into cookies values
          ('legacy.example', 'legacy', 'kept', ${new Uint8Array()}, '/', 0, 0, 0, 0)`;
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: legacyFilename })));

      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`create table meta (key text primary key, value integer not null)`;
        yield* sql`insert into meta values ('version', 23)`;
        yield* sql`
          create table cookies (
            host_key text not null, name text not null, value text not null,
            encrypted_value blob not null, path text not null, expires_utc integer not null,
            is_secure integer not null, is_httponly integer not null, samesite integer not null,
            top_frame_site_key text not null
          )
        `;
        yield* sql`insert into cookies values
          ('plain.example', 'plain', 'kept', ${new Uint8Array()}, '/', 0, 0, 0, 0, '')`;
        yield* sql`insert into cookies values
          ('partitioned.example', 'partitioned', 'must skip', ${new Uint8Array()}, '/', 0, 1, 0, 0, 'https://top.example')`;
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: chipsFilename })));

      const legacy = yield* readChromiumCookieDatabase(legacyFilename, { cbcV10: key }, "darwin");
      const chips = yield* readChromiumCookieDatabase(chipsFilename, { cbcV10: key }, "darwin");

      expect(legacy.cookies.map(({ name }) => name)).toEqual(["legacy"]);
      expect(legacy.undecryptable).toBe(0);
      expect(chips.cookies.map(({ name }) => name)).toEqual(["plain"]);
      expect(chips.undecryptable).toBe(1);
      expect(chips.undecryptableHosts).toEqual(["partitioned.example"]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
