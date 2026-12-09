import * as Daytona from "@alchemy.run/daytona";
import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts";
import { sandboxEnvironmentIdForUser } from "@t3tools/shared/sandboxEnvironmentId";
import type * as Alchemy from "alchemy";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { verifySandboxBackupToken } from "../bootstrap/sandboxBackup.ts";

import {
  EnvironmentSandboxRegistry,
  SandboxDeleter,
  SandboxProvisioner,
} from "../wake/SandboxWakeWorker.ts";
import * as DaytonaSandboxProvisioner from "./DaytonaSandboxProvisioner.ts";

class BackupUnavailable extends Schema.TaggedError<BackupUnavailable>()("BackupUnavailable", {}) {}

const FAKE_RUNTIME_CONTEXT = {} as Alchemy.BaseRuntimeContext;
const USER_ID = "user_acme";
const ENVIRONMENT_ID = sandboxEnvironmentIdForUser(USER_ID);
const BASE_DIR = `/var/lib/t3/${ENVIRONMENT_ID}`;
const BACKUP_KEY = Redacted.make("backup-key");

type GetOrCreateInput = Parameters<Daytona.CreateSandboxClient["getOrCreate"]>[1];

/**
 * One Daytona project. A restart passes through `stopped` and comes back to `running` by itself.
 * The fake `t3 connect --grant` refuses while the server starts; a `starting` server serves once
 * something waits.
 */
const makeDaytona = () => {
  const state = {
    status: "running",
    server: "serving" as "starting" | "serving" | "never",
    getOrCreates: [] as Array<{ name: string; input: GetOrCreateInput }>,
    starts: 0,
    restarts: 0,
    waitedRunning: [] as Array<string>,
    linkFails: false,
    execs: [] as Array<ReadonlyArray<string>>,
    // Daytona v2 names aren't unique: two sandboxes can carry one name label.
    named: new Map<string, string>([
      ["sbx_acme_1", ENVIRONMENT_ID],
      ["sbx_acme_2", ENVIRONMENT_ID],
      ["sbx_other", "env-other"],
    ]),
    // What `find` answers for the account's name: the live sandbox and its status, or none.
    found: "running" as string | undefined,
    findFails: false,
    idleResets: 0,
    backups: new Set([`${ENVIRONMENT_ID}/db`, `${ENVIRONMENT_ID}/secrets/key`, "env-other/db"]),
    backupDeleteFails: false,
    deletionPending: false,
    deleted: [] as Array<string>,
    backupDeleteCalls: 0,
  };
  const ok = (stdout = "") => ({ exitCode: 0, stdout, stderr: "", result: stdout });
  const failed = (stderr: string) => ({ exitCode: 1, stdout: "", stderr, result: stderr });
  const sandbox = {
    sandboxId: "sbx_acme_1",
    startSandbox: () =>
      Effect.sync(() => {
        state.starts += 1;
        state.status = "running";
        return { id: "sbx_acme_1", status: "running" };
      }),
    restartSandbox: () =>
      Effect.sync(() => {
        state.restarts += 1;
        state.status = "stopped";
        return { id: "sbx_acme_1", status: "stopping" };
      }),
    waitUntilReady: (_check: unknown, options: { readonly timeout: Duration.Duration }) => {
      if (state.server === "never") {
        return Effect.fail(
          new Daytona.SandboxNotReady({
            check: "command",
            timeout: Duration.format(options.timeout),
          }),
        );
      }
      return Effect.sync(() => void (state.server = "serving"));
    },
    exec: (command: ReadonlyArray<string>) =>
      Effect.sync(() => {
        state.execs.push(command);
        if (state.server !== "serving") return failed("T3 Code is still starting.");
        if (command[2] === "--grant") {
          return state.linkFails ? failed("T3 Connect refused the link (HTTP 400).") : ok();
        }
        throw new Error(`unexpected exec ${command.join(" ")}`);
      }),
  };
  const client = {
    getOrCreate: (name: string, input: GetOrCreateInput) =>
      Effect.sync(() => {
        state.getOrCreates.push({ name, input });
        state.status = "running";
        return sandbox;
      }),
    waitUntilRunning: (sandboxId: string) =>
      Effect.sync(() => {
        state.waitedRunning.push(sandboxId);
        state.status = "running";
        return sandbox;
      }),
    search: (input: { readonly labels: Record<string, string> }) =>
      Effect.sync(() => ({
        sandboxes: [...state.named]
          .filter(([, name]) => name === input.labels.name)
          .map(([id]) => ({ id })),
      })),
    find: (name: string) =>
      state.findFails
        ? Effect.fail({ _tag: "DaytonaUnavailable" })
        : Effect.succeed(
            name === ENVIRONMENT_ID && state.found !== undefined
              ? {
                  status: state.found,
                  sandbox: {
                    ...sandbox,
                    resetSandboxIdleTimer: () => Effect.sync(() => void (state.idleResets += 1)),
                  },
                }
              : undefined,
          ),
    delete: (sandboxId: string) =>
      Effect.sync(() => {
        state.deleted.push(sandboxId);
        if (!state.deletionPending) state.named.delete(sandboxId);
      }),
  } as unknown as Daytona.CreateSandboxClient;
  const sandboxes = { client, runtimeContext: FAKE_RUNTIME_CONTEXT };
  const layer = DaytonaSandboxProvisioner.layerProvisioner({
    sandboxes,
    orgId: "org_acme",
    relayUrl: "https://relay.example.com",
    env: { T3CODE_POLICY_URL: "https://policy.example.com/v1/orgs/org_acme/policy" },
    backup: { credentialsUrl: "https://backup.example.com", key: BACKUP_KEY },
  });
  const deleter = DaytonaSandboxProvisioner.layerDeleter(sandboxes, (environmentId) =>
    Effect.gen(function* () {
      state.backupDeleteCalls += 1;
      expect([...state.named.keys()]).toEqual(["sbx_other"]);
      if (state.backupDeleteFails) return yield* new BackupUnavailable();
      for (const key of state.backups) {
        if (key.startsWith(`${environmentId}/`)) state.backups.delete(key);
      }
    }),
  );
  return {
    state,
    sandboxes,
    layer,
    deleter,
    registry: DaytonaSandboxProvisioner.layerRegistry(sandboxes),
  };
};

