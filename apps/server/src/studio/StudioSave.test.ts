import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { StudioError } from "@t3tools/contracts/studio";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpRouter from "effect/http/HttpRouter";

import * as AssetSigner from "../assets/AssetSigner.ts";
import * as PayloadSigner from "../auth/PayloadSigner.ts";
import * as ServerConfig from "../config.ts";
import * as KnownWorkspaces from "../workspace/KnownWorkspaces.ts";
import * as WorkspaceEntries from "../workspace/WorkspaceEntries.ts";
import * as WorkspaceFileSystem from "../workspace/WorkspaceFileSystem.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as StudioSave from "./StudioSave.ts";

const UNKNOWN_WORKSPACE_NAME = "not-a-workspace";
const layerKnownWorkspacesTest = Layer.succeed(
  KnownWorkspaces.KnownWorkspaces,
  KnownWorkspaces.KnownWorkspaces.of({
    contains: (realPath) => Effect.succeed(!realPath.includes(UNKNOWN_WORKSPACE_NAME)),
    assertContains: (cwd) =>
      cwd.includes(UNKNOWN_WORKSPACE_NAME)
        ? Effect.fail(new KnownWorkspaces.UnknownWorkspaceError({ cwd }))
        : Effect.void,
  }),
);

const layerAssetSignerTest = Layer.effect(
  AssetSigner.AssetSigner,
  PayloadSigner.fromSecret(new Uint8Array(32).fill(7)),
).pipe(Layer.provide(NodeCrypto.layerMac));

const layerDeps = Layer.mergeAll(
  WorkspaceFileSystem.layer.pipe(
    Layer.provide(layerKnownWorkspacesTest),
    Layer.provideMerge(WorkspaceEntries.layer),
    Layer.provideMerge(WorkspacePaths.layer),
    Layer.provideMerge(
      ServerConfig.ServerConfig.layerTest(process.cwd(), { prefix: "t3-studio-save-test-" }),
    ),
  ),
  layerAssetSignerTest,
).pipe(Layer.provideMerge(NodeServices.layer));

const serveSaveRoute = Effect.gen(function* () {
  const services = yield* Layer.build(
    HttpRouter.serve(StudioSave.layerStudioSaveRoute, {
      disableListenLog: true,
      disableLogger: true,
    }).pipe(Layer.provideMerge(layerDeps), Layer.provideMerge(NodeHttpServer.layerTest)),
  );
  const client = Context.get(services, HttpClient.HttpClient);
  const issue = (input: {
    cwd: string;
    relativePath: string;
    sizeBytes: number;
    keepExisting?: boolean;
  }) => StudioSave.issueStudioSaveUrl(input).pipe(Effect.provideContext(services));
  const post = (relativeUrl: string, bytes: Uint8Array) =>
    client.execute(
      HttpClientRequest.post(relativeUrl).pipe(HttpClientRequest.bodyUint8Array(bytes)),
    );
  return { issue, post };
});

const makeWorkspace = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-studio-save-" });
}).pipe(Effect.provide(NodeServices.layer));

const fileState = (absolutePath: string) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    return (yield* fileSystem.exists(absolutePath))
      ? [...(yield* fileSystem.readFile(absolutePath))]
      : undefined;
  }).pipe(Effect.provide(NodeServices.layer));

