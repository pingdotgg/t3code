import { UsageListenerOwnership } from "./listenerOwnership.ts";
import {
  UsageHubDetectionError,
  UsageHubPort,
  UsageLimitSourceId,
  type UsageHubDetection,
} from "@t3tools/contracts";
import { normalizedUsageHubUrl } from "@t3tools/shared/mtalk/usage/sources";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Net from "@t3tools/shared/Net";
import { resolveCommandPath } from "@t3tools/shared/shell";
import * as Effect from "effect/Effect";
import * as Context from "effect/Context";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import * as Settings from "../../serverSettings.ts";

export const UsageHubScanPorts = Context.Reference<readonly number[]>("mtalk/usage/scanPorts", {
  defaultValue: () => [8318, 8317],
});

const isPort = Schema.is(UsageHubPort);
const isDetectionError = Schema.is(UsageHubDetectionError);

export const makeUsageDetection = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const env = yield* HostProcess.Environment;
  const settings = yield* Settings.ServerSettingsService;
  const client = yield* HttpClient.HttpClient;
  const net = yield* Net.NetService;
  const scanPorts = yield* UsageHubScanPorts;
  const ownership = yield* UsageListenerOwnership;
  const uid = yield* HostProcess.UserId;
  // The owner's fleet convention for plaintext keys; CLIProxy defines no such locations and stores only a hash in its config.
  const keyPaths = [
    path.join(home, ".config", "cliproxyapi", "claude-management-key"),
    path.join(home, ".config", "cliproxyapi", "management-key"),
    "/opt/homebrew/etc/cliproxyapi-management-key",
    "/usr/local/etc/cliproxyapi-management-key",
  ];
  const urlFor = (port: number) => `http://127.0.0.1:${port}`;
  const request = Effect.fn("MtalkUsage.probeHub")(
    function* (port: number, key?: string) {
      const base = HttpClientRequest.get(`${urlFor(port)}/v0/management/auth-files`);
      const response = yield* client.execute(
        key ? base.pipe(HttpClientRequest.setHeader("Authorization", `Bearer ${key}`)) : base,
      );
      const body = yield* response.json;
      return { status: response.status, version: response.headers["x-cpa-version"], body };
    },
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
    Effect.timeout("3 seconds"),
    Effect.orElseSucceed(() => undefined),
  );
  const checkHub = Effect.fn("MtalkUsage.checkHub")(function* (port: number) {
    if (!isPort(port) || !(yield* net.hasListenerOnHost(port, "127.0.0.1"))) return;
    const unauthenticated = yield* request(port);
    const body = unauthenticated?.body;
    if (
      unauthenticated?.status !== 401 ||
      !unauthenticated.version?.trim() ||
      !body ||
      typeof body !== "object" ||
      !("error" in body) ||
      body.error !== "missing management key"
    )
      return;
    const owners = yield* ownership.owners(port).pipe(Effect.catchCause(() => Effect.undefined));
    if (uid === undefined || !owners?.length || !owners.every((owner) => owner === uid))
      return { _tag: "UnverifiedOwner" } as const;
    return { _tag: "VerifiedOwner" } as const;
  });
  const keyAttempts = yield* Semaphore.make(1);
  const authorizeHub = Effect.fn("MtalkUsage.authorizeHub")(function* (
    port: number,
    acceptedKeys: Set<string>,
  ) {
    const keys = yield* Effect.forEach(keyPaths, (location) =>
      fs.readFileString(location).pipe(
        Effect.map((key) => key.trim()),
        Effect.orElseSucceed(() => ""),
      ),
    );
    const ordered = [...new Set(keys.filter((key) => key && key.length <= 8192))].toSorted(
      (a, b) => Number(acceptedKeys.has(a)) - Number(acceptedKeys.has(b)),
    );
    for (const key of ordered) {
      const response = yield* request(port, key);
      const data = response?.body;
      if (
        response?.status !== 200 ||
        !data ||
        typeof data !== "object" ||
        !("files" in data) ||
        !Array.isArray(data.files)
      )
        continue;
      acceptedKeys.add(key);
      const providers = new Set(
        data.files.flatMap((file: unknown) =>
          file &&
          typeof file === "object" &&
          "provider" in file &&
          typeof file.provider === "string"
            ? [file.provider]
            : [],
        ),
      );
      const label =
        providers.size === 1 && providers.has("claude")
          ? "Claude hub"
          : providers.size === 1 && providers.has("codex")
            ? "Codex hub"
            : urlFor(port);
      return { _tag: "Hub", key, label } as const;
    }
  }, keyAttempts.withPermits(1));
  const ownAgyAvailable = resolveCommandPath("agy", { env }).pipe(
    Effect.map((path) => path != null),
    Effect.orElseSucceed(() => false),
  );
  const detect = Effect.fn("MtalkUsage.detect")(function* (input: { readonly port?: number }) {
    const current = yield* settings.getSettings;
    const accepted = new Set<string>();
    const scannedPorts = input.port === undefined ? scanPorts : [input.port];
    const checked = yield* Effect.forEach(
      scannedPorts,
      (port) => checkHub(port).pipe(Effect.map((result) => ({ port, result }))),
      { concurrency: 2 },
    );
    const probes = yield* Effect.forEach(
      checked,
      ({ port, result }) =>
        Effect.gen(function* () {
          const hub =
            result?._tag === "VerifiedOwner" ? yield* authorizeHub(port, accepted) : result;
          return { port, hub };
        }),
      { concurrency: 1 },
    );
    const hubs = probes.flatMap(({ port, hub }) =>
      hub?._tag === "Hub"
        ? [
            {
              port,
              url: urlFor(port),
              label: hub.label,
              added: Object.values(current.usageLimitSources).some(
                (source) =>
                  source.kind === "cliproxy" && normalizedUsageHubUrl(source.url) === urlFor(port),
              ),
            },
          ]
        : [],
    );
    const ownershipUnverifiedPorts = probes
      .filter(({ hub }) => hub?._tag === "UnverifiedOwner")
      .map(({ port }) => port);
    return {
      scannedPorts,
      ownershipUnverifiedPorts,
      hubs: hubs.toSorted((a, b) => a.port - b.port),
      ownAgyAvailable: yield* ownAgyAvailable,
    } satisfies UsageHubDetection;
  });
  const addDetected = Effect.fn("MtalkUsage.addDetected")(function* (input: {
    readonly port: number;
  }) {
    const checked = yield* checkHub(input.port);
    const hub =
      checked?._tag === "VerifiedOwner" ? yield* authorizeHub(input.port, new Set()) : checked;
    if (hub?._tag === "UnverifiedOwner")
      return yield* new UsageHubDetectionError({
        reason: "ownership-unverified",
        port: input.port,
        message: "Could not verify who owns the listener on that port.",
      });
    if (!hub)
      return yield* new UsageHubDetectionError({
        message: "No local hub with a standard management key was found on that port.",
      });
    const current = yield* settings.getSettings;
    const url = urlFor(input.port);
    if (
      !Object.values(current.usageLimitSources).some(
        (source) => source.kind === "cliproxy" && normalizedUsageHubUrl(source.url) === url,
      )
    ) {
      let id = `cliproxy-127.0.0.1-${input.port}`;
      for (let suffix = 2; id in current.usageLimitSources; suffix++)
        id = `cliproxy-127.0.0.1-${input.port}-${suffix}`;
      yield* settings.updateSettings({
        usageLimitSources: {
          [UsageLimitSourceId.make(id)]: {
            kind: "cliproxy",
            label: hub.label,
            url,
            managementKey: hub.key,
            enabled: true,
          },
        },
      });
    }
    return {
      scannedPorts: [input.port],
      ownershipUnverifiedPorts: [],
      hubs: [{ port: input.port, url, label: hub.label, added: true }],
      ownAgyAvailable: yield* ownAgyAvailable,
    } satisfies UsageHubDetection;
  });
  const safe = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.mapError((error) =>
        isDetectionError(error)
          ? error
          : new UsageHubDetectionError({
              message: "Could not read or save usage sources on this Mac.",
            }),
      ),
    );
  return {
    detect: (input: { readonly port?: number }) => safe(detect(input)),
    addDetected: (input: { readonly port: number }) => safe(addDetected(input)),
  };
}).pipe(Effect.provide([Net.layer, FetchHttpClient.layer]));
