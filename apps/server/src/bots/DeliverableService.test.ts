import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { BotDeliverableError, BotId, ProjectId, ThreadId } from "@t3tools/contracts";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as TestClock from "effect/testing/TestClock";

import * as AssetSigner from "../assets/AssetSigner.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import { layer as deliverableLayer, DeliverableService } from "./DeliverableService.ts";

const indexInput = {
  logicalKey: "triage-report",
  projectId: ProjectId.make("project-1"),
  title: "Triage report",
  provenance: { botId: BotId.make("planner"), threadId: ThreadId.make("thread-1") },
  items: [
    { id: "item-1", kind: "report" as const, label: "Summary", reference: "reports/triage.md" },
  ],
};

const withService = (
  enabled: boolean,
  body: (service: DeliverableService["Service"]) => Effect.Effect<void, BotDeliverableError>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "simplycode-deliverables-" });
    const configLayer = ServerConfig.layerTest(process.cwd(), baseDir).pipe(
      Layer.provideMerge(NodeServices.layer),
    );
    const settingsMock = Layer.mock(ServerSettings.ServerSettingsService)({
      getSettings: Effect.succeed({
        ...DEFAULT_SERVER_SETTINGS,
        botDeliverablesEnabled: enabled,
      }),
    });
    const projectsMock = Layer.mock(ProjectStore.ProjectStoreV2)({
      get: (projectId) =>
        Effect.succeed(
          projectId === "project-1"
            ? Option.some({ projectId, workspaceRoot: "/project" } as never)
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
    yield* Effect.gen(function* () {
      const service = yield* DeliverableService;
      yield* body(service);
    }).pipe(Effect.provide(serviceLayer));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

it.effect("index and publish refuse and write nothing when the flag is off", () =>
  withService(false, (service) =>
    Effect.gen(function* () {
      const indexed = yield* service.index(indexInput).pipe(Effect.result);
      expect(indexed._tag).toBe("Failure");
      const published = yield* service.publish({ id: "del-1" as never }).pipe(Effect.result);
      expect(published._tag).toBe("Failure");
      expect((yield* service.list({})).deliverables).toHaveLength(0);
    }),
  ),
);

it.effect("index validates the project, versions repeat logical keys, never auto-publishes", () =>
  withService(true, (service) =>
    Effect.gen(function* () {
      const missing = yield* service
        .index({ ...indexInput, projectId: ProjectId.make("nope") })
        .pipe(Effect.result);
      expect(missing._tag).toBe("Failure");

      const first = yield* service.index(indexInput);
      expect(first.deliverable.version).toBe(1);
      expect(first.deliverable.visibility).toBe("project");
      expect(first.deliverable.signedToken).toBeUndefined();

      const second = yield* service.index(indexInput);
      expect(second.deliverable.version).toBe(2);
      expect(second.deliverable.visibility).toBe("project");
    }),
  ),
);

it.effect("index rejects file items with unsafe paths", () =>
  withService(true, (service) =>
    Effect.gen(function* () {
      const result = yield* service
        .index({
          ...indexInput,
          items: [{ id: "item-1", kind: "file" as const, label: "Bad", reference: "../secret" }],
        })
        .pipe(Effect.result);
      expect(result._tag).toBe("Failure");
    }),
  ),
);

it.effect("publish signs, verify succeeds while valid, fails after revoke", () =>
  withService(true, (service) =>
    Effect.gen(function* () {
      const { deliverable } = yield* service.index(indexInput);
      const published = yield* service.publish({ id: deliverable.id, ttlSeconds: 3600 });
      expect(published.deliverable.visibility).toBe("signed_link");
      // The bearer token is never in the read model; the URL is surfaced once.
      expect(published.deliverable.signedToken).toBeUndefined();
      expect(published.deliverable.signedExpiresAt).toBeDefined();
      expect(published.signedUrl).toContain("/api/bot-deliverables/");

      const token = published.signedUrl.split("/").pop()!;
      expect(yield* service.verifySignedToken(token)).toBe(true);
      const resolved = yield* service.resolveSignedDeliverable(token);
      expect(resolved?.deliverable.id).toBe(deliverable.id);
      // A tampered token never verifies.
      expect(yield* service.verifySignedToken(`${token}tampered`)).toBe(false);
      expect(yield* service.resolveSignedDeliverable(`${token}tampered`)).toBeNull();

      yield* service.revokePublish({ id: deliverable.id });
      expect(yield* service.verifySignedToken(token)).toBe(false);
      const { deliverables } = yield* service.list({});
      const reloaded = deliverables.find((entry) => entry.id === deliverable.id);
      expect(reloaded?.visibility).toBe("project");
      expect(reloaded?.signedToken).toBeUndefined();
      expect(reloaded?.signedExpiresAt).toBeUndefined();
    }),
  ),
);

it.effect("publish rejects a past expiry through ttl bounds and verification honours expiry", () =>
  withService(true, (service) =>
    Effect.gen(function* () {
      const { deliverable } = yield* service.index(indexInput);
      // ttl lower than the minimum is clamped up to 60 seconds, not down.
      const published = yield* service.publish({ id: deliverable.id, ttlSeconds: 1 });
      const token = published.signedUrl.split("/").pop()!;
      expect(yield* service.verifySignedToken(token)).toBe(true);
      const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
      const expiresAtMs = Date.parse(published.deliverable.signedExpiresAt!);
      expect(expiresAtMs - nowMs).toBeGreaterThan(30_000);
    }),
  ),
);

it.effect("list filters by project, bot and kind", () =>
  withService(true, (service) =>
    Effect.gen(function* () {
      yield* service.index(indexInput);
      yield* service.index({
        ...indexInput,
        logicalKey: "test-run",
        provenance: { botId: BotId.make("dev") },
        items: [
          {
            id: "item-2",
            kind: "test_result" as const,
            label: "Tests",
            reference: "run-1",
            passed: true,
          },
        ],
      });
      expect((yield* service.list({})).deliverables).toHaveLength(2);
      expect((yield* service.list({ botId: BotId.make("planner") })).deliverables).toHaveLength(1);
      expect((yield* service.list({ kind: "test_result" })).deliverables).toHaveLength(1);
      expect(
        (yield* service.list({ projectId: ProjectId.make("other") })).deliverables,
      ).toHaveLength(0);
    }),
  ),
);

it.effect(
  "expiry and token hygiene: resolution dies with the clock, list never carries the token",
  () =>
    withService(true, (service) =>
      Effect.gen(function* () {
        const { deliverable } = yield* service.index(indexInput);
        const published = yield* service.publish({ id: deliverable.id, ttlSeconds: 60 });
        const token = published.signedUrl.split("/").pop()!;
        expect(yield* service.resolveSignedDeliverable(token)).not.toBeNull();
        const listed = (yield* service.list({})).deliverables.find((e) => e.id === deliverable.id);
        expect(listed?.visibility).toBe("signed_link");
        expect(listed && "signedToken" in listed ? listed.signedToken : undefined).toBeUndefined();
        yield* TestClock.adjust("61 seconds");
        expect(yield* service.verifySignedToken(token)).toBe(false);
        expect(yield* service.resolveSignedDeliverable(token)).toBeNull();
      }),
    ),
);