describe("StudioSave", () => {
  it.effect("writes the posted bytes to the path the URL was issued for", () =>
    Effect.gen(function* () {
      const { issue, post } = yield* serveSaveRoute;
      const path = yield* Path.Path;
      const cwd = yield* makeWorkspace;
      const bytes = new Uint8Array([0, 1, 0, 255, 10]);

      const { relativeUrl, expiresAt } = yield* issue({
        cwd,
        relativePath: "decks/q1.deck",
        sizeBytes: bytes.byteLength,
      });
      expect(relativeUrl.startsWith(`${StudioSave.STUDIO_SAVE_ROUTE_PREFIX}/`)).toBe(true);
      expect(expiresAt).toBe(5 * 60_000);
      const response = yield* post(relativeUrl, bytes);

      expect(response.status).toBe(204);
      expect(yield* fileState(path.join(cwd, "decks/q1.deck"))).toEqual([...bytes]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("an agent's export keeps an existing file and says the name it took", () =>
    Effect.gen(function* () {
      const { issue, post } = yield* serveSaveRoute;
      const path = yield* Path.Path;
      const cwd = yield* makeWorkspace;
      const save = (byte: number) =>
        Effect.gen(function* () {
          const { relativeUrl } = yield* issue({
            cwd,
            relativePath: "out/film.mp4",
            sizeBytes: 1,
            keepExisting: true,
          });
          const response = yield* post(relativeUrl, new Uint8Array([byte]));
          return { status: response.status, body: yield* response.json };
        });

      expect(yield* save(1)).toEqual({ status: 200, body: { relativePath: "out/film.mp4" } });
      expect(yield* save(2)).toEqual({ status: 200, body: { relativePath: "out/film (2).mp4" } });
      expect(yield* fileState(path.join(cwd, "out/film.mp4"))).toEqual([1]);
      expect(yield* fileState(path.join(cwd, "out/film (2).mp4"))).toEqual([2]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("refuses a tampered or malformed token", () =>
    Effect.gen(function* () {
      const { issue, post } = yield* serveSaveRoute;
      const path = yield* Path.Path;
      const cwd = yield* makeWorkspace;
      const bytes = new Uint8Array([1, 2, 3]);
      const { relativeUrl } = yield* issue({ cwd, relativePath: "a.bin", sizeBytes: 3 });
      const other = yield* issue({ cwd, relativePath: "b.bin", sizeBytes: 3 });
      const [payload, signature] = relativeUrl
        .slice(`${StudioSave.STUDIO_SAVE_ROUTE_PREFIX}/`.length)
        .split(".") as [string, string];
      const otherPayload = other.relativeUrl
        .slice(`${StudioSave.STUDIO_SAVE_ROUTE_PREFIX}/`.length)
        .split(".")[0];
      const flip = (value: string) => (value[0] === "A" ? "B" : "A") + value.slice(1);

      for (const token of [
        `${flip(payload)}.${signature}`,
        `${payload}.${flip(signature)}`,
        `${otherPayload}.${signature}`,
        `${payload}.${signature}.extra`,
        payload,
        `.${signature}`,
      ]) {
        const response = yield* post(`${StudioSave.STUDIO_SAVE_ROUTE_PREFIX}/${token}`, bytes);
        expect(response.status, token).toBe(404);
      }
      expect(yield* fileState(path.join(cwd, "a.bin"))).toBeUndefined();
      expect(yield* fileState(path.join(cwd, "b.bin"))).toBeUndefined();
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("refuses a URL once it has expired", () =>
    Effect.gen(function* () {
      const { issue, post } = yield* serveSaveRoute;
      const path = yield* Path.Path;
      const cwd = yield* makeWorkspace;
      const bytes = new Uint8Array([1]);
      const { relativeUrl, expiresAt } = yield* issue({ cwd, relativePath: "a.bin", sizeBytes: 1 });

      yield* TestClock.setTime(expiresAt + 1);
      expect((yield* post(relativeUrl, bytes)).status).toBe(404);
      expect(yield* fileState(path.join(cwd, "a.bin"))).toBeUndefined();
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("refuses a body of any other size than the one issued", () =>
    Effect.gen(function* () {
      const { issue, post } = yield* serveSaveRoute;
      const path = yield* Path.Path;
      const cwd = yield* makeWorkspace;
      const { relativeUrl } = yield* issue({ cwd, relativePath: "a.bin", sizeBytes: 4 });

      for (const bytes of [new Uint8Array(3), new Uint8Array(5), new Uint8Array(0)]) {
        expect((yield* post(relativeUrl, bytes)).status).toBe(400);
      }
      expect(yield* fileState(path.join(cwd, "a.bin"))).toBeUndefined();
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("issues no URL for a file over the size limit", () =>
    Effect.gen(function* () {
      const { issue } = yield* serveSaveRoute;
      const cwd = yield* makeWorkspace;
      const error = yield* issue({
        cwd,
        relativePath: "huge.bin",
        sizeBytes: StudioSave.STUDIO_SAVE_MAX_BYTES + 1,
      }).pipe(Effect.flip);
      expect(error).toBeInstanceOf(StudioError);
    }),
  );

  it.effect("answers 403 and writes nothing outside a known workspace", () =>
    Effect.gen(function* () {
      const { issue, post } = yield* serveSaveRoute;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const parentDir = yield* makeWorkspace;
      const cwd = path.join(parentDir, "workspace");
      const unknown = path.join(parentDir, UNKNOWN_WORKSPACE_NAME);
      yield* fileSystem.makeDirectory(path.join(cwd, ".git"), { recursive: true });
      yield* fileSystem.makeDirectory(unknown);
      const bytes = new Uint8Array([1, 2]);

      for (const relativePath of [
        "../escape.bin",
        path.join(parentDir, "abs.bin"),
        ".git/config",
      ]) {
        const { relativeUrl } = yield* issue({ cwd, relativePath, sizeBytes: 2 });
        expect((yield* post(relativeUrl, bytes)).status, relativePath).toBe(403);
      }
      // The URL is signed for any cwd; the workspace is only checked when the bytes arrive.
      const { relativeUrl } = yield* issue({ cwd: unknown, relativePath: "a.bin", sizeBytes: 2 });
      expect((yield* post(relativeUrl, bytes)).status).toBe(403);
      expect(yield* fileSystem.readDirectory(unknown)).toEqual([]);
      expect((yield* fileSystem.readDirectory(parentDir)).toSorted()).toEqual([
        UNKNOWN_WORKSPACE_NAME,
        "workspace",
      ]);
      expect(yield* fileSystem.readDirectory(path.join(cwd, ".git"))).toEqual([]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
