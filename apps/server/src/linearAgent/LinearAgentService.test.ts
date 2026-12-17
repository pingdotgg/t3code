import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { LinearAgentError, type ManagedPolicyDocument } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as LinearAgentOutbox from "./LinearAgentOutbox.ts";
import * as LinearAgentService from "./LinearAgentService.ts";
import { LinearAgentStore } from "./LinearAgentStore.ts";
import { fakeApi, fakeHttp, fakeOAuth, memoryStore, fakePublicAccess } from "./testKit.ts";

const harness = (
  policy?: ManagedPolicyDocument,
  ping?: (nonce: string) => Response,
  publicAccess = fakePublicAccess(),
  oauth: Parameters<typeof fakeOAuth>[0] = {},
) => {
  const http = fakeHttp(({ form, path }) =>
    path === "/api/linear-agent/ping" && ping !== undefined
      ? ping(form.get("nonce") ?? "")
      : new Response(null, { status: 404 }),
  );
  return LinearAgentService.layer.pipe(
    Layer.provide(LinearAgentOutbox.layer),
    Layer.provideMerge(memoryStore),
    Layer.provide(http.layer),
    Layer.provide(fakeApi()),
    Layer.provide(
      fakeOAuth({
        revoke: () => Effect.succeed(true),
        removeSecret: () => Effect.void,
        ...oauth,
      }),
    ),
    Layer.provide(ManagedPolicy.layerTest(policy)),
    Layer.provide(publicAccess.layer),
    Layer.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-linear-agent-" }).pipe(
        Layer.provide(NodeServices.layer),
      ),
    ),
  );
};

describe("LinearAgentService policy", () => {
  it.effect.each([
    { limits: { linearAgent: false }, code: "linear-agent" },
    { limits: { connect: false }, code: "public-access" },
    { limits: { webhookTasks: false }, code: "webhook-tasks" },
  ] as const)("refuses every setup mutation when the policy denies $code", ({ limits, code }) =>
    Effect.gen(function* () {
      const service = yield* LinearAgentService.LinearAgentService;
      const status = yield* service.status;
      assert.strictEqual(status.state, "blocked");
      assert.strictEqual(status.blockedBy, "Acme");
      assert.strictEqual(status.blockedReasonCode, code);
      const attempts: ReadonlyArray<Effect.Effect<unknown, LinearAgentError>> = [
        service.saveApp({ clientId: "x" }),
        service.checkPublicUrl({}),
        service.startInstall({ callback: "loopback" }),
        service.setEnabled(true),
        service.listTeams("org-1"),
        service.saveRoute({} as never),
        service.listProjects({ organizationId: "org-1" }),
        service.saveProjectDefault({} as never),
        service.startTest({ organizationId: "org-1" }),
      ];
      for (const attempt of attempts) {
        const result = yield* Effect.result(attempt);
        assert.isTrue(result._tag === "Failure");
        if (result._tag === "Failure") {
          assert.strictEqual(result.failure.code, "blocked-by-policy");
          assert.strictEqual(result.failure.message, "Blocked by Acme policy");
        }
      }
      // Revoking and deleting what was stored stays possible.
      yield* service.disconnectWorkspace("org-1");
      yield* service.remove;
    }).pipe(Effect.provide(harness({ schemaVersion: 1, organization: "Acme", limits }))),
  );

  it.effect("the public URL check needs this server's proof of the nonce", () =>
    Effect.gen(function* () {
      const service = yield* LinearAgentService.LinearAgentService;
      const ok = yield* service.checkPublicUrl({});
      assert.isTrue(ok.ok);
      assert.strictEqual(ok.failure, null);
    }).pipe(
      Effect.provide(
        harness(undefined, (nonce) =>
          Response.json({ proof: LinearAgentService.pingProof(nonce) }),
        ),
      ),
    ),
  );

  it.effect("another J4 server answering the ping is reported as another host", () =>
    Effect.gen(function* () {
      const service = yield* LinearAgentService.LinearAgentService;
      const result = yield* service.checkPublicUrl({});
      assert.strictEqual(result.failure, "other-host");
    }).pipe(Effect.provide(harness(undefined, () => Response.json({ proof: "0".repeat(64) })))),
  );

  it.effect("a non-JSON answer is another host, not an unreachable one", () =>
    Effect.gen(function* () {
      const service = yield* LinearAgentService.LinearAgentService;
      const result = yield* service.checkPublicUrl({});
      assert.strictEqual(result.failure, "other-host");
    }).pipe(Effect.provide(harness(undefined, () => new Response("some-other-host")))),
  );

  it.effect("flags a public address that changed or went away after the app was set up", () => {
    const publicAccess = fakePublicAccess("https://one.example.com");
    return Effect.gen(function* () {
      const service = yield* LinearAgentService.LinearAgentService;
      const first = yield* service.saveApp({ clientId: "client-1" });
      assert.strictEqual(first.appUrl, "https://one.example.com");
      assert.isFalse(first.publicUrlChanged);
      // Subscribers see the new address without any store write.
      const pull = yield* Stream.toPull(service.watchStatus);
      assert.strictEqual((yield* pull).at(-1)?.publicUrl, "https://one.example.com");
      yield* publicAccess.set("https://two.example.com", {
        state: "running",
        provider: "ngrok",
        url: "https://two.example.com",
      });
      const moved = (yield* pull).at(-1);
      assert.isTrue(moved?.publicUrlChanged);
      assert.strictEqual(moved?.publicUrl, "https://two.example.com");
      assert.strictEqual(moved?.webhookUrl?.startsWith("https://two.example.com/"), true);
      // A plain save does not hide the change; only confirming it does.
      assert.isTrue((yield* service.saveApp({ clientId: "client-1" })).publicUrlChanged);
      yield* publicAccess.set(null, { state: "starting", provider: "ngrok" });
      const gone = yield* service.status;
      assert.strictEqual(gone.publicUrl, null);
      assert.strictEqual(gone.appUrl, "https://one.example.com");
      assert.isTrue(gone.publicUrlChanged);
      const unconfirmable = yield* Effect.result(service.saveApp({ appUrlUpdated: true }));
      assert.isTrue(unconfirmable._tag === "Failure");
      yield* publicAccess.set("https://two.example.com");
      const confirmed = yield* service.saveApp({ appUrlUpdated: true });
      assert.isFalse(confirmed.publicUrlChanged);
      assert.strictEqual(confirmed.appUrl, "https://two.example.com");
    }).pipe(Effect.provide(harness(undefined, undefined, publicAccess)));
  });

  it.effect("checking the public URL makes the webhook URL the Linear app is created with", () => {
    const minted = Ref.makeUnsafe(false);
    const pathToken = (create: boolean) =>
      create
        ? Ref.set(minted, true).pipe(Effect.as("token"))
        : Ref.get(minted).pipe(
            Effect.flatMap((done) =>
              done
                ? Effect.succeed("token")
                : Effect.fail(
                    new LinearAgentError({ code: "not-configured", message: "No token yet." }),
                  ),
            ),
          );
    return Effect.gen(function* () {
      const service = yield* LinearAgentService.LinearAgentService;
      assert.strictEqual((yield* service.status).webhookUrl, null);
      yield* service.checkPublicUrl({});
      assert.strictEqual(
        (yield* service.status).webhookUrl,
        "https://j4.example.com/api/hooks/linear-agent/token",
      );
    }).pipe(Effect.provide(harness(undefined, undefined, undefined, { pathToken })));
  });
});