const target = { userId: USER_ID, environmentId: ENVIRONMENT_ID };
const ensure = SandboxProvisioner.pipe(Effect.flatMap((sandboxes) => sandboxes.ensure(target)));
const link = ensure.pipe(Effect.flatMap((sandbox) => sandbox.link("grant-1")));
const restart = SandboxProvisioner.pipe(Effect.flatMap((sandboxes) => sandboxes.restart(target)));
const keepAwake = SandboxProvisioner.pipe(
  Effect.flatMap((sandboxes) => sandboxes.keepAwake(target)),
);
const remove = SandboxDeleter.pipe(Effect.flatMap((sandboxes) => sandboxes.delete(target)));

describe("DaytonaSandboxProvisioner", () => {
  it.effect("asks every time for the one sandbox named after the account, with one input", () => {
    const { state, layer } = makeDaytona();
    return Effect.gen(function* () {
      yield* Effect.all([ensure, ensure], { concurrency: "unbounded" });
      // getOrCreate's idempotency key hashes the name and the input, so concurrent and repeated
      // ensures converge on one sandbox only while both stay the same.
      expect(state.getOrCreates).toHaveLength(2);
      expect(state.getOrCreates[1]).toEqual(state.getOrCreates[0]);
      expect(state.getOrCreates[0]).toMatchObject({
        name: ENVIRONMENT_ID,
        input: {
          regionId: "earth",
          persistent: true,
          labels: { "t3.environment_id": ENVIRONMENT_ID, "t3.user_id": USER_ID },
          env: {
            T3CODE_ENVIRONMENT_ID: ENVIRONMENT_ID,
            T3CODE_RELAY_URL: "https://relay.example.com",
            T3CODE_POLICY_URL: "https://policy.example.com/v1/orgs/org_acme/policy",
            PLANA_BACKUP_CREDENTIALS_URL: "https://backup.example.com",
          },
        },
      });
      const token = state.getOrCreates[0]!.input!.env!.PLANA_BACKUP_TOKEN!;
      expect(yield* verifySandboxBackupToken(BACKUP_KEY, token)).toBe(ENVIRONMENT_ID);
    }).pipe(Effect.provide(layer));
  });

  it.effect("restarts through Daytona's transient stopped state without starting it", () => {
    const { state, layer } = makeDaytona();
    return Effect.gen(function* () {
      const result = yield* Effect.result(restart);
      expect(Result.isSuccess(result)).toBe(true);
      expect(state.restarts).toBe(1);
      expect(state.backups.has(`${ENVIRONMENT_ID}/db`)).toBe(true);
      expect(state.getOrCreates).toHaveLength(0);
      expect(state.waitedRunning).toEqual(["sbx_acme_1"]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("fails restart without creating an unlinked sandbox when none exists", () => {
    const { state, layer } = makeDaytona();
    state.found = undefined;
    return Effect.gen(function* () {
      const result = yield* Effect.result(restart);
      expect(Result.isFailure(result) && result.failure).toMatchObject({
        _tag: "DaytonaSandboxNotFound",
        environmentId: ENVIRONMENT_ID,
      });
      expect(state.restarts).toBe(0);
      expect(state.getOrCreates).toHaveLength(0);
      expect(state.waitedRunning).toEqual([]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("restarts the idle clock of the account's running sandbox, waking none", () => {
    const { state, layer } = makeDaytona();
    return Effect.gen(function* () {
      yield* keepAwake;
      expect(state.idleResets).toBe(1);
      state.found = "paused";
      yield* keepAwake;
      state.found = undefined;
      yield* keepAwake;
      expect(state.idleResets).toBe(1);
      expect(state.getOrCreates).toHaveLength(0);
    }).pipe(Effect.provide(layer));
  });

  it.effect("knows an account's sandbox by its name, without waking it", () => {
    const { state, registry } = makeDaytona();
    return Effect.gen(function* () {
      const sandboxes = yield* EnvironmentSandboxRegistry;
      state.found = "paused";
      expect(yield* sandboxes.hasSandbox(target)).toBe(true);
      expect(
        yield* sandboxes.hasSandbox({ ...target, environmentId: EnvironmentId.make("env-laptop") }),
      ).toBe(false);
      state.found = undefined;
      expect(yield* sandboxes.hasSandbox(target)).toBe(false);
      state.findFails = true;
      const failed = yield* Effect.result(sandboxes.hasSandbox(target));
      expect(Result.isFailure(failed) && failed.failure._tag).toBe(
        "EnvironmentSandboxRegistryError",
      );
      expect(state.getOrCreates).toHaveLength(0);
    }).pipe(Effect.provide(registry));
  });

  it.effect("deletes every sandbox named after the account, and deleting again succeeds", () => {
    const { state, deleter } = makeDaytona();
    return Effect.gen(function* () {
      state.deletionPending = true;
      const pending = yield* Effect.result(remove);
      expect(Result.isFailure(pending) && pending.failure).toMatchObject({
        _tag: "SandboxDeletionPending",
      });
      expect(state.deleted).toEqual(["sbx_acme_1", "sbx_acme_2"]);
      expect(state.backupDeleteCalls).toBe(0);
      expect(state.backups.has(`${ENVIRONMENT_ID}/db`)).toBe(true);
      // The provider completes deletion between account-deletion sweeps.
      for (const id of state.deleted) state.named.delete(id);
      state.backupDeleteFails = true;
      expect(Result.isFailure(yield* Effect.result(remove))).toBe(true);
      expect(state.backups.has(`${ENVIRONMENT_ID}/db`)).toBe(true);
      state.backupDeleteFails = false;
      yield* remove;
      expect([...state.backups]).toEqual(["env-other/db"]);
      expect([...state.named.keys()]).toEqual(["sbx_other"]);
      yield* remove;
      expect([...state.named.keys()]).toEqual(["sbx_other"]);
    }).pipe(Effect.provide(deleter));
  });

  it.effect("links with t3 connect --grant on the sandbox's state dir", () => {
    const { state, layer } = makeDaytona();
    return Effect.gen(function* () {
      yield* link;
      expect(state.execs).toEqual([
        ["t3", "connect", "--grant", "grant-1", "--json", "--base-dir", BASE_DIR],
      ]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("waits for a starting server before it links", () => {
    const { state, layer } = makeDaytona();
    state.server = "starting";
    return Effect.gen(function* () {
      yield* link;
      expect(state.execs).toHaveLength(1);
    }).pipe(Effect.provide(layer));
  });

  it.effect("fails as not ready, without running t3 connect, when the server never answers", () => {
    const { state, layer } = makeDaytona();
    state.server = "never";
    return Effect.gen(function* () {
      const result = yield* Effect.result(link);
      expect(Result.isFailure(result) && result.failure).toMatchObject({
        _tag: "DaytonaLinkError",
        sandboxId: "sbx_acme_1",
        detail: "its server did not answer within 20s",
      });
      expect(state.execs).toEqual([]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("fails with the CLI's error when t3 connect --grant fails", () => {
    const { state, layer } = makeDaytona();
    state.linkFails = true;
    return Effect.gen(function* () {
      const result = yield* Effect.result(link);
      expect(Result.isFailure(result) && result.failure).toMatchObject({
        _tag: "DaytonaLinkError",
        detail: "t3 connect --grant exited with code 1",
        cause: "T3 Connect refused the link (HTTP 400).",
      });
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "injects per-org policy URL and token via resolveOrgEnv for multi-org sandboxes",
    () => {
      const { state, sandboxes } = makeDaytona();
      const multiOrgLayer = DaytonaSandboxProvisioner.layerProvisioner({
        sandboxes,
        relayUrl: "https://relay.example.com",
        resolveOrgEnv: ({ orgId, userId }) =>
          Effect.succeed({
            T3CODE_POLICY_URL: `https://policy.example.com/v1/orgs/${orgId}/policy`,
            T3CODE_POLICY_TOKEN: `signed:${orgId}:${userId}`,
          }),
      });
      return Effect.gen(function* () {
        const provisioner = yield* SandboxProvisioner;
        yield* provisioner.ensure({
          userId: USER_ID,
          environmentId: ENVIRONMENT_ID,
          orgId: "org_bravo",
        });
        expect(state.getOrCreates).toHaveLength(1);
        expect(state.getOrCreates[0]?.input?.env).toMatchObject({
          T3CODE_POLICY_URL: "https://policy.example.com/v1/orgs/org_bravo/policy",
          T3CODE_POLICY_TOKEN: `signed:org_bravo:${USER_ID}`,
        });
      }).pipe(Effect.provide(multiOrgLayer));
    },
  );

  it.effect("wakes an existing linked sandbox without requiring orgId", () => {
    const { state, sandboxes } = makeDaytona();
    state.found = "stopped";
    const noFallbackLayer = DaytonaSandboxProvisioner.layerProvisioner({
      sandboxes,
      relayUrl: "https://relay.example.com",
    });
    return Effect.gen(function* () {
      const provisioner = yield* SandboxProvisioner;
      yield* provisioner.ensure({
        userId: USER_ID,
        environmentId: ENVIRONMENT_ID,
      });
      expect(state.getOrCreates).toHaveLength(0);
      expect(state.starts).toBe(1);
      expect(state.waitedRunning).toEqual(["sbx_acme_1"]);
    }).pipe(Effect.provide(noFallbackLayer));
  });
});
