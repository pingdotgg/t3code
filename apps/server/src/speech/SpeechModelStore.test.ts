import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Digest from "effect/crypto/Digest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Stream from "effect/Stream";
import { HttpClient, HttpClientError, HttpClientRequest, HttpClientResponse } from "effect/http";

import * as HostProcess from "@t3tools/shared/HostProcess";

import * as ServerConfig from "../config.ts";
import * as SpeechModelStore from "./SpeechModelStore.ts";

const bytes = Uint8Array.from({ length: 64 }, (_, index) => (index * 7) % 256);
const SPLIT = 20;

const harness = Effect.gen(function* () {
  const digest = yield* Digest.Digest;
  const model = {
    id: "fixture/speech-model",
    revision: "a".repeat(40),
    filename: "model.gguf",
    size: bytes.length,
    sha256: Hex.encode(yield* digest.digest(Digest.sha256, bytes).pipe(Effect.orDie)),
  };
  const config = yield* ServerConfig.ServerConfig;
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const directory = path.join(config.stateDir, "speech", "models");
  const stale = path.join(directory, model.filename);
  yield* fs.makeDirectory(directory, { recursive: true });
  yield* fs.writeFile(stale, new Uint8Array(bytes.length));
  const bodyStarted = yield* Deferred.make<void>();
  const requests: HttpClientRequest.HttpClientRequest[] = [];
  const transportFailure = (request: HttpClientRequest.HttpClientRequest) =>
    new HttpClientError.HttpClientError({
      reason: new HttpClientError.TransportError({ request, cause: new Error("reset") }),
    });
  const status = { current: undefined as number | undefined };
  const bodies = {
    current: (
      request: HttpClientRequest.HttpClientRequest,
    ): Stream.Stream<Uint8Array, HttpClientError.HttpClientError> =>
      Stream.fail(transportFailure(request)),
  };
  const client = HttpClient.make((request) =>
    Effect.sync(() => {
      requests.push(request);
      if (status.current !== undefined) {
        return HttpClientResponse.fromWeb(
          request,
          new Response("denied", { status: status.current }),
        );
      }
      const body = bodies.current(request);
      const resumed = request.headers["range"] === `bytes=${SPLIT}-`;
      return Object.defineProperty(
        HttpClientResponse.fromWeb(
          request,
          new Response(null, {
            status: resumed ? 206 : 200,
            headers: resumed
              ? {
                  "content-range": `bytes ${SPLIT}-${bytes.length - 1}/${bytes.length}`,
                  "content-length": String(bytes.length - SPLIT),
                }
              : { "content-length": String(bytes.length) },
          }),
        ),
        "stream",
        {
          value: Stream.concat(
            Stream.fromEffect(Deferred.succeed(bodyStarted, undefined)).pipe(Stream.drain),
            body,
          ),
        },
      );
    }),
  );
  const openStore = SpeechModelStore.SpeechModelStore.pipe(
    Effect.provide(
      SpeechModelStore.layer.pipe(Layer.provide(Layer.succeed(HttpClient.HttpClient, client))),
    ),
  );
  const store = yield* openStore;
  return {
    model,
    directory,
    stale,
    fs,
    requests,
    status,
    bodies,
    transportFailure,
    bodyStarted,
    store,
    openStore,
  };
});

