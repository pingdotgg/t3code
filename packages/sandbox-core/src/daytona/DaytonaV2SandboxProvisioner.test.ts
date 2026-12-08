import * as DaytonaV2 from "@alchemy.run/daytona/v2";
import { describe, expect, it } from "@effect/vitest";
import { sandboxEnvironmentIdForUser } from "@t3tools/shared/sandboxEnvironmentId";
import type * as Alchemy from "alchemy";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";

import { SandboxProvisioner } from "../wake/SandboxWakeWorker.ts";
import * as DaytonaV2SandboxProvisioner from "./DaytonaV2SandboxProvisioner.ts";

const FAKE_RUNTIME_CONTEXT = {} as Alchemy.BaseRuntimeContext;
const USER_ID = "user_acme";
const ENVIRONMENT_ID = sandboxEnvironmentIdForUser(USER_ID);
const BASE_DIR = `/var/lib/t3/${ENVIRONMENT_ID}`;

type GetOrCreateInput = Parameters<DaytonaV2.CreateSandboxClient["getOrCreate"]>[1];

/**
 * One Daytona project. A restart passes through `stopped`, where starting fails with Daytona's
 * 409; `getOrCreate` waits it out. The fake `t3 connect` keeps one request record like the real
 * one and refuses while the server starts; a `starting` server serves once something waits.
 */
