import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import type * as MusePilot from "../src/muse/MusePilot.ts";

// ED25519 fingerprint from https://localhost.run/docs/security, also published in SSHFP.
const hostKey =
  "localhost.run ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAILVqOuSMnyeGDVO1lG6EaG5In/dXABCchhmHKkuRU2s9";
const registration = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      type: Schema.Literal("run.localhost.tunnel.registered"),
      data: Schema.Struct({
        address: Schema.String.check(Schema.isPattern(/^[a-z0-9-]+\.app\.lhr\.life$/)),
      }),
    }),
  ),
);

export function registeredHost(line: string) {
  const event = registration(line);
  return event._tag === "Some" ? event.value.data.address : undefined;
}

class PilotTunnelError extends Schema.TaggedError<
  PilotTunnelError,
  { readonly brand: unique symbol }
>()("PilotTunnelError", { message: Schema.String }) {}

export const open = Effect.fn("MusePilot.openTunnel")(function* (
  pilot: Effect.Success<ReturnType<typeof MusePilot.listen>>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t4-muse-ssh-" });
  const knownHosts = path.join(directory, "known_hosts");
  yield* fs.writeFileString(knownHosts, hostKey + "\n", { mode: 0o600 });
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const ssh = yield* spawner.spawn(
    ChildProcess.make(
      "ssh",
      [
        "-nT",
        "-F",
        "none",
        "-o",
        "BatchMode=yes",
        "-o",
        "StrictHostKeyChecking=yes",
        "-o",
        `UserKnownHostsFile="${knownHosts}"`,
        "-o",
        "GlobalKnownHostsFile=none",
        "-o",
        "IdentityAgent=none",
        "-o",
        "PubkeyAuthentication=no",
        "-o",
        "ExitOnForwardFailure=yes",
        "-o",
        "ServerAliveInterval=15",
        "-o",
        "ServerAliveCountMax=2",
        "-R",
        `80:127.0.0.1:${pilot.url.port}`,
        "nokey@localhost.run",
        "--",
        "--output",
        "json",
        "--inject-http-proxy-headers",
      ],
      { detached: false, shell: false, stdin: "ignore", stderr: "ignore" },
    ),
  );
  const announced = yield* Deferred.make<string>();
  yield* ssh.stdout.pipe(
    Stream.decodeText(),
    Stream.splitLines,
    Stream.runForEach((line) => {
      const host = registeredHost(line);
      return host ? Deferred.succeed(announced, host) : Effect.void;
    }),
    Effect.forkScoped,
  );
  const disconnected = ssh.exitCode.pipe(
    Effect.flatMap(() =>
      Effect.fail(
        new PilotTunnelError({
          message: "The temporary SSH tunnel closed. Check the network and localhost.run host key.",
        }),
      ),
    ),
  );
  const host = yield* Effect.raceFirst(Deferred.await(announced), disconnected).pipe(
    Effect.timeout("20 seconds"),
  );
  const url = new URL(`https://${host}/mcp`);
  const challenge = yield* pilot.allowHttps(host);
  yield* verifyRoute(url, challenge);
  return { url, token: pilot.token, disconnected };
});

export const verifyRoute = Effect.fn("MusePilot.verifyRoute")(function* (
  url: URL,
  challenge: string,
) {
  // Verify this process owns the public route before sharing a credential or calling any tool.
  const response = yield* HttpClient.get(url.href).pipe(
    Effect.provide(FetchHttpClient.layer),
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
    Effect.timeout("12 seconds"),
  );
  if (response.status !== 401 || response.headers["www-authenticate"] !== challenge) {
    return yield* new PilotTunnelError({
      message: `The public route failed the pilot challenge (HTTP ${response.status}).`,
    });
  }
});