const dependencies = ServerConfig.layerTest("/tmp", { prefix: "speech-model-store-" }).pipe(
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

it.effect("resumes an interrupted transfer, replaces a corrupt same-size file, and marks it", () =>
  Effect.gen(function* () {
    const h = yield* harness;
    h.bodies.current = (request) =>
      request.headers["range"]
        ? Stream.succeed(bytes.subarray(SPLIT))
        : Stream.concat(
            Stream.succeed(bytes.subarray(0, SPLIT)),
            Stream.fail(h.transportFailure(request)),
          );
    expect(yield* h.store.isReady(h.model)).toBe(true);
    expect(yield* h.store.installedPath(h.model)).toBeUndefined();
    expect(yield* h.store.isReady(h.model)).toBe(false);

    const progress: number[] = [];
    const installed = yield* h.store.download(h.model, {
      onProgress: (downloaded) => progress.push(downloaded),
    });
    expect(installed).toBe(h.stale);
    expect(h.requests.map((request) => request.headers["range"])).toEqual([
      undefined,
      `bytes=${SPLIT}-`,
    ]);
    const pinnedUrl = `https://huggingface.co/${h.model.id}/resolve/${h.model.revision}/${h.model.filename}`;
    expect(h.requests.map((request) => request.url)).toEqual([pinnedUrl, pinnedUrl]);
    expect(progress.at(0)).toBe(0);
    expect(progress.at(-1)).toBe(bytes.length);
    expect([...(yield* h.fs.readFile(installed))]).toEqual([...bytes]);
    expect((yield* h.fs.readDirectory(h.directory)).sort()).toEqual([
      "model.gguf",
      "model.gguf.verified",
    ]);
    expect(yield* h.store.isReady(h.model)).toBe(true);
    expect(yield* h.store.installedPath(h.model)).toBe(installed);
    const requestsBeforeReuse = h.requests.length;
    expect(yield* h.store.download(h.model)).toBe(installed);
    expect(h.requests).toHaveLength(requestsBeforeReuse);
  }).pipe(Effect.provide(dependencies)),
);

it.effect("rejects a same-size download whose SHA-256 differs from the catalog", () =>
  Effect.gen(function* () {
    const h = yield* harness;
    h.bodies.current = () => Stream.succeed(new Uint8Array(bytes.length));
    const result = yield* Effect.result(h.store.download(h.model));
    expect(result).toMatchObject({ _tag: "Failure", failure: { reason: "verification" } });
    expect(
      result._tag === "Failure"
        ? SpeechModelStore.describeSpeechModelDownloadFailure(result.failure)
        : undefined,
    ).toBe("The downloaded model failed integrity verification. Try downloading it again.");
    expect(yield* h.fs.readDirectory(h.directory)).toEqual(["model.gguf"]);
    expect(yield* h.store.installedPath(h.model)).toBeUndefined();
  }).pipe(Effect.provide(dependencies)),
);

it.effect("cleans only download partials on cancellation or restart", () =>
  Effect.gen(function* () {
    const h = yield* harness;
    h.bodies.current = () => Stream.concat(Stream.succeed(bytes.subarray(0, SPLIT)), Stream.never);
    const fiber = yield* h.store.download(h.model).pipe(Effect.forkChild);
    yield* Deferred.await(h.bodyStarted);
    yield* Fiber.interrupt(fiber);
    expect(yield* h.fs.readDirectory(h.directory)).toEqual(["model.gguf"]);
    expect([...(yield* h.fs.readFile(h.stale))]).toEqual([...new Uint8Array(bytes.length)]);
    const orphan = `${h.stale}.f660de6c-e172-4146-8ffe-d3c32eb48cd4.part`;
    yield* h.fs.writeFile(orphan, bytes.subarray(0, SPLIT));
    yield* h.fs.writeFileString(`${h.stale}.notes.part`, "not a download");
    yield* h.openStore;
    expect((yield* h.fs.readDirectory(h.directory)).sort()).toEqual([
      "model.gguf",
      "model.gguf.notes.part",
    ]);
  }).pipe(Effect.provide(dependencies)),
);

it.effect("links a verified model file from another folder and never deletes it", () =>
  Effect.gen(function* () {
    const h = yield* harness;
    const path = yield* Path.Path;
    const elsewhere = yield* h.fs.makeTempDirectoryScoped({ prefix: "speech-other-app-" });
    const nested = path.join(elsewhere, "hub", "snapshots");
    yield* h.fs.makeDirectory(nested, { recursive: true });
    const impostor = path.join(elsewhere, "same-size.gguf");
    const existing = path.join(nested, "renamed-by-the-other-app.gguf");
    yield* h.fs.writeFile(impostor, new Uint8Array(bytes.length));
    yield* h.fs.writeFile(existing, bytes);

    expect(yield* h.store.link([h.model], impostor)).toEqual([]);
    expect(yield* h.store.linkedFrom(h.model)).toBeUndefined();

    expect(yield* h.store.link([h.model], elsewhere)).toEqual([h.model.id]);
    expect(yield* h.store.linkedFrom(h.model)).toBe(existing);
    expect(yield* h.store.installedPath(h.model)).toBe(h.stale);
    expect(h.requests).toHaveLength(0);
    // Pointing at T3 Code's own folder must not turn the link into a link to itself.
    expect(yield* h.store.link([h.model], h.directory)).toEqual([]);
    expect(yield* h.store.installedPath(h.model)).toBe(h.stale);

    yield* h.store.remove(h.model);
    expect(yield* h.store.isReady(h.model)).toBe(false);
    expect([...(yield* h.fs.readFile(existing))]).toEqual([...bytes]);
  }).pipe(Effect.scoped, Effect.provide(dependencies)),
);

it.effect("describes transport, HTTP status, and filesystem model download failures safely", () =>
  Effect.gen(function* () {
    const h = yield* harness;
    const request = HttpClientRequest.get("https://huggingface.co/secret-org/model?token=secret");

    const dnsError = new HttpClientError.HttpClientError({
      reason: new HttpClientError.TransportError({
        request,
        cause: new TypeError("fetch failed", {
          cause: Object.assign(new Error("getaddrinfo ENOTFOUND huggingface.co"), {
            code: "ENOTFOUND",
          }),
        }),
      }),
    });
    expect(SpeechModelStore.describeSpeechModelDownloadFailure(dnsError)).toBe(
      "Could not reach the model download server (ENOTFOUND).",
    );

    const oddCodeError = new HttpClientError.HttpClientError({
      reason: new HttpClientError.TransportError({
        request,
        cause: Object.assign(new Error("secret internal details"), { code: "X".repeat(200) }),
      }),
    });
    expect(SpeechModelStore.describeSpeechModelDownloadFailure(oddCodeError)).toBe(
      "Could not reach the model download server. Check this environment's connection and try again.",
    );

    const interruptedError = new HttpClientError.HttpClientError({
      reason: new HttpClientError.DecodeError({
        request,
        response: HttpClientResponse.fromWeb(request, new Response(null, { status: 200 })),
        cause: new TypeError("terminated", {
          cause: Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" }),
        }),
      }),
    });
    expect(SpeechModelStore.describeSpeechModelDownloadFailure(interruptedError)).toBe(
      "The model download connection was interrupted (UND_ERR_SOCKET). Try downloading it again.",
    );

    const diskFull = PlatformError.systemError({
      _tag: "Unknown",
      module: "FileSystem",
      method: "writeFile",
      cause: Object.assign(new Error("no space left"), { code: "ENOSPC" }),
    });
    expect(SpeechModelStore.describeSpeechModelDownloadFailure(diskFull)).toBe(
      "Not enough disk space on this environment to save the model.",
    );

    const spawnPermissionDenied = PlatformError.systemError({
      _tag: "PermissionDenied",
      module: "ChildProcess",
      method: "spawn",
      cause: Object.assign(new Error("spawn EACCES"), { code: "EACCES" }),
    });
    expect(
      SpeechModelStore.describeSpeechModelDownloadFailure(spawnPermissionDenied),
    ).toBeUndefined();

    h.status.current = 503;
    const statusFailure = yield* Effect.flip(h.store.download(h.model));
    expect(SpeechModelStore.describeSpeechModelDownloadFailure(statusFailure)).toBe(
      "The model download server answered with HTTP 503.",
    );
  }).pipe(Effect.provide(dependencies)),
);

it.effect("installs from a Hugging Face cache copy instead of downloading", () =>
  Effect.gen(function* () {
    const h = yield* harness;
    const path = yield* Path.Path;
    const home = yield* h.fs.makeTempDirectoryScoped({ prefix: "speech-home-" });
    const snapshot = path.join(
      home,
      ".cache/huggingface/hub/models--fixture--speech-model/snapshots",
      h.model.revision,
    );
    yield* h.fs.makeDirectory(snapshot, { recursive: true });
    const cached = path.join(snapshot, h.model.filename);
    yield* h.fs.writeFile(cached, bytes);
    const store = yield* h.openStore.pipe(Effect.provideService(HostProcess.HomeDirectory, home));

    expect(yield* store.download(h.model)).toBe(h.stale);
    expect(yield* store.linkedFrom(h.model)).toBe(cached);
    expect(h.requests).toHaveLength(0);
  }).pipe(Effect.scoped, Effect.provide(dependencies)),
);

it.effect("uses T3CODE_SPEECH_MODEL_BASE_URL mirror and disables downloads when off", () =>
  Effect.gen(function* () {
    const h = yield* harness;
    h.bodies.current = () => Stream.succeed(bytes);
    const mirrorStore = yield* h.openStore.pipe(
      Effect.provideService(HostProcess.Environment, {
        T3CODE_SPEECH_MODEL_BASE_URL: "https://mirror.internal/hf",
      }),
    );
    expect(yield* mirrorStore.download(h.model)).toBe(h.stale);
    expect(h.requests.map((request) => request.url)).toEqual([
      `https://mirror.internal/hf/${h.model.id}/resolve/${h.model.revision}/${h.model.filename}`,
    ]);

    yield* h.fs.writeFile(h.stale, new Uint8Array(bytes.length));
    yield* h.fs.remove(`${h.stale}.verified`, { force: true });
    const countBeforeOff = h.requests.length;
    const offStore = yield* h.openStore.pipe(
      Effect.provideService(HostProcess.Environment, {
        T3CODE_SPEECH_MODEL_BASE_URL: "off",
      }),
    );
    const offResult = yield* Effect.result(offStore.download(h.model));
    expect(offResult).toMatchObject({ _tag: "Failure", failure: { reason: "disabled" } });
    expect(h.requests).toHaveLength(countBeforeOff);
  }).pipe(Effect.scoped, Effect.provide(dependencies)),
);
