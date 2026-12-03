import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { BotDeliverableError, BotId, ProjectId, ThreadId } from "@t3tools/contracts";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { HttpClient, HttpClientRequest, HttpRouter } from "effect/http";
import type * as HttpClientError from "effect/http/HttpClientError";

import * as AssetSigner from "../assets/AssetSigner.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import { layerBotDeliverableRoute } from "../http.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import { layer as deliverableLayer, DeliverableService } from "./DeliverableService.ts";

// End-to-end proof over real HTTP: index a report, publish it, fetch the
// signed link, then revoke and watch the link die. The route, the service,
// the signer and the collection store are all real; only the project store
// and settings are mocked.

const withHarness = (
  workspaceRoot: string,
  body: (
    service: DeliverableService["Service"],
    request: (resource: string) => Effect.Effect<
      {
        readonly status: number;
        readonly headers: Record<string, string>;
        text: Effect.Effect<string, HttpClientError.HttpClientError>;
      },
      HttpClientError.HttpClientError
    >,
  ) => Effect.Effect<void, BotDeliverableError | HttpClientError.HttpClientError>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "simplycode-delroute-" });
    const configLayer = ServerConfig.layerTest(process.cwd(), baseDir).pipe(
      Layer.provideMerge(NodeServices.layer),
    );
    const settingsMock = Layer.mock(ServerSettings.ServerSettingsService)({
      getSettings: Effect.succeed({
        ...DEFAULT_SERVER_SETTINGS,
        botDeliverablesEnabled: true,
      }),
    });
    const projectsMock = Layer.mock(ProjectStore.ProjectStoreV2)({
      get: (projectId) =>
        Effect.succeed(
          projectId === "project-1"
            ? Option.some({ projectId, workspaceRoot } as never)
            : Option.none(),
        ),
    });
    const secretsMock = Layer.mock(ServerSecretStore.ServerSecretStore)({
      getOrCreateRandom: () => Effect.succeed(new Uint8Array(32).fill(7)),
    });
    const signerLayer = AssetSigner.layer.pipe(
      Layer.provide(Layer.mergeAll(secretsMock, NodeCrypto.layer)),
    );
    const serviceLayer = deliverableLayer.pipe(
      Layer.provide(Layer.mergeAll(configLayer, settingsMock, projectsMock, signerLayer)),
    );
    const appLayer = layerBotDeliverableRoute.pipe(
      Layer.provideMerge(serviceLayer),
      Layer.provideMerge(projectsMock),
    );
    // provideMerge in the route graph covers both services at runtime, but
    // merged-graph inference cannot subtract them, so they surface as phantom
    // requirements on the build. Satisfied for real; these instances are idle.
    const services = yield* Layer.build(
      HttpRouter.serve(appLayer, { disableListenLog: true, disableLogger: true }).pipe(
        Layer.provideMerge(NodeHttpServer.layerTest),
      ),
    ).pipe(Effect.provide(Layer.mergeAll(serviceLayer, projectsMock)));
    const client = Context.get(services, HttpClient.HttpClient);
    const request = (resource: string) => client.execute(HttpClientRequest.get(resource));
    const service = Context.get(services, DeliverableService);
    yield* body(service, request);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

const indexInput = {
  logicalKey: "triage-report",
  projectId: ProjectId.make("project-1"),
  title: "Triage report",
  provenance: { botId: BotId.make("planner"), threadId: ThreadId.make("thread-1") },
  items: [{ id: "item-1", kind: "file" as const, label: "triage.md", reference: "triage.md" }],
};

it.effect("publish serves the file over HTTP, revoke and tampering die with a uniform 404", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const workspace = yield* fs.makeTempDirectoryScoped({ prefix: "simplycode-ws-" });
    yield* fs.writeFileString(`${workspace}/triage.md`, "# triage report body");
    yield* withHarness(workspace, (service, request) =>
      Effect.gen(function* () {
        const indexed = yield* service.index(indexInput);
        const published = yield* service.publish({ id: indexed.deliverable.id });
        const urlPath = published.signedUrl.startsWith("http")
          ? new URL(published.signedUrl).pathname
          : published.signedUrl;

        const ok = yield* request(urlPath);
        expect(ok.status).toBe(200);
        expect(yield* ok.text).toBe("# triage report body");
        expect(ok.headers["cache-control"]).toContain("no-store");
        expect(ok.headers["x-content-type-options"]).toBe("nosniff");

        // Unknown, tampered and garbage tokens are the same 404.
        for (const bad of [
          `${urlPath}tampered`,
          "/api/bot-deliverables/not-a-token",
          "/api/bot-deliverables/",
        ]) {
          const response = yield* request(bad);
          expect(response.status).toBe(404);
        }

        yield* service.revokePublish({ id: indexed.deliverable.id });
        const revoked = yield* request(urlPath);
        expect(revoked.status).toBe(404);
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("a junction inside the workspace cannot escape it", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const workspace = yield* fs.makeTempDirectoryScoped({ prefix: "simplycode-ws-esc-" });
    const outside = yield* fs.makeTempDirectoryScoped({ prefix: "simplycode-outside-" });
    yield* fs.writeFileString(`${outside}/secret.txt`, "outside the workspace");
    // Junctions need no elevation on Windows; skip silently if the platform refuses.
    const linked = yield* Effect.promise(() =>
      import("node:fs/promises").then((nfs) =>
        nfs.symlink(outside, `${workspace}\\link`, "junction").then(
          () => true,
          () => false,
        ),
      ),
    );
    if (!linked) return;
    yield* withHarness(workspace, (service, request) =>
      Effect.gen(function* () {
        // The string form passes index validation: no "..", not absolute.
        const indexed = yield* service.index({
          ...indexInput,
          items: [
            {
              id: "item-1",
              kind: "file" as const,
              label: "secret.txt",
              reference: "link/secret.txt",
            },
          ],
        });
        const published = yield* service.publish({ id: indexed.deliverable.id });
        const urlPath = published.signedUrl.startsWith("http")
          ? new URL(published.signedUrl).pathname
          : published.signedUrl;
        const response = yield* request(urlPath);
        expect(response.status).toBe(404);
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);
