import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import { IssueTrackerKind } from "@t3tools/contracts/issue";
import {
  IssueTrackerError,
  type StandaloneIssueTrackerApi,
} from "@t3tools/source-control-core/server/IssueTracker";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as IssueTrackerBindings from "../persistence/IssueTrackerBindings.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as IssueTrackerConnections from "./IssueTrackerConnections.ts";
import * as IssueTrackerRegistry from "./IssueTrackerRegistry.ts";

const LINEAR = IssueTrackerKind.make("linear");

const unexpectedTrackerCall = (method: string) => () =>
  Effect.die(new Error(`Unexpected call to StandaloneIssueTrackerApi.${method}`));

const readSecrets = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const entries = yield* fileSystem.readDirectory(config.secretsDir);
  const decoder = new TextDecoder();
  const pairs = yield* Effect.forEach(
    entries.filter((entry) => entry.endsWith(".bin")).toSorted(),
    (entry) =>
      fileSystem
        .readFile(path.join(config.secretsDir, entry))
        .pipe(Effect.map((bytes) => [entry.slice(0, -4), decoder.decode(bytes)] as const)),
  );
  return Object.fromEntries(pairs);
});

describe("IssueTrackerConnections", () => {
  it.effect("keeps each account's key and bindings apart, and no key past its account", () => {
    let probing = Deferred.makeUnsafe<void>();
    let released = Deferred.makeUnsafe<void>();
    const tracker: StandaloneIssueTrackerApi = {
      kind: LINEAR,
      capabilities: {
        create: true,
        edit: true,
        comment: true,
        labels: true,
        assignees: true,
        reactions: false,
        templates: false,
        linkedPullRequests: true,
        events: true,
        search: true,
      },
      standalone: {
        tracker: LINEAR,
        displayName: "Linear",
        host: "linear.app",
        scopeNoun: "team",
        credential: { label: "API key", helpUrl: null },
      },
      getViewer: unexpectedTrackerCall("getViewer"),
      listIssues: unexpectedTrackerCall("listIssues"),
      getIssue: unexpectedTrackerCall("getIssue"),
      getComments: unexpectedTrackerCall("getComments"),
      parseIssueUrl: () => null,
      probeCredential: ({ token }) =>
        token === "bad"
          ? Effect.fail(
              new IssueTrackerError({
                tracker: LINEAR,
                operation: "viewer",
                reason: "unauthenticated",
                detail: "Linear refused the key.",
              }),
            )
          : Effect.as(
              token === "slow"
                ? Effect.andThen(Deferred.succeed(probing, undefined), Deferred.await(released))
                : Effect.void,
              { account: `user-${token}`, scopes: [] },
            ),
    };
    const configLayer = ServerConfig.layerTest(process.cwd(), {
      prefix: "t3-issue-tracker-connections-test-",
    });
    const layer = IssueTrackerConnections.layer.pipe(
      Layer.provideMerge(IssueTrackerBindings.layer),
      Layer.provideMerge(ServerSecretStore.layer),
      Layer.provideMerge(
        Layer.mergeAll(
          SqlitePersistence.layerMemory,
          configLayer,
          Layer.succeed(
            IssueTrackerRegistry.IssueTrackerRegistry,
            IssueTrackerRegistry.fromTrackers([tracker]),
          ),
        ),
      ),
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
    return Effect.gen(function* () {
      const connections = yield* IssueTrackerConnections.IssueTrackerConnections;
      yield* connections.connect({ tracker: LINEAR, token: "work" });
      const { accountId } = yield* connections.connect({
        tracker: LINEAR,
        token: "home",
        addAccount: true,
      });

      // The first account keeps the name it was saved under before accounts existed.
      expect(yield* readSecrets).toEqual({
        "issue-tracker-bGluZWFy-token": "work",
        [`issue-tracker-bGluZWFy-account-${accountId}-token`]: "home",
      });
      yield* connections.bindProject({
        projectId: "work" as ProjectId,
        binding: { tracker: LINEAR, scope: "ENG" },
      });
      yield* connections.bindProject({
        projectId: "home" as ProjectId,
        binding: { tracker: LINEAR, accountId, scope: "ENG" },
      });
      // Older clients read `bindings` as the first account's, so the second one's are apart.
      expect(yield* connections.list).toMatchObject({
        accounts: [{ accountId, account: "user-home" }],
        bindings: { work: { tracker: LINEAR, scope: "ENG" } },
        accountBindings: { home: { tracker: LINEAR, accountId, scope: "ENG" } },
      });
      // An older client offers the added account's project as unbound; its unbind leaves it.
      yield* connections.bindProject({ projectId: "home" as ProjectId, binding: null });
      expect((yield* connections.list).accountBindings).toHaveProperty("home");
      yield* Effect.flip(connections.connect({ tracker: LINEAR, token: "bad", addAccount: true }));
      expect(
        yield* Effect.flip(
          connections.connect({ tracker: LINEAR, token: "home", addAccount: true }),
        ),
      ).toMatchObject({ detail: "This credential is already connected as another account." });
      expect(Object.keys(yield* readSecrets)).toHaveLength(2);

      // A removal does not wait on a replacement key's probe, and the replacement then finds its
      // account gone instead of storing a key for it.
      const replacing = yield* connections
        .connect({ tracker: LINEAR, accountId, token: "slow" })
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(probing);
      yield* connections.connect({ tracker: LINEAR, accountId, token: null });
      yield* Deferred.succeed(released, undefined);
      expect(yield* Effect.flip(Fiber.join(replacing))).toMatchObject({
        detail: "This account is not saved on the server.",
      });
      expect(Object.keys(yield* readSecrets)).toEqual(["issue-tracker-bGluZWFy-token"]);
      const after = yield* connections.list;
      expect([after.accounts, after.accountBindings]).toEqual([[], {}]);
      expect(
        yield* Effect.flip(
          connections.bindProject({
            projectId: "home" as ProjectId,
            binding: { tracker: LINEAR, accountId, scope: "ENG" },
          }),
        ),
      ).toMatchObject({ detail: "This account is not saved on the server." });

      // Disconnecting the first account during a replacement probe rejects the stale write,
      // and a failed binding clear restores the removed credential.
      probing = Deferred.makeUnsafe<void>();
      released = Deferred.makeUnsafe<void>();
      const replacingPrimary = yield* connections
        .connect({ tracker: LINEAR, token: "slow" })
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(probing);
      yield* connections.connect({ tracker: LINEAR, token: null });
      yield* Deferred.succeed(released, undefined);
      expect(yield* Effect.flip(Fiber.join(replacingPrimary))).toMatchObject({
        detail: "This account was disconnected while checking the credential.",
      });
      expect(yield* readSecrets).toEqual({});

      yield* connections.connect({ tracker: LINEAR, token: "work" });
      yield* (yield* SqlClient.SqlClient)`DROP TABLE issue_tracker_bindings`;
      yield* Effect.flip(connections.connect({ tracker: LINEAR, token: null }));
      expect(yield* readSecrets).toEqual({ "issue-tracker-bGluZWFy-token": "work" });

      // An account that cannot be saved takes its new key with it.
      yield* (yield* SqlClient.SqlClient)`DROP TABLE issue_tracker_accounts`;
      yield* Effect.flip(connections.connect({ tracker: LINEAR, token: "home", addAccount: true }));
      expect(Object.keys(yield* readSecrets)).toHaveLength(1);
    }).pipe(Effect.provide(layer));
  });

  it.effect("does not report a tracker that could not be reached once as a rejected key", () => {
    const secrets = new Map([["issue-tracker-bGluZWFy-token", "work"]]);
    let failures = 1;
    const tracker = {
      kind: LINEAR,
      standalone: {
        tracker: LINEAR,
        host: "linear.app",
        credential: { label: "API key", helpUrl: null },
      },
      // The first connection after idle times out; the next one answers.
      probeCredential: () =>
        failures-- > 0
          ? Effect.fail(
              new IssueTrackerError({
                tracker: LINEAR,
                operation: "viewer",
                reason: "failed",
                detail: "Linear could not be reached.",
              }),
            )
          : Effect.succeed({ account: "user-work", scopes: [] }),
    } as unknown as StandaloneIssueTrackerApi;
    const layer = IssueTrackerConnections.layer.pipe(
      Layer.provideMerge(IssueTrackerBindings.layer),
      Layer.provideMerge(
        Layer.mergeAll(
          SqlitePersistence.layerMemory,
          Layer.succeed(
            IssueTrackerRegistry.IssueTrackerRegistry,
            IssueTrackerRegistry.fromTrackers([tracker]),
          ),
          Layer.mock(ServerSecretStore.ServerSecretStore)({
            get: (name) =>
              Effect.succeed(
                Option.map(Option.fromNullishOr(secrets.get(name)), (value) =>
                  new TextEncoder().encode(value),
                ),
              ),
          }),
          Layer.succeed(
            SecureRandom.SecureRandom,
            SecureRandom.make((size) => new Uint8Array(size)),
          ),
        ),
      ),
    );
    return Effect.gen(function* () {
      const connections = yield* IssueTrackerConnections.IssueTrackerConnections;
      expect((yield* connections.list).trackers).toMatchObject([
        { tracker: LINEAR, connected: true, account: "user-work" },
      ]);
      // Still unreachable after the retry: the key could not be checked, which is not a refusal.
      failures = 2;
      expect((yield* connections.list).trackers).toMatchObject([
        { tracker: LINEAR, connected: true, account: null, unverified: true },
      ]);
    }).pipe(Effect.provide(layer));
  });
});
