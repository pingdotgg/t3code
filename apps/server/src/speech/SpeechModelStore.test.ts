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
  const requests: HttpClientRequest.HttpClientRequest[] = [];
  const transportFailure = (request: HttpClientRequest.HttpClientRequest) =>
    new HttpClientError.HttpClientError({
      reason: new HttpClientError.TransportError({ request, cause: new Error("reset") }),
    });
  const ranges = { honored: true };
  const bodies = {
    current: (
      request: HttpClientRequest.HttpClientRequest,
    ): Stream.Stream<Uint8Array, HttpClientError.HttpClientError> =>
      Stream.fail(transportFailure(request)),
  };
  const client = HttpClient.make((request) =>
    Effect.sync(() => {
      requests.push(request);
      const body = bodies.current(request);
      const from = Number(/^bytes=(\d+)-$/.exec(request.headers["range"] ?? "")?.[1] ?? 0);
      const resumed = ranges.honored && from > 0;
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
    ranges,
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
    const auditFiles = yield* h.fs.readDirectory(`${h.directory}/../../audit`);
    const auditLines = (yield* h.fs.readFileString(`${h.directory}/../../audit/${auditFiles[0]!}`))
      .split("\n")
      .filter(Boolean)
      .map(
        (line) =>
          JSON.parse(line) as { url: string; bytes?: number; error?: string; sha256?: string },
      );
    const failedAudit = auditLines.find((line) => line.error !== undefined);
    expect(failedAudit).toMatchObject({ url: pinnedUrl, bytes: SPLIT, error: expect.any(String) });
    const audit = auditLines.find((line) => typeof line.sha256 === "string");
    expect(audit).toMatchObject({
      url: pinnedUrl,
      bytes: bytes.length - SPLIT,
      sha256: h.model.sha256,
    });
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
    expect(yield* h.fs.readDirectory(h.directory)).toEqual(["model.gguf"]);
    expect(yield* h.store.installedPath(h.model)).toBeUndefined();
    const auditFiles = yield* h.fs.readDirectory(`${h.directory}/../../audit`);
    const auditLines = yield* h.fs.readFileString(`${h.directory}/../../audit/${auditFiles[0]!}`);
    const audit = JSON.parse(auditLines.split("\n")[0]!) as { url: string; error?: string };
    expect(audit).toMatchObject({
      url: expect.stringContaining("huggingface.co"),
      error: expect.any(String),
    });
  }).pipe(Effect.provide(dependencies)),
);

it.effect("resumes bytes a failed download already received on the next download", () =>
  Effect.gen(function* () {
    const h = yield* harness;
    h.bodies.current = (request) =>
      request.headers["range"]
        ? Stream.fail(h.transportFailure(request))
        : Stream.concat(
            Stream.succeed(bytes.subarray(0, SPLIT)),
            Stream.fail(h.transportFailure(request)),
          );
    const failed = yield* Effect.result(h.store.download(h.model));
    expect(failed._tag).toBe("Failure");

    h.bodies.current = (request) =>
      Stream.succeed(request.headers["range"] ? bytes.subarray(SPLIT) : bytes);
    const firstRetry = h.requests.length;
    const installed = yield* h.store.download(h.model);
    expect([...(yield* h.fs.readFile(installed))]).toEqual([...bytes]);
    expect(h.requests[firstRetry]?.headers["range"]).toBe(`bytes=${SPLIT}-`);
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
      // The bytes held over from the cancelled run are audited with the resumed ones.
      const auditFiles = yield* h.fs.readDirectory(`${h.directory}/../../audit`);
      const verifiedRows = (yield* h.fs.readFileString(
        `${h.directory}/../../audit/${auditFiles[0]!}`,
      ))
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { bytes?: number; sha256?: string })
        .filter((line) => line.sha256 === h.model.sha256);
      expect(verifiedRows.map((line) => line.bytes)).toEqual([SPLIT, bytes.length - SPLIT]);
    }).pipe(Effect.provide(dependencies)),
);

it.effect("audits only the full body when a resumed download's server ignores the range", () =>
  Effect.gen(function* () {
    const h = yield* harness;
    yield* h.fs.writeFile(`${h.stale}.part`, bytes.subarray(0, SPLIT));
    h.ranges.honored = false;
    h.bodies.current = () => Stream.succeed(bytes);
    expect([...(yield* h.fs.readFile(yield* h.store.download(h.model)))]).toEqual([...bytes]);
    const auditFiles = yield* h.fs.readDirectory(`${h.directory}/../../audit`);
    const verifiedRows = (yield* h.fs.readFileString(
      `${h.directory}/../../audit/${auditFiles[0]!}`,
    ))
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { bytes?: number; sha256?: string })
      .filter((line) => line.sha256 === h.model.sha256);
    expect(verifiedRows.map((line) => line.bytes)).toEqual([bytes.length]);
  }).pipe(Effect.provide(dependencies)),
);

it.effect("keeps retrying while each dropped connection still delivers bytes", () =>
  Effect.gen(function* () {
    const h = yield* harness;
    h.bodies.current = (request) => {
      const from = Number(/^bytes=(\d+)-$/.exec(request.headers["range"] ?? "")?.[1] ?? 0);
      return Stream.concat(
        Stream.succeed(bytes.subarray(from, from + 8)),
        from + 8 >= bytes.length ? Stream.empty : Stream.fail(h.transportFailure(request)),
      );
    };
    expect([...(yield* h.fs.readFile(yield* h.store.download(h.model)))]).toEqual([...bytes]);
    expect(h.requests).toHaveLength(bytes.length / 8);
  }).pipe(Effect.provide(dependencies)),
);

it.effect("links through stray whitespace pasted around an existing folder", () =>
  Effect.gen(function* () {
    const h = yield* harness;
    const path = yield* Path.Path;
    const elsewhere = yield* h.fs.makeTempDirectoryScoped({ prefix: "speech-pasted-" });
    yield* h.fs.writeFile(path.join(elsewhere, "model.gguf"), bytes);

    expect(yield* h.store.link([h.model], ` ${elsewhere} \n`)).toEqual([h.model.id]);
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

    expect(yield* h.store.link([h.model], impostor)).toEqual([]);
    expect(yield* h.store.linkedFrom(h.model)).toBeUndefined();

    expect(yield* h.store.link([h.model], spaced)).toEqual([h.model.id]);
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
