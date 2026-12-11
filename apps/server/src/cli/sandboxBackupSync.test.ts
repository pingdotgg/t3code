// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import type { SandboxBackupCredentials } from "@t3tools/contracts/sandbox";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { HttpClient, HttpClientResponse } from "effect/http";

import {
  createSandboxBackupSyncState,
  restoreSandboxFiles,
  signS3Request,
  syncSandboxFiles,
} from "./sandboxBackupSync.ts";

const TEST_CREDS: SandboxBackupCredentials = {
  AccessKeyId: "AKIA_TEST_KEY",
  SecretAccessKey: "test-secret-access-key",
  Token: "test-session-token",
  Expiration: "2026-12-12T00:00:00Z",
  Bucket: "plana-backups",
  Endpoint: "https://acct.eu.r2.cloudflarestorage.com",
  Prefix: "env-1/",
};

function makeFakeR2(initial: Record<string, string | Uint8Array> = {}, pageSize = 100) {
  const objects = new Map<string, Uint8Array>();
  for (const [key, value] of Object.entries(initial)) {
    objects.set(key, typeof value === "string" ? new TextEncoder().encode(value) : value);
  }
  const requests: Array<{ readonly method: string; readonly url: string }> = [];

  const httpClient = HttpClient.make((request) =>
    Effect.sync(() => {
      requests.push({ method: request.method, url: request.url });
      expect(request.headers.authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=AKIA_TEST_KEY\//);
      expect(request.headers["x-amz-security-token"]).toBe("test-session-token");

      const parsed = new URL(request.url);
      const bucketPrefix = `/${TEST_CREDS.Bucket}`;
      const rest = parsed.pathname.slice(bucketPrefix.length);

      if (request.method === "GET" && parsed.searchParams.get("list-type") === "2") {
        const prefix = parsed.searchParams.get("prefix") ?? "";
        const cursor = Number(parsed.searchParams.get("continuation-token") ?? "0");
        const matching = [...objects.keys()].filter((key) => key.startsWith(prefix)).sort();
        const slice = matching.slice(cursor, cursor + pageSize);
        const truncated = cursor + pageSize < matching.length;
        const escapeXml = (s: string) =>
          s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
        const xml =
          `<ListBucketResult>` +
          `<IsTruncated>${truncated ? "true" : "false"}</IsTruncated>` +
          (truncated ? `<NextContinuationToken>${cursor + pageSize}</NextContinuationToken>` : "") +
          slice.map((key) => `<Contents><Key>${escapeXml(key)}</Key></Contents>`).join("") +
          `</ListBucketResult>`;
        return HttpClientResponse.fromWeb(
          request,
          new Response(xml, { status: 200, headers: { "content-type": "application/xml" } }),
        );
      }

      const key = rest.replace(/^\/+/, "").split("/").map(decodeURIComponent).join("/");

      if (request.method === "GET") {
        const value = objects.get(key);
        if (value === undefined) {
          return HttpClientResponse.fromWeb(request, new Response("Not Found", { status: 404 }));
        }
        return HttpClientResponse.fromWeb(
          request,
          new Response(Buffer.from(value), { status: 200 }),
        );
      }

      if (request.method === "PUT") {
        const bytes =
          request.body._tag === "Uint8Array"
            ? new Uint8Array(request.body.body)
            : new Uint8Array(0);
        objects.set(key, bytes);
        return HttpClientResponse.fromWeb(request, new Response(null, { status: 200 }));
      }

      if (request.method === "DELETE") {
        objects.delete(key);
        return HttpClientResponse.fromWeb(request, new Response(null, { status: 204 }));
      }

      return HttpClientResponse.fromWeb(request, new Response("Bad Request", { status: 400 }));
    }),
  );

  return { objects, requests, httpClient };
}

describe("sandboxBackupSync", () => {
  it("signs path-style R2 requests with AWS4-HMAC-SHA256 and sorted query params", () => {
    const signed = signS3Request({
      method: "GET",
      credentials: TEST_CREDS,
      query: { prefix: "env-1/files/", "list-type": "2" },
      nowMs: Date.UTC(2026, 11, 10, 12, 0, 0),
    });
    expect(signed.url).toBe(
      "https://acct.eu.r2.cloudflarestorage.com/plana-backups?list-type=2&prefix=env-1%2Ffiles%2F",
    );
    expect(signed.headers["x-amz-date"]).toBe("20261210T120000Z");
    expect(signed.headers.authorization).toContain(
      "Credential=AKIA_TEST_KEY/20261210/auto/s3/aws4_request",
    );
    expect(signed.headers.authorization).toContain(
      "SignedHeaders=host;x-amz-content-sha256;x-amz-date;x-amz-security-token",
    );
  });

  it.effect(
    "restores paginated objects with private permissions, blocks traversal, and populates digests",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const stateDir = yield* fs.makeTempDirectoryScoped();
        const r2 = makeFakeR2(
          {
            "env-1/files/settings.json": '{"theme":"plana"}',
            "env-1/files/secrets/relay.json": '{"token":"secret"}',
            "env-1/files/attachments/a&b.txt": "hello attachment",
            "env-1/files/../escape.txt": "must not write",
          },
          2,
        );
        const syncState = createSandboxBackupSyncState();

        yield* restoreSandboxFiles({
          stateDir,
          credentials: TEST_CREDS,
          httpClient: r2.httpClient,
          syncState,
        });

        expect(NodeFS.readFileSync(NodePath.join(stateDir, "settings.json"), "utf8")).toBe(
          '{"theme":"plana"}',
        );
        expect(NodeFS.readFileSync(NodePath.join(stateDir, "secrets/relay.json"), "utf8")).toBe(
          '{"token":"secret"}',
        );
        expect(NodeFS.readFileSync(NodePath.join(stateDir, "attachments/a&b.txt"), "utf8")).toBe(
          "hello attachment",
        );
        expect(NodeFS.existsSync(NodePath.join(stateDir, "..", "escape.txt"))).toBe(false);
        expect(syncState.digests.size).toBe(3);

        // Immediately syncing with no local changes issues zero HTTP requests.
        const countBefore = r2.requests.length;
        yield* syncSandboxFiles({
          stateDir,
          credentials: TEST_CREDS,
          httpClient: r2.httpClient,
          syncState,
        });
        expect(r2.requests.length).toBe(countBefore);
      }).pipe(Effect.scoped, Effect.provide(NodeFileSystem.layer)),
  );

  it.effect(
    "incrementally uploads new/changed files, skips unchanged and SQLite files, and deletes removed files",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const stateDir = yield* fs.makeTempDirectoryScoped();
        const r2 = makeFakeR2({ "env-1/files/secrets/stale.json": "old-secret" });
        const syncState = createSandboxBackupSyncState();

        NodeFS.mkdirSync(NodePath.join(stateDir, "attachments"), { recursive: true });
        NodeFS.mkdirSync(NodePath.join(stateDir, "secrets"), { recursive: true });
        NodeFS.writeFileSync(NodePath.join(stateDir, "settings.json"), '{"v":1}');
        NodeFS.writeFileSync(NodePath.join(stateDir, "attachments/doc.bin"), "pdf-bytes");
        NodeFS.writeFileSync(NodePath.join(stateDir, "secrets/key.json"), "top-secret");
        NodeFS.writeFileSync(NodePath.join(stateDir, "statev2.sqlite"), "ignored-sqlite");
        NodeFS.writeFileSync(NodePath.join(stateDir, "secrets/partial.tmp.123"), "ignored-tmp");

        yield* syncSandboxFiles({
          stateDir,
          credentials: TEST_CREDS,
          httpClient: r2.httpClient,
          syncState,
        });

        // First sync reconciles remote inventory and removes stale objects from prior boots.
        expect([...r2.objects.keys()].sort()).toEqual([
          "env-1/files/attachments/doc.bin",
          "env-1/files/secrets/key.json",
          "env-1/files/settings.json",
        ]);
        expect(r2.requests.filter((r) => r.method === "PUT")).toHaveLength(3);
        expect(r2.requests.filter((r) => r.method === "DELETE")).toHaveLength(1);

        // Update settings.json and remove secrets/key.json; attachment stays untouched (0 PUTs for it).
        NodeFS.writeFileSync(NodePath.join(stateDir, "settings.json"), '{"v":2}');
        NodeFS.unlinkSync(NodePath.join(stateDir, "secrets/key.json"));

        const beforeSecond = r2.requests.length;
        yield* syncSandboxFiles({
          stateDir,
          credentials: TEST_CREDS,
          httpClient: r2.httpClient,
          syncState,
        });

        const secondRequests = r2.requests.slice(beforeSecond);
        expect(secondRequests.map((r) => r.method).sort()).toEqual(["DELETE", "PUT"]);
        expect(new TextDecoder().decode(r2.objects.get("env-1/files/settings.json"))).toBe(
          '{"v":2}',
        );
        expect(r2.objects.has("env-1/files/secrets/key.json")).toBe(false);
        expect(r2.objects.has("env-1/files/attachments/doc.bin")).toBe(true);
      }).pipe(Effect.scoped, Effect.provide(NodeFileSystem.layer)),
  );
});
