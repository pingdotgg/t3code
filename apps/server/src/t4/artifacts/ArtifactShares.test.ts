import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ARTIFACT_SHARE_TTL_MS, type ArtifactId } from "@t3tools/contracts/artifacts";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  SHARED_ARTIFACT_FILE_ROUTE,
  SHARED_ARTIFACT_ROUTE,
} from "@t3tools/contracts/sharedArtifactPaths";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as HttpRouter from "effect/http/HttpRouter";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import { CloudManagedEndpointRuntime } from "../../cloud/ManagedEndpointRuntime.ts";
import * as ServerConfig from "../../config.ts";
import ArtifactsMigration from "../../persistence/T4Migrations/003_Artifacts.ts";
import ArtifactSharesMigration from "../../persistence/T4Migrations/004_ArtifactShares.ts";
import * as ArtifactShareRoutes from "./artifactShareRoutes.ts";
import * as ArtifactShares from "./ArtifactShares.ts";
import * as ArtifactStore from "./ArtifactStore.ts";

/** T3 Connect's address for this machine, which a test can move or take away. */
const makeLayer = (address: { hostname: string | null }) =>
  ArtifactShares.layer.pipe(
    Layer.provideMerge(ArtifactStore.layer),
    Layer.provide(
      Layer.succeed(
        CloudManagedEndpointRuntime,
        CloudManagedEndpointRuntime.of({
          applyConfig: () => Effect.succeed({ status: "disabled" }),
          inspectConnector: Effect.sync(() =>
            address.hostname === null
              ? null
              : {
                  pid: 1,
                  readyConnections: 1,
                  hostname: address.hostname,
                  origin: null,
                  protocol: "http2",
                  connectedOrConfiguredAt: Effect.succeed(0),
                },
          ),
          readinessChanged: Stream.empty,
          recoveryRequests: Stream.empty,
          requestRecovery: () => Effect.void,
          restartConnector: () => Effect.succeed(false),
          tunnelConnected: Stream.empty,
          tunnelWanted: Stream.empty,
          withLinkStateLock: (effect) => effect,
        }),
      ),
    ),
    Layer.provide(ServerSecretStore.layer),
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t4-artifact-shares-" })),
    Layer.provideMerge(
      Layer.effectDiscard(ArtifactsMigration.pipe(Effect.andThen(ArtifactSharesMigration))),
    ),
    Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

const publish = (content: string, options: { artifactId?: ArtifactId; title?: string } = {}) =>
  Effect.flatMap(ArtifactStore.ArtifactStore, (store) =>
    store.publishText({
      fileName: "offer.html",
      content,
      threadId: ThreadId.make("thread-a"),
      projectId: null,
      author: "agent",
      ...options,
    }),
  ).pipe(Effect.map(({ artifact }) => artifact));

const credentialOf = (url: string) => url.slice(url.indexOf("#") + 1);

/** What a visitor with this link reads, or null when it opens nothing. */
const visit = (url: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const shares = yield* ArtifactShares.ArtifactShares;
    const { shared, path } = yield* shares.open(credentialOf(url));
    return { title: shared.title, text: yield* fs.readFileString(path) };
  }).pipe(Effect.catchTags({ SharedArtifactClosedError: () => Effect.succeed(null) }));