describe("LinearAgentService routes and project defaults", () => {
  const install = {
    organizationId: "org-1",
    organizationName: "Acme",
    urlKey: "acme",
    appUserId: "app-1",
    appUserName: "J4 Code",
    scopes: [],
    status: "connected",
    installedAt: "1970-01-01T00:00:00.000Z",
    updatedAt: "1970-01-01T00:00:00.000Z",
  } as const;
  const route = {
    organizationId: "org-1",
    teamId: "team-1",
    teamKey: "ENG",
    teamName: "Engineering",
    enabled: true,
    projectId: null,
    defaultPipelineId: null,
    runtimeMode: null,
    allowedUserIds: null,
  } as never;

  it.effect("keeps the stored mirror switch when a save leaves it out", () =>
    Effect.gen(function* () {
      const service = yield* LinearAgentService.LinearAgentService;
      const store = yield* LinearAgentStore;
      yield* store.upsertInstall(install as never);
      const first = yield* service.saveRoute({ route });
      assert.isTrue(first.routes[0]?.mirrorLinkedThreads);
      const off = yield* service.saveRoute({
        route: { ...(route as object), mirrorLinkedThreads: false } as never,
      });
      assert.isFalse(off.routes[0]?.mirrorLinkedThreads);
      // An older client saves the route without the field.
      const kept = yield* service.saveRoute({
        route: { ...(route as object), enabled: false } as never,
      });
      assert.isFalse(kept.routes[0]?.mirrorLinkedThreads);
      assert.isFalse(kept.routes[0]?.enabled);
    }).pipe(Effect.provide(harness())),
  );

  it.effect(
    "sets, changes and removes a Linear project's default, and drops them with the workspace",
    () =>
      Effect.gen(function* () {
        const service = yield* LinearAgentService.LinearAgentService;
        const store = yield* LinearAgentStore;
        yield* store.upsertInstall(install as never);
        const input = {
          organizationId: "org-1",
          linearProjectId: "lp-1",
          linearProjectName: "Payments",
          defaultPipelineId: "pipe-a" as never,
        };
        assert.deepStrictEqual((yield* service.saveProjectDefault(input)).projectDefaults, [input]);
        const changed = { ...input, defaultPipelineId: "pipe-b" as never };
        assert.deepStrictEqual((yield* service.saveProjectDefault(changed)).projectDefaults, [
          changed,
        ]);
        assert.deepStrictEqual(
          (yield* service.saveProjectDefault({ ...input, defaultPipelineId: null }))
            .projectDefaults,
          [],
        );
        yield* service.saveProjectDefault(input);
        assert.strictEqual((yield* service.disconnectWorkspace("org-1")).projectDefaults.length, 0);
      }).pipe(Effect.provide(harness())),
  );
});
