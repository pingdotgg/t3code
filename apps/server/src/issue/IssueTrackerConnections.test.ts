import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as SqlClient from "effect/sql/SqlClient";
import { IssueTrackerKind, ProjectId } from "@t3tools/contracts";
import {
  IssueTrackerError,
  type IssueTrackerCredential,
  type StandaloneIssueTrackerApi,
} from "@t3tools/source-control-core/server/IssueTracker";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as IssueTrackerBindings from "../persistence/IssueTrackerBindings.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as IssueTrackerConnections from "./IssueTrackerConnections.ts";
import { decodeIssueTrackerCredential } from "./IssueTrackerHostLive.ts";
import * as IssueTrackerRegistry from "./IssueTrackerRegistry.ts";

const LINEAR = IssueTrackerKind.make("linear");

describe("IssueTrackerConnections", () => {
  it.effect("keeps each account's key and bindings apart, and no key past its account", () => {
    const secrets = new Map<string, string>();
    const probing = Deferred.makeUnsafe<void>();
    const released = Deferred.makeUnsafe<void>();
    let random = 0;
    const tracker = {
      kind: LINEAR,
      standalone: {
        tracker: LINEAR,
        host: "linear.app",
        credential: { label: "API key", helpUrl: null },
      },
      probeCredential: ({ token }: { readonly token: string }) =>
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
            set: (name, value) =>
              Effect.sync(() => void secrets.set(name, new TextDecoder().decode(value))),
            remove: (name) => Effect.sync(() => void secrets.delete(name)),
          }),
          Layer.succeed(
            SecureRandom.SecureRandom,
            SecureRandom.make((size) => new Uint8Array(size).fill(++random)),
          ),
        ),
      ),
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
      expect(Object.fromEntries(secrets)).toEqual({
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
      expect(secrets.size).toBe(2);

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
      expect([...secrets.keys()]).toEqual(["issue-tracker-bGluZWFy-token"]);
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

      // An account that cannot be saved takes its new key with it.
      yield* (yield* SqlClient.SqlClient)`DROP TABLE issue_tracker_accounts`;
      yield* Effect.flip(connections.connect({ tracker: LINEAR, token: "home", addAccount: true }));
      expect(secrets.size).toBe(1);
    }).pipe(Effect.provide(layer));
  });
});

const JIRA = IssueTrackerKind.make("jira");
const SITE = { site: "acme.atlassian.net" };

function harness(options: { readonly environmentLogin?: boolean; readonly refuse?: boolean }) {
  const saved = new Map<string, Uint8Array>();
  const probed: IssueTrackerCredential[] = [];
  const unexpected = () => Effect.die("Unexpected call");
  const tracker: StandaloneIssueTrackerApi = {
    kind: JIRA,
    capabilities: {
      create: false,
      edit: false,
      comment: false,
      labels: false,
      assignees: false,
      reactions: false,
      templates: false,
      linkedPullRequests: false,
      events: false,
      search: false,
    },
    standalone: {
      tracker: JIRA,
      displayName: "Jira",
      host: "atlassian.net",
      scopeNoun: "project",
      credential: {
        label: "API token",
        helpUrl: null,
        fields: [
          { key: "site", label: "Site", placeholder: null },
          { key: "email", label: "Account email", placeholder: null },
        ],
      },
      ...(options.environmentLogin === false
        ? {}
        : {
            environmentLogin: {
              label: "TWG",
              description: "Run twg login first.",
              fields: [{ key: "site", label: "Site", placeholder: null }],
            },
          }),
    },
    parseIssueUrl: () => null,
    getViewer: unexpected,
    listIssues: unexpected,
    getIssue: unexpected,
    getComments: unexpected,
    probeCredential: (credential) => {
      probed.push(credential);
      return options.refuse === true
        ? Effect.fail(
            new IssueTrackerError({
              tracker: JIRA,
              operation: "probeCredential",
              reason: "unauthenticated",
              detail: "TWG is signed out.",
            }),
          )
        : Effect.succeed({ account: "Sam Rivera", scopes: [{ key: "ENG", name: "Engineering" }] });
    },
  };
  const layer = IssueTrackerConnections.layer.pipe(
    Layer.provideMerge(IssueTrackerBindings.layer),
    Layer.provideMerge(
      Layer.mergeAll(
        SqlitePersistence.layerMemory,
        Layer.succeed(
          SecureRandom.SecureRandom,
          SecureRandom.make((n) => new Uint8Array(n).fill(1)),
        ),
        Layer.succeed(
          IssueTrackerRegistry.IssueTrackerRegistry,
          IssueTrackerRegistry.fromTrackers([tracker]),
        ),
        Layer.succeed(ServerSecretStore.ServerSecretStore, {
          get: (name) => Effect.sync(() => Option.fromUndefinedOr(saved.get(name))),
          set: (name, value) => Effect.sync(() => void saved.set(name, value)),
          remove: (name) => Effect.sync(() => void saved.delete(name)),
          create: unexpected,
          getOrCreateRandom: unexpected,
        }),
      ),
    ),
  );
  return { saved, probed, layer };
}