describe("ArtifactShares", () => {
  it.effect("shows the version that was shared until the owner shares a newer one", () =>
    Effect.gen(function* () {
      const store = yield* ArtifactStore.ArtifactStore;
      const shares = yield* ArtifactShares.ArtifactShares;
      const first = yield* publish("one", { title: "Offer" });
      assert.isNull(first.share);

      // The owner is still typing: the link shows what was there when it was made.
      const typed = yield* store.save({
        artifactId: first.id,
        baseAttachmentId: first.latest.attachmentId,
        editId: "typing",
        content: "typed",
      });
      const { url } = yield* shares.share(first.id);
      assert.match(url, /^https:\/\/box\.connect\.test\/shared#[\w-]{22}\.[\w-]{22}$/);
      yield* store.save({
        artifactId: first.id,
        baseAttachmentId: typed.latest.attachmentId,
        editId: "typing",
        content: "typed more",
      });
      yield* publish("from the agent", { artifactId: first.id, title: "Internal draft" }).pipe(
        Effect.ignore,
      );
      yield* store.rename({ artifactId: first.id, title: "Internal name" });
      assert.deepStrictEqual(yield* visit(url), { title: "Offer", text: "typed" });
      assert.strictEqual((yield* store.get(first.id)).share?.version, 2);

      assert.strictEqual((yield* shares.share(first.id)).url, url);
      assert.deepStrictEqual(yield* visit(url), { title: "Internal name", text: "typed more" });
      assert.strictEqual((yield* shares.link(first.id)).url, url);
    }).pipe(Effect.scoped, Effect.provide(makeLayer({ hostname: "box.connect.test" }))),
  );

  it.effect("opens nothing for a forged link, or another artifact's signature", () =>
    Effect.gen(function* () {
      const shares = yield* ArtifactShares.ArtifactShares;
      const [mine, other] = [yield* publish("mine"), yield* publish("other")];
      const link = credentialOf((yield* shares.share(mine.id)).url);
      const [shareId = "", signature = ""] = link.split(".");
      const [, otherSignature = ""] = credentialOf((yield* shares.share(other.id)).url).split(".");

      for (const forged of [
        "",
        ".",
        shareId,
        `${shareId}.`,
        `.${signature}`,
        `${shareId}.${otherSignature}`,
        `${shareId}.${signature}.${signature}`,
        `${shareId}.${signature.slice(0, -1)}`,
        `${shareId}.${signature}=`,
        `${mine.id}.${signature}`,
        `${shareId}' OR 1=1 --.${signature}`,
      ]) {
        const refused = yield* Effect.flip(shares.open(forged));
        assert.strictEqual(refused._tag, "SharedArtifactClosedError", forged);
      }
      assert.strictEqual((yield* shares.open(link)).shared.fileName, "offer.html");
    }).pipe(Effect.scoped, Effect.provide(makeLayer({ hostname: "box.connect.test" }))),
  );

  it.effect("ends a link at once, and a later one never revives it", () =>
    Effect.gen(function* () {
      const store = yield* ArtifactStore.ArtifactStore;
      const shares = yield* ArtifactShares.ArtifactShares;
      const artifact = yield* publish("offer");
      const old = yield* shares.share(artifact.id);
      assert.isNull((yield* shares.unshare(artifact.id)).share);
      assert.isNull(yield* visit(old.url));
      assert.isNull((yield* shares.link(artifact.id)).url);

      const next = yield* shares.share(artifact.id);
      assert.notStrictEqual(next.url, old.url);
      assert.isNull(yield* visit(old.url));
      assert.isNotNull(yield* visit(next.url));

      yield* store.remove(artifact.id);
      assert.isNull(yield* visit(next.url));
    }).pipe(Effect.scoped, Effect.provide(makeLayer({ hostname: "box.connect.test" }))),
  );

  it.effect("expires after a week, and sharing again renews the same link", () =>
    Effect.gen(function* () {
      const shares = yield* ArtifactShares.ArtifactShares;
      const artifact = yield* publish("offer");
      const { url } = yield* shares.share(artifact.id);
      yield* TestClock.adjust(ARTIFACT_SHARE_TTL_MS - 1);
      assert.isNotNull(yield* visit(url));
      yield* TestClock.adjust(1);
      assert.isNull(yield* visit(url));
      assert.isNull((yield* shares.link(artifact.id)).url);

      assert.strictEqual((yield* shares.share(artifact.id)).url, url);
      assert.isNotNull(yield* visit(url));
    }).pipe(Effect.scoped, Effect.provide(makeLayer({ hostname: "box.connect.test" }))),
  );

  it.effect("works only on the address it was made for", () => {
    const address = { hostname: null as string | null };
    return Effect.gen(function* () {
      const store = yield* ArtifactStore.ArtifactStore;
      const shares = yield* ArtifactShares.ArtifactShares;
      const artifact = yield* publish("offer");
      const refused = yield* Effect.flip(shares.share(artifact.id));
      assert.strictEqual(refused.reason, "sharing_unavailable");
      assert.include(refused.message, "T3 Connect");
      assert.isNull((yield* store.get(artifact.id)).share);

      address.hostname = "box.connect.test";
      const { url } = yield* shares.share(artifact.id);
      assert.isNotNull(yield* visit(url));
      address.hostname = "moved.connect.test";
      assert.isNull(yield* visit(url));
      assert.isNull((yield* shares.link(artifact.id)).url);
      assert.include((yield* shares.share(artifact.id)).url, "https://moved.connect.test/shared#");
    }).pipe(Effect.scoped, Effect.provide(makeLayer(address)));
  });

  it.effect("serves the file only as a private download", () =>
    Effect.gen(function* () {
      const shares = yield* ArtifactShares.ArtifactShares;
      // The web handler below runs on the real clock.
      yield* TestClock.setTime(yield* TestClock.withLive(Clock.currentTimeMillis));
      const { id } = yield* publish("<script>steal()</script>", { title: "Offer" });
      const { url } = yield* shares.share(id);
      const { handler, dispose } = HttpRouter.toWebHandler(
        ArtifactShareRoutes.layer.pipe(
          Layer.provide(Layer.succeed(ArtifactShares.ArtifactShares, shares)),
          Layer.provideMerge(
            Layer.mergeAll(NodeHttpPlatform.layer, NodeServices.layer, NodeCrypto.layerDigest),
          ),
        ),
        { disableLogger: true },
      );
      yield* Effect.addFinalizer(() => Effect.promise(dispose));
      const post = (route: string, body: string) =>
        Effect.promise(() =>
          handler(new Request(`http://localhost${route}`, { method: "POST", body })),
        );
      const link = JSON.stringify({ credential: credentialOf(url) });

      const details = yield* post(SHARED_ARTIFACT_ROUTE, link);
      const shown = yield* Effect.promise(() => details.json());
      assert.deepInclude(shown, { title: "Offer", fileName: "offer.html" });
      assert.sameMembers(Object.keys(shown as object), [
        "title",
        "fileName",
        "mimeType",
        "sizeBytes",
        "expiresAt",
      ]);

      const file = yield* post(SHARED_ARTIFACT_FILE_ROUTE, link);
      assert.strictEqual(yield* Effect.promise(() => file.text()), "<script>steal()</script>");
      assert.strictEqual(file.headers.get("content-type"), "application/octet-stream");
      assert.strictEqual(
        file.headers.get("content-security-policy"),
        "default-src 'none'; sandbox",
      );
      assert.match(file.headers.get("content-disposition") ?? "", /^attachment/);
      for (const response of [details, file]) {
        assert.strictEqual(response.headers.get("cache-control"), "no-store");
        assert.strictEqual(response.headers.get("x-content-type-options"), "nosniff");
      }

      yield* shares.unshare(id);
      const answers = new Set<string>();
      for (const body of [
        link,
        "{}",
        "not json",
        JSON.stringify({ credential: "a".repeat(5000) }),
      ]) {
        for (const route of [SHARED_ARTIFACT_ROUTE, SHARED_ARTIFACT_FILE_ROUTE]) {
          const refused = yield* post(route, body);
          assert.strictEqual(refused.status, 403);
          answers.add(yield* Effect.promise(() => refused.text()));
        }
      }
      // The same words every time: a visitor learns nothing about why.
      assert.strictEqual(answers.size, 1);
    }).pipe(Effect.scoped, Effect.provide(makeLayer({ hostname: "box.connect.test" }))),
  );
});
