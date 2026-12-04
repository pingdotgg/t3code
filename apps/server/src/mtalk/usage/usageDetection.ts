import {
  UsageHubDetectionError,
  UsageHubPort,
  UsageLimitSourceId,
  type UsageHubDetection,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Net from "@t3tools/shared/Net";
import { resolveCommandPath } from "@t3tools/shared/shell";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import * as Settings from "../../serverSettings.ts";

const isPort = Schema.is(UsageHubPort);

export const makeUsageDetection = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const env = yield* HostProcess.Environment;
  const settings = yield* Settings.ServerSettingsService;
  const client = yield* HttpClient.HttpClient;
  const net = yield* Net.NetService;
  const keyPaths = [
    path.join(home, ".config", "cliproxyapi", "claude-management-key"),
    path.join(home, ".config", "cliproxyapi", "management-key"),
    "/opt/homebrew/etc/cliproxyapi-management-key",
    "/usr/local/etc/cliproxyapi-management-key",
  ];
  const urlFor = (port: number) => `http://127.0.0.1:${port}`;
  const findKey = Effect.fn("MtalkUsage.findKey")(function* (port: number) {
    if (!isPort(port)) return undefined;
    if (!(yield* net.hasListenerOnHost(port, "127.0.0.1"))) return undefined;
    for (const location of keyPaths) {
      const key = yield* fs.readFileString(location).pipe(Effect.orElseSucceed(() => ""));
      if (!key.trim() || key.length > 8192) continue;
      const valid = yield* client
        .execute(
          HttpClientRequest.get(`${urlFor(port)}/v0/management/auth-files`).pipe(
            HttpClientRequest.setHeader("Authorization", `Bearer ${key.trim()}`),
          ),
        )
        .pipe(
          Effect.flatMap((response) =>
            response.status === 200 ? response.json : Effect.succeed(null),
          ),
          Effect.map(
            (body) =>
              typeof body === "object" &&
              body !== null &&
              "files" in body &&
              Array.isArray(body.files),
          ),
          Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
          Effect.timeout("2 seconds"),
          Effect.orElseSucceed(() => false),
        );
      if (valid) return key.trim();
    }
    return undefined;
  });
  const detect = Effect.fn("MtalkUsage.detect")(function* (input: { readonly port?: number }) {
    const current = yield* settings.getSettings;
    const ports = input.port === undefined ? [8317, 8318] : [input.port];
    const hubs = yield* Effect.forEach(
      ports,
      (port) =>
        findKey(port).pipe(
          Effect.map((key) =>
            key
              ? [
                  {
                    port,
                    url: urlFor(port),
                    added: Object.values(current.usageLimitSources).some(
                      (source) =>
                        source.kind === "cliproxy" &&
                        source.url.replace(/\/+$/, "") === urlFor(port),
                    ),
                  },
                ]
              : [],
          ),
        ),
      { concurrency: 2 },
    );
    const agy = yield* resolveCommandPath("agy", { env }).pipe(
      Effect.orElseSucceed(() => undefined),
    );
    return {
      hubs: hubs.flat(),
      ownAgyAvailable: agy != null,
      useOwnAgySignIn: current.mtalkUsageOwnAgySignIn,
    } satisfies UsageHubDetection;
  });
  const addDetected = Effect.fn("MtalkUsage.addDetected")(function* (input: {
    readonly port: number;
  }) {
    const key = yield* findKey(input.port);
    if (!key)
      return yield* new UsageHubDetectionError({
        message: "No local hub with a standard management key was found on that port.",
      });
    const current = yield* settings.getSettings;
    const url = urlFor(input.port);
    if (
      !Object.values(current.usageLimitSources).some(
        (source) => source.kind === "cliproxy" && source.url.replace(/\/+$/, "") === url,
      )
    ) {
      let id = `cliproxy-127.0.0.1-${input.port}`;
      for (let suffix = 2; id in current.usageLimitSources; suffix++)
        id = `cliproxy-127.0.0.1-${input.port}-${suffix}`;
      yield* settings.updateSettings({
        usageLimitSources: {
          [UsageLimitSourceId.make(id)]: {
            kind: "cliproxy",
            url,
            managementKey: key,
            enabled: true,
          },
        },
      });
    }
    return yield* detect({ port: input.port });
  });
  const safe = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.mapError(
        () =>
          new UsageHubDetectionError({
            message: "Could not read or save usage sources on this Mac.",
          }),
      ),
    );
  return {
    detect: (input: { readonly port?: number }) => safe(detect(input)),
    addDetected: (input: { readonly port: number }) => safe(addDetected(input)),
  };
}).pipe(Effect.provide([Net.layer, FetchHttpClient.layer]));
