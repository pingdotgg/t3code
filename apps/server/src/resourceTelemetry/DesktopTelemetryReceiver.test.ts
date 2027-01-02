// oxlint-disable effecttsgo/node-builtin-import -- inspects and restores Node's process-wide TLS CA list, which has no Effect service

import { it } from "@effect/vitest";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import * as NodeTls from "node:tls";
import * as NodeCrypto from "node:crypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { DesktopHostTelemetryMessage } from "@t3tools/contracts/resourceTelemetry";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Cause from "effect/Cause";
import * as FileSystem from "effect/FileSystem";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Undici from "undici";
import { describe, expect } from "vite-plus/test";

import {
  makeApplyDesktopShellEnvironmentSnapshot,
  makeDesktopShellEnvironmentUpdates,
} from "./DesktopTelemetryReceiver.ts";

describe("DesktopTelemetryReceiver", () => {
  it.effect("updates live TLS trust when shell certificates arrive after startup", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped();
      const certificatePath = path.join(directory, "extra-ca.pem");
      const original = NodeTls.getCACertificates("default");
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => NodeTls.setDefaultCACertificates(original)),
      );
      const baseline = NodeTls.rootCertificates[0]!;
      const extra = NodeTls.rootCertificates[1]!;
      const replacement = NodeTls.rootCertificates[2]!;
      NodeTls.setDefaultCACertificates([baseline]);
      yield* fs.writeFileString(certificatePath, `${extra}\n${replacement}`);
      const environment: NodeJS.ProcessEnv = { T3CODE_DESKTOP_SHELL_DISCOVERY_PENDING: "1" };
      const applySnapshot = makeApplyDesktopShellEnvironmentSnapshot(environment, "darwin");
      const message = {
        version: 1,
        type: "shellEnvironment",
        platform: "darwin",
        discovered: true,
        profileKnown: true,
        environment: { NODE_EXTRA_CA_CERTS: certificatePath },
      } as const;
      const fingerprints = (certificates: ReadonlyArray<string>) =>
        certificates.map((pem) => new NodeCrypto.X509Certificate(pem).fingerprint256).sort();
      yield* applySnapshot({ ...message, platform: "win32" });
      expect(fingerprints(NodeTls.getCACertificates("default"))).toEqual(fingerprints([baseline]));
      expect(environment.T3CODE_DESKTOP_SHELL_DISCOVERY_PENDING).toBe("1");
      yield* applySnapshot(message);
      expect(fingerprints(NodeTls.getCACertificates("default"))).toEqual(
        fingerprints([baseline, extra, replacement]),
      );
      expect(environment.NODE_EXTRA_CA_CERTS).toBe(certificatePath);
      expect(environment.T3CODE_DESKTOP_SHELL_DISCOVERY_PENDING).toBeUndefined();

      yield* fs.writeFileString(certificatePath, replacement);
      yield* applySnapshot(message);
      expect(fingerprints(NodeTls.getCACertificates("default"))).toEqual(
        fingerprints([baseline, replacement]),
      );

      yield* fs.writeFileString(
        certificatePath,
        "-----BEGIN CERTIFICATE-----\ninvalid\n-----END CERTIFICATE-----",
      );
      yield* applySnapshot(message);
      expect(fingerprints(NodeTls.getCACertificates("default"))).toEqual(
        fingerprints([baseline, replacement]),
      );
      yield* fs.remove(certificatePath);
      const warnings: Array<Logger.Options<unknown>> = [];
      yield* applySnapshot(message).pipe(
        Effect.provide(
          Logger.layer([Logger.make((entry) => warnings.push(entry))], {
            mergeWithExisting: false,
          }),
        ),
      );
      expect(warnings).toHaveLength(1);
      expect(warnings[0]!.message).toEqual(["Failed to update desktop shell TLS certificates."]);
      expect(Cause.squash(warnings[0]!.cause)).toMatchObject({ _tag: "PlatformError" });
      expect(fingerprints(NodeTls.getCACertificates("default"))).toEqual(
        fingerprints([baseline, replacement]),
      );

      yield* applySnapshot({ ...message, environment: { NODE_EXTRA_CA_CERTS: null } });
      expect(fingerprints(NodeTls.getCACertificates("default"))).toEqual(fingerprints([baseline]));
      expect(environment.NODE_EXTRA_CA_CERTS).toBeUndefined();

      NodeTls.setDefaultCACertificates([]);
      yield* fs.writeFileString(certificatePath, extra);
      const applyOpaqueTrust = makeApplyDesktopShellEnvironmentSnapshot(environment, "darwin");
      yield* applyOpaqueTrust(message);
      expect(NodeTls.getCACertificates("default")).toEqual([]);
      expect(environment.NODE_EXTRA_CA_CERTS).toBe(certificatePath);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect.each([
    { platform: "darwin", discovered: true, profileKnown: true, applied: true, pending: false },
    // A fallback shell's PATH does not rule out an opt-out in the user's own profile.
    { platform: "darwin", discovered: true, profileKnown: false, applied: true, pending: true },
    { platform: "darwin", discovered: false, profileKnown: false, applied: true, pending: true },
  ])(
    "applies platform=$platform discovered=$discovered profileKnown=$profileKnown with pending=$pending",
    ({ platform, discovered, profileKnown, applied, pending }) =>
      Effect.gen(function* () {
        const environment: NodeJS.ProcessEnv = {
          PATH: "/old/bin",
          JAVA_HOME: "/old/java",
          UNRELATED: "keep",
          T3CODE_DESKTOP_SHELL_DISCOVERY_PENDING: "1",
        };
        yield* makeApplyDesktopShellEnvironmentSnapshot(
          environment,
          "darwin",
        )({
          version: 1,
          type: "shellEnvironment",
          platform,
          discovered,
          profileKnown,
          environment: { PATH: "/fresh/bin", JAVA_HOME: null },
        });
        expect(environment).toEqual({
          PATH: applied ? "/fresh/bin" : "/old/bin",
          ...(applied ? {} : { JAVA_HOME: "/old/java" }),
          UNRELATED: "keep",
          ...(pending ? { T3CODE_DESKTOP_SHELL_DISCOVERY_PENDING: "1" } : {}),
        });
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "applies NO_PROXY from desktop shell snapshots so EnvHttpProxyAgent bypasses the proxy",
    () =>
      Effect.gen(function* () {
        const targetServer = yield* Effect.acquireRelease(
          Effect.sync(() => NodeHttp.createServer((_req, res) => res.end("direct"))),
          (server) =>
            Effect.callback<void>((resume) => {
              server.close(() => resume(Effect.void));
            }),
        );
        const proxyServer = yield* Effect.acquireRelease(
          Effect.sync(() => NodeHttp.createServer((_req, res) => res.end("proxied"))),
          (server) =>
            Effect.callback<void>((resume) => {
              server.close(() => resume(Effect.void));
            }),
        );
        yield* Effect.callback<void>((resume) => {
          targetServer.listen(0, "127.0.0.1", () => resume(Effect.void));
        });
        yield* Effect.callback<void>((resume) => {
          proxyServer.listen(0, "127.0.0.1", () => resume(Effect.void));
        });
        const targetPort = (targetServer.address() as NodeNet.AddressInfo).port;
        const proxyPort = (proxyServer.address() as NodeNet.AddressInfo).port;
        const agent = yield* Effect.acquireRelease(
          Effect.sync(
            () => new Undici.EnvHttpProxyAgent({ httpProxy: `http://127.0.0.1:${proxyPort}` }),
          ),
          (dispatcher) => Effect.promise(() => dispatcher.close()),
        );

        const environment = yield* HostProcess.Environment;
        const previousNoProxy = environment.NO_PROXY;
        const previousLowerNoProxy = environment.no_proxy;
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            if (previousNoProxy === undefined) delete environment.NO_PROXY;
            else environment.NO_PROXY = previousNoProxy;
            if (previousLowerNoProxy === undefined) delete environment.no_proxy;
            else environment.no_proxy = previousLowerNoProxy;
          }),
        );
        delete environment.NO_PROXY;
        delete environment.no_proxy;

        const fetchTarget = () =>
          Effect.promise(async () =>
            (
              await Undici.request(`http://127.0.0.1:${targetPort}/`, { dispatcher: agent })
            ).body.text(),
          );

        expect(yield* fetchTarget()).toBe("proxied");

        const decodeMessage = Schema.decodeUnknownEffect(DesktopHostTelemetryMessage);
        const updates = yield* makeDesktopShellEnvironmentUpdates(environment, "linux");
        const setSnapshot = yield* decodeMessage({
          version: 1,
          type: "shellEnvironment",
          platform: "linux",
          discovered: true,
          profileKnown: true,
          environment: { NO_PROXY: "localhost,127.0.0.1", no_proxy: "localhost,127.0.0.1" },
        });
        expect(setSnapshot.type).toBe("shellEnvironment");
        if (setSnapshot.type !== "shellEnvironment") return;
        yield* updates.apply(setSnapshot);
        expect(environment.NO_PROXY).toBe("localhost,127.0.0.1");
        expect(environment.no_proxy).toBe("localhost,127.0.0.1");
        expect(yield* fetchTarget()).toBe("direct");
        expect(Option.isSome(yield* Stream.runHead(updates.proxyBypassChanges))).toBe(true);

        const clearSnapshot = yield* decodeMessage({
          version: 1,
          type: "shellEnvironment",
          platform: "linux",
          discovered: true,
          profileKnown: true,
          environment: { NO_PROXY: null, no_proxy: null },
        });
        expect(clearSnapshot.type).toBe("shellEnvironment");
        if (clearSnapshot.type !== "shellEnvironment") return;
        yield* updates.apply(clearSnapshot);
        expect(environment.NO_PROXY).toBeUndefined();
        expect(environment.no_proxy).toBeUndefined();
        expect(yield* fetchTarget()).toBe("proxied");
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