const makeDaytona = () => {
  const state = {
    status: "running",
    server: "serving" as "starting" | "serving" | "never",
    getOrCreates: [] as Array<{ name: string; input: GetOrCreateInput }>,
    restarts: 0,
    linkedLocally: false,
    request: null as { requestId: string; status: string; code: string } | null,
    requestFails: false,
    requests: 0,
    execs: [] as Array<ReadonlyArray<string>>,
    // Daytona v2 names aren't unique: two sandboxes can carry one name label.
    named: new Map<string, string>([
      ["sbx_acme_1", ENVIRONMENT_ID],
      ["sbx_acme_2", ENVIRONMENT_ID],
      ["sbx_other", "env-other"],
    ]),
  };
  const ok = (stdout = "") => ({ exitCode: 0, stdout, stderr: "", result: stdout });
  const failed = (stderr: string) => ({ exitCode: 1, stdout: "", stderr, result: stderr });
  const conflict = () =>
    Effect.fail({ _tag: "Conflict", message: "sandbox is assigned, not startable" });
  const sandbox = {
    sandboxId: "sbx_acme_1",
    restartSandbox: () =>
      Effect.sync(() => {
        state.restarts += 1;
        state.status = "stopped";
        return { id: "sbx_acme_1", status: "stopping" };
      }),
    startSandbox: conflict,
    resumeSandbox: conflict,
    waitUntilReady: (_check: unknown, options: { readonly timeout: Duration.Duration }) => {
      if (state.server === "never") {
        return Effect.fail(
          new DaytonaV2.SandboxNotReady({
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
        if (command[2] === "request") {
          return state.request === null
            ? failed("No T3 Connect request on this machine.")
            : ok(JSON.stringify(state.request, null, 2));
        }
        if (command[2] === "--for") {
          if (state.requestFails) return failed("Could not reach T3 Connect.");
          if (state.linkedLocally) return ok(JSON.stringify({ status: "already_linked" }));
          state.requests += 1;
          state.request = {
            requestId: `hr_${state.requests}`,
            status: "pending",
            code: `CODE-000${state.requests}`,
          };
          return ok(JSON.stringify({ ...state.request, for: "o***@example.com" }, null, 2));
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
    search: (input: { readonly labels: Record<string, string> }) =>
      Effect.sync(() => ({
        sandboxes: [...state.named]
          .filter(([, name]) => name === input.labels.name)
          .map(([id]) => ({ id })),
      })),
    delete: (sandboxId: string) => Effect.sync(() => void state.named.delete(sandboxId)),
  } as unknown as DaytonaV2.CreateSandboxClient;
  const layer = DaytonaV2SandboxProvisioner.layerProvisioner({
    sandboxes: { client, runtimeContext: FAKE_RUNTIME_CONTEXT },
    orgId: "org_acme",
    relayUrl: "https://relay.example.com",
    env: { T3CODE_POLICY_URL: "https://policy.example.com/v1/orgs/org_acme/policy" },
  });
  return { state, layer };
};

const target = { userId: USER_ID, environmentId: ENVIRONMENT_ID };
const ensure = SandboxProvisioner.pipe(Effect.flatMap((sandboxes) => sandboxes.ensure(target)));
const requestLink = ensure.pipe(
  Effect.flatMap((sandbox) => sandbox.requestLink("owner@example.com")),
);
const restart = SandboxProvisioner.pipe(Effect.flatMap((sandboxes) => sandboxes.restart(target)));
const remove = SandboxProvisioner.pipe(Effect.flatMap((sandboxes) => sandboxes.delete(target)));

describe("DaytonaV2SandboxProvisioner", () => {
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
          regionId: "us-east-ash-1",
          persistent: true,
          labels: { "t3.environment_id": ENVIRONMENT_ID, "t3.user_id": USER_ID },
          env: {
            T3CODE_ENVIRONMENT_ID: ENVIRONMENT_ID,
            T3CODE_RELAY_URL: "https://relay.example.com",
            T3CODE_POLICY_URL: "https://policy.example.com/v1/orgs/org_acme/policy",
            PLANA_ORG_ID: "org_acme",
          },
        },
      });
    }).pipe(Effect.provide(layer));
  });

  it.effect("restarts through Daytona's transient stopped state without starting it", () => {
    const { state, layer } = makeDaytona();
    return Effect.gen(function* () {
      const result = yield* Effect.result(restart);
      expect(Result.isSuccess(result)).toBe(true);
      expect(state.restarts).toBe(1);
      expect(state.status).toBe("running");
      expect(state.getOrCreates.map((call) => call.name)).toEqual([ENVIRONMENT_ID, ENVIRONMENT_ID]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("deletes every sandbox named after the account, and deleting again succeeds", () => {
    const { state, layer } = makeDaytona();
    return Effect.gen(function* () {
      yield* remove;
      expect([...state.named.keys()]).toEqual(["sbx_other"]);
      yield* remove;
      expect([...state.named.keys()]).toEqual(["sbx_other"]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("asks to join the account with t3 connect --for on the sandbox's state dir", () => {
    const { state, layer } = makeDaytona();
    return Effect.gen(function* () {
      expect(yield* requestLink).toEqual({ requestId: "hr_1", code: "CODE-0001" });
      expect(state.execs).toEqual([
        ["t3", "connect", "request", "status", "--json", "--base-dir", BASE_DIR],
        ["t3", "connect", "--for", "owner@example.com", "--json", "--base-dir", BASE_DIR],
      ]);
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "answers the same request while it waits and files a new one only after it ends",
    () => {
      const { state, layer } = makeDaytona();
      return Effect.gen(function* () {
        expect(yield* requestLink).toEqual({ requestId: "hr_1", code: "CODE-0001" });
        expect(yield* requestLink).toEqual({ requestId: "hr_1", code: "CODE-0001" });
        expect(state.requests).toBe(1);

        // Expired, rejected or cancelled: the sandbox asks again.
        state.request = { ...state.request!, status: "expired" };
        expect(yield* requestLink).toEqual({ requestId: "hr_2", code: "CODE-0002" });

        // Approved: the server links by itself, so no approval is shown and nothing is filed.
        state.request = { ...state.request!, status: "approved" };
        expect(yield* requestLink).toBeNull();
        state.request = null;
        state.linkedLocally = true;
        expect(yield* requestLink).toBeNull();
        expect(state.requests).toBe(2);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("waits for a starting server before it asks to join the account", () => {
    const { state, layer } = makeDaytona();
    state.server = "starting";
    return Effect.gen(function* () {
      expect(yield* requestLink).toEqual({ requestId: "hr_1", code: "CODE-0001" });
      expect(state.requests).toBe(1);
    }).pipe(Effect.provide(layer));
  });

  it.effect("fails as not ready, without running t3 connect, when the server never answers", () => {
    const { state, layer } = makeDaytona();
    state.server = "never";
    return Effect.gen(function* () {
      const result = yield* Effect.result(requestLink);
      expect(Result.isFailure(result) && result.failure).toMatchObject({
        _tag: "SandboxServerNotReady",
        sandboxId: "sbx_acme_1",
        timeout: "20s",
      });
      expect(state.execs).toEqual([]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("fails with the CLI's error when t3 connect --for fails", () => {
    const { state, layer } = makeDaytona();
    state.requestFails = true;
    return Effect.gen(function* () {
      const result = yield* Effect.result(requestLink);
      expect(Result.isFailure(result) && result.failure).toMatchObject({
        _tag: "DaytonaV2ConnectRequestError",
        detail: "t3 connect --for exited with code 1: Could not reach T3 Connect.",
      });
    }).pipe(Effect.provide(layer));
  });
});
