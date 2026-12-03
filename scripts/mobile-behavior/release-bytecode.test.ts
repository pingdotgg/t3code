// @effect-diagnostics nodeBuiltinImport:off - tests bytecode caching and seed fingerprinting on disk.
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { fingerprintSeedFile } from "./environment.ts";
import {
  releaseBundlePath,
  releaseMinifyEnabled,
  serveReleaseBytecode,
} from "./release-bytecode.ts";
import { freePort } from "./route.ts";

it("defaults release minification to true unless T3_RELEASE_MINIFY=0 and parameterizes platform", () => {
  expect(releaseMinifyEnabled({})).toBe(true);
  expect(releaseMinifyEnabled({ T3_RELEASE_MINIFY: "1" })).toBe(true);
  expect(releaseMinifyEnabled({ T3_RELEASE_MINIFY: "0" })).toBe(false);

  expect(releaseBundlePath({ platform: "ios", minify: true })).toContain(
    "platform=ios&dev=false&hot=false&minify=true",
  );
  expect(releaseBundlePath({ platform: "android", minify: true })).toContain(
    "platform=android&dev=false&hot=false&minify=true",
  );
  expect(releaseBundlePath({ platform: "android", minify: false })).toContain(
    "platform=android&dev=false&hot=false&minify=false",
  );
});

it("fingerprints seed databases by content, independent of file path and mtime", () => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-seed-fp-"));
  try {
    const first = NodePath.join(dir, "alpha.sqlite");
    const second = NodePath.join(dir, "nested", "beta.sqlite");
    NodeFS.mkdirSync(NodePath.dirname(second), { recursive: true });
    const payload = Buffer.from("SQLite format 3\0" + "x".repeat(4096));
    NodeFS.writeFileSync(first, payload);
    NodeFS.writeFileSync(second, payload);
    NodeFS.utimesSync(first, 1_700_000_000, 1_700_000_000);
    NodeFS.utimesSync(second, 1_800_000_000, 1_800_000_000);

    const fp1 = fingerprintSeedFile(first);
    const fp2 = fingerprintSeedFile(second);
    expect(fp1).toBe(fp2);
    expect(fp1).toMatch(/^[0-9a-f]{16}$/);

    // Mutating content changes the fingerprint even when file size stays identical.
    const modified = Buffer.from(payload);
    modified[2048] = 0x59;
    NodeFS.writeFileSync(second, modified);
    expect(fingerprintSeedFile(second)).not.toBe(fp1);
  } finally {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

it.effect("serveReleaseBytecode reuses cached .hbc without re-bundling from Metro", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const dir = yield* Effect.acquireRelease(
        Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-hbc-cache-"))),
        (path) => Effect.sync(() => NodeFS.rmSync(path, { recursive: true, force: true })),
      );
      const cachePath = NodePath.join(dir, "side-a.hbc");
      const fakeBytecode = Buffer.from("FAKE_HERMES_BYTECODE_PAYLOAD");
      NodeFS.writeFileSync(cachePath, fakeBytecode);

      let metroBundleRequests = 0;
      const metroPort = yield* freePort();
      yield* Effect.acquireRelease(
        Effect.callback<NodeHttp.Server>((resume) => {
          const server = NodeHttp.createServer((request, response) => {
            if (request.url?.includes(".bundle")) metroBundleRequests++;
            response.writeHead(200, { "content-type": "text/plain" });
            response.end(`metro:${metroPort}`);
          });
          server.listen(metroPort, "127.0.0.1", () => resume(Effect.succeed(server)));
        }),
        (server) =>
          Effect.sync(() => {
            server.closeAllConnections();
            server.close();
          }),
      );

      const proxyPort = yield* freePort();
      const served = yield* serveReleaseBytecode({
        port: proxyPort,
        metroPort,
        checkout: dir,
        out: dir,
        platform: "android",
        minify: true,
        cachePath,
      });
      expect(served).toEqual({ bytes: fakeBytecode.length, cached: true });
      expect(metroBundleRequests).toBe(0);

      // Bundle requests return cached bytecode; non-bundle requests still proxy to Metro with port rewrite.
      const bundleBody = yield* Effect.promise(
        () =>
          new Promise<Buffer>((resolve, reject) => {
            NodeHttp.get(
              {
                host: "127.0.0.1",
                port: proxyPort,
                path: "/apps/mobile/index.ts.bundle?platform=android",
              },
              (response) => {
                const chunks: Buffer[] = [];
                response.on("data", (chunk: Buffer) => chunks.push(chunk));
                response.on("end", () => resolve(Buffer.concat(chunks)));
              },
            ).on("error", reject);
          }),
      );
      expect(bundleBody).toEqual(fakeBytecode);
      expect(metroBundleRequests).toBe(0);

      const statusBody = yield* Effect.promise(
        () =>
          new Promise<string>((resolve, reject) => {
            NodeHttp.get({ host: "127.0.0.1", port: proxyPort, path: "/status" }, (response) => {
              let body = "";
              response.on("data", (chunk) => (body += chunk));
              response.on("end", () => resolve(body));
            }).on("error", reject);
          }),
      );
      expect(statusBody).toBe(`metro:${proxyPort}`);
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);
