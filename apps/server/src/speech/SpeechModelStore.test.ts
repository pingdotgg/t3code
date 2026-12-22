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

import * as ServerConfig from "../config.ts";
import { getSpeechModel } from "./model.ts";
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
      const from = Number(/^bytes=(\d+)-$/.exec(request.headers["range"] ?? "")?.[1] ?? 0);
      if (from >= bytes.length) {
        return HttpClientResponse.fromWeb(
          request,
          new Response(null, {
            status: 416,
            headers: { "content-range": `bytes */${bytes.length}` },
          }),
        );
      }
      const body = bodies.current(request);
      const resumed = from > 0;
      return Object.defineProperty(
        HttpClientResponse.fromWeb(
          request,
          new Response(null, {
            status: resumed ? 206 : 200,
            headers: resumed
              ? {
                  "content-range": `bytes ${from}-${bytes.length - 1}/${bytes.length}`,
                  "content-length": String(bytes.length - from),
                }
              : { "content-length": String(bytes.length) },
          }),
        ),
        "stream",
        { value: body },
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

it.effect("fetches a file from its own URL and keeps a repository subfolder out of the store", () =>
  Effect.gen(function* () {
    const h = yield* harness;
    h.bodies.current = () => Stream.succeed(bytes);
    const archive = {
      ...h.model,
      filename: "runtime/library.tar.gz",
      url: "https://example.test/library.tar.gz",
    };
    const installed = yield* h.store.download(archive);
    expect(h.requests.map((request) => request.url)).toEqual([archive.url]);
    expect(installed).toBe(`${h.directory}/library.tar.gz`);
    expect(yield* h.store.installedPath(archive)).toBe(installed);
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

it.effect(
  "keeps a cancelled download's bytes across a restart and cleans only stale partials",
  () =>
    Effect.gen(function* () {
      const h = yield* harness;
      const written = yield* Deferred.make<void>();
      h.bodies.current = () =>
        Stream.succeed(bytes.subarray(0, SPLIT)).pipe(
          Stream.concat(Stream.fromEffect(Deferred.succeed(written, undefined)).pipe(Stream.drain)),
          Stream.concat(Stream.never),
        );
      const fiber = yield* h.store.download(h.model).pipe(Effect.forkChild);
      yield* Deferred.await(written);
      yield* Fiber.interrupt(fiber);
      expect([...(yield* h.fs.readFile(h.stale))]).toEqual([...new Uint8Array(bytes.length)]);
      const orphan = `${h.stale}.f660de6c-e172-4146-8ffe-d3c32eb48cd4.part`;
      yield* h.fs.writeFile(orphan, bytes.subarray(0, SPLIT));
      yield* h.fs.writeFileString(`${h.stale}.notes.part`, "not a download");
      const store = yield* h.openStore;
      expect((yield* h.fs.readDirectory(h.directory)).sort()).toEqual([
        "model.gguf",
        "model.gguf.notes.part",
        "model.gguf.part",
      ]);

      h.bodies.current = (request) =>
        Stream.succeed(request.headers["range"] ? bytes.subarray(SPLIT) : bytes);
      const resumedFrom = h.requests.length;
      expect([...(yield* h.fs.readFile(yield* store.download(h.model)))]).toEqual([...bytes]);
      expect(h.requests[resumedFrom]?.headers["range"]).toBe(`bytes=${SPLIT}-`);
    }).pipe(Effect.provide(dependencies)),
);

it.effect("links a verified model file from another folder and never deletes it", () =>
  Effect.gen(function* () {
    const h = yield* harness;
    const path = yield* Path.Path;
    const elsewhere = yield* h.fs.makeTempDirectoryScoped({ prefix: "speech-other-app-" });
    const spaced = path.join(elsewhere, "models ");
    const nested = path.join(spaced, "hub", "snapshots");
    yield* h.fs.makeDirectory(nested, { recursive: true });
    const impostor = path.join(elsewhere, "same-size.gguf");
    const existing = path.join(nested, "renamed-by-the-other-app.gguf");
    yield* h.fs.writeFile(impostor, new Uint8Array(bytes.length));
    yield* h.fs.writeFile(existing, bytes);
    // A second file from the same repository, such as a voice beside its model.
    const voiceBytes = bytes.subarray(0, 32);
    const voice = {
      ...h.model,
      filename: "voice.safetensors",
      size: voiceBytes.length,
      sha256: Hex.encode(
        yield* (yield* Digest.Digest).digest(Digest.sha256, voiceBytes).pipe(Effect.orDie),
      ),
    };
    yield* h.fs.writeFile(path.join(nested, "voice.safetensors"), voiceBytes);

    expect(yield* h.store.link([h.model], impostor)).toEqual([]);
    expect(yield* h.store.linkedFrom(h.model)).toBeUndefined();

    expect(new Set(yield* h.store.link([h.model, voice], spaced))).toEqual(
      new Set([h.model, voice]),
    );
    expect(yield* h.store.installedPath(voice)).toBeDefined();
    expect(yield* h.store.linkedFrom(h.model)).toBe(existing);
    expect(yield* h.store.installedPath(h.model)).toBe(h.stale);
    expect(h.requests).toHaveLength(0);
    // Pointing at T3 Code's own folder must not turn the link into a link to itself.
    expect(yield* h.store.link([h.model], h.directory)).toEqual([]);
    expect(yield* h.store.installedPath(h.model)).toBe(h.stale);

    const partial = `${h.stale}.part`;
    const unrelated = path.join(h.directory, "other.gguf.part");
    yield* h.fs.writeFile(partial, Uint8Array.of(1, 2, 3, 4));
    yield* h.fs.writeFile(unrelated, Uint8Array.of(5));

    yield* h.store.remove(h.model);
    expect(yield* h.store.isReady(h.model)).toBe(false);
    expect(yield* h.fs.exists(partial)).toBe(false);
    expect(yield* h.fs.exists(unrelated)).toBe(true);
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

it.effect(
  "keeps a Whisper Large v3 Turbo file installed from the previous catalog revision ready",
  () =>
    Effect.gen(function* () {
      const h = yield* harness;
      const whisper = getSpeechModel("handy-computer/whisper-large-v3-turbo-gguf");
      expect(whisper).toBeDefined();
      if (!whisper) return;
      // Revision 5eaf945c shipped this file at 886381760 bytes before the catalog moved to a newer one.
      const installed = `${h.directory}/${whisper.filename}`;
      const file = yield* h.fs.open(installed, { flag: "w" });
      yield* file.truncate(886_381_760);
      expect(yield* h.store.isReady(whisper)).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(dependencies)),
);

it.effect("verifies a file an earlier catalog shipped against that file's own digest", () =>
  Effect.gen(function* () {
    const h = yield* harness;
    const updated = {
      ...h.model,
      size: bytes.length + 1,
      sha256: "0".repeat(64),
      superseded: [{ size: h.model.size, sha256: h.model.sha256 }],
    };
    expect(yield* h.store.installedPath(updated)).toBeUndefined();

    yield* h.fs.writeFile(h.stale, bytes);
    // The store remembers a failed digest by size, mtime and inode; a rewrite in the same millisecond keeps all three.
    yield* h.fs.utimes(h.stale, 0, 0);
    expect(yield* h.store.installedPath(updated)).toBe(h.stale);
    expect(yield* h.store.download(updated)).toBe(h.stale);
    expect(h.requests).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(dependencies)),
);

it.effect("discards an oversized partial file instead of sending an unsatisfiable range", () =>
  Effect.gen(function* () {
    const h = yield* harness;
    const partial = `${h.stale}.part`;
    yield* h.fs.writeFile(partial, new Uint8Array(bytes.length + 1));
    h.bodies.current = () => Stream.succeed(bytes);

    const installed = yield* h.store.download(h.model);
    expect(installed).toBe(h.stale);
    expect(h.requests.map((request) => request.headers["range"])).toEqual([undefined]);
    expect([...(yield* h.fs.readFile(installed))]).toEqual([...bytes]);
    expect(yield* h.fs.exists(partial)).toBe(false);
  }).pipe(Effect.provide(dependencies)),
);

it.effect(
  "checks direct files first, deduplicates symlinked folders, and keeps HF cache order",
  () =>
    Effect.gen(function* () {
      const h = yield* harness;
      const path = yield* Path.Path;
      const elsewhere = yield* h.fs.makeTempDirectoryScoped({ prefix: "speech-search-" });
      const writeEntries = (dir: string, count: number) =>
        Effect.forEach(
          Array.from({ length: count }, (_, i) => path.join(dir, `entry-${i}`)),
          (file) => h.fs.writeFileString(file, ""),
          { concurrency: 64, discard: true },
        );
      const voiceBytes = bytes.subarray(0, 32);
      const voice = {
        ...h.model,
        filename: "voice.safetensors",
        size: voiceBytes.length,
        sha256: Hex.encode(
          yield* (yield* Digest.Digest).digest(Digest.sha256, voiceBytes).pipe(Effect.orDie),
        ),
      };

      const hfCache = path.join(elsewhere, "hf-cache");
      const dataset = path.join(hfCache, "datasets--big");
      const hfSnapshot = path.join(hfCache, "models--org", "snapshots", "rev");
      yield* h.fs.makeDirectory(dataset, { recursive: true });
      yield* h.fs.makeDirectory(hfSnapshot, { recursive: true });
      yield* writeEntries(dataset, 5_100);
      yield* h.fs.writeFile(path.join(hfSnapshot, "model.gguf"), bytes);
      expect(yield* h.store.link([h.model], hfCache)).toEqual([h.model]);
      yield* h.store.remove(h.model);

      const direct = path.join(elsewhere, "direct");
      yield* h.fs.makeDirectory(direct, { recursive: true });
      const modelFile = path.join(direct, "model.gguf");
      yield* h.fs.writeFile(modelFile, bytes);
      yield* h.fs.symlink(dataset, path.join(direct, "z-big"));
      expect(yield* h.store.link([h.model], direct)).toEqual([h.model]);
      expect(yield* h.store.linkedFrom(h.model)).toBe(modelFile);

      const noise = path.join(elsewhere, "noise");
      const aliased = path.join(elsewhere, "aliased");
      const nested = path.join(aliased, "a-d1", "d2");
      yield* h.fs.makeDirectory(noise, { recursive: true });
      yield* h.fs.makeDirectory(nested, { recursive: true });
      yield* writeEntries(noise, 600);
      yield* h.fs.writeFile(path.join(nested, "voice.safetensors"), voiceBytes);
      yield* h.fs.symlink(aliased, path.join(aliased, "a-loop"));
      for (let i = 0; i < 10; i += 1) {
        yield* h.fs.symlink(noise, path.join(aliased, `z-link-${i}`));
      }
      expect(yield* h.store.link([voice], aliased)).toEqual([voice]);
      expect(yield* h.store.installedPath(voice)).toBeDefined();
    }).pipe(Effect.scoped, Effect.provide(dependencies)),
);