describe("IssueTrackerConnections environment login", () => {
  it.effect("preserves bound projects when a Jira account changes sites", () => {
    const h = harness({});
    return Effect.gen(function* () {
      const service = yield* IssueTrackerConnections.IssueTrackerConnections;
      const projectId = ProjectId.make("project-1");
      const login = { tracker: JIRA, authentication: "environment" as const };
      yield* service.connect({ ...login, fields: SITE });
      yield* service.bindProject({ projectId, binding: { tracker: JIRA, scope: "ENG" } });
      yield* service.connect({ ...login, fields: { site: "acme" } });
      const otherSite = { site: "other.atlassian.net" };
      const error = yield* service.connect({ ...login, fields: otherSite }).pipe(Effect.flip);
      expect(error.detail).toContain("before changing this Jira site");
      expect((yield* service.list).bindings[projectId]).toMatchObject({
        tracker: JIRA,
        scope: "ENG",
      });
      expect([...h.saved.values()].map(decodeIssueTrackerCredential)).toEqual([
        { authentication: "environment", token: "", fields: { site: "acme" } },
      ]);
      yield* service.bindProject({ projectId, binding: null });
      yield* service.connect({ ...login, fields: otherSite });
    }).pipe(Effect.provide(h.layer));
  });

  it.effect("stores a vetted environment login with no secret, then disconnects it", () => {
    const h = harness({});
    return Effect.gen(function* () {
      const service = yield* IssueTrackerConnections.IssueTrackerConnections;
      const connection = yield* service.connect({
        tracker: JIRA,
        authentication: "environment",
        fields: { ...SITE, email: "not asked for" },
      });
      expect(connection).toMatchObject({ authentication: "environment", account: "Sam Rivera" });
      expect(h.probed).toEqual([{ authentication: "environment", token: "", fields: SITE }]);
      expect([...h.saved.values()].map(decodeIssueTrackerCredential)).toEqual(h.probed);
      expect((yield* service.list).trackers[0]).toMatchObject({
        authentication: "environment",
        fields: SITE,
      });
      expect((yield* service.connect({ tracker: JIRA, token: null })).connected).toBe(false);
      expect(h.saved.size).toBe(0);
    }).pipe(Effect.provide(h.layer));
  });

  it.effect("rejects a second TWG account for the same normalized Jira site", () => {
    const h = harness({});
    return Effect.gen(function* () {
      const service = yield* IssueTrackerConnections.IssueTrackerConnections;
      const login = { tracker: JIRA, authentication: "environment" as const };
      yield* service.connect({ ...login, fields: SITE });
      const duplicate = yield* service
        .connect({ ...login, addAccount: true, fields: { site: "acme" } })
        .pipe(Effect.flip);
      expect(duplicate.detail).toBe("This credential is already connected as another account.");
      yield* service.connect({
        ...login,
        addAccount: true,
        fields: { site: "other.atlassian.net" },
      });
      expect((yield* service.list).accounts).toHaveLength(1);
    }).pipe(Effect.provide(h.layer));
  });

  it.effect.each([
    { name: "no token", input: { tracker: JIRA, fields: SITE } },
    { name: "no site", input: { tracker: JIRA, authentication: "environment" as const } },
    {
      name: "a token beside an environment login",
      input: {
        tracker: JIRA,
        authentication: "environment" as const,
        token: "pasted-by-mistake",
        fields: SITE,
      },
    },
  ])("refuses $name before asking the tracker", ({ input }) => {
    const h = harness({});
    return Effect.gen(function* () {
      const service = yield* IssueTrackerConnections.IssueTrackerConnections;
      expect((yield* service.connect(input).pipe(Effect.flip)).reason).toBe("rejected");
      expect(h.probed).toEqual([]);
      expect(h.saved.size).toBe(0);
    }).pipe(Effect.provide(h.layer));
  });

  it.effect.each([
    { name: "a tracker without one", environmentLogin: false, refuse: false },
    { name: "a login the tracker refuses", environmentLogin: true, refuse: true },
  ])("stores no environment login for $name", (options) => {
    const h = harness(options);
    return Effect.gen(function* () {
      const service = yield* IssueTrackerConnections.IssueTrackerConnections;
      const error = yield* service
        .connect({ tracker: JIRA, authentication: "environment", fields: SITE })
        .pipe(Effect.flip);
      expect(error.reason).toBe("rejected");
      expect(h.saved.size).toBe(0);
    }).pipe(Effect.provide(h.layer));
  });
});
