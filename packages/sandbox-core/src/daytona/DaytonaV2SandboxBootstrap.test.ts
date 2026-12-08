import type * as DaytonaV2 from "@alchemy.run/daytona-v2";
import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts";
import type * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";

import * as DaytonaV2SandboxBootstrap from "./DaytonaV2SandboxBootstrap.ts";
import * as DaytonaV2SandboxPool from "./DaytonaV2SandboxPool.ts";

const FAKE_RUNTIME_CONTEXT = {} as Alchemy.BaseRuntimeContext;
const BASE_DIR = "/var/lib/t3/env-acme-1";
const T3_SERVER = [
  "t3",
  "--host",
  "127.0.0.1",
  "--port",
  "3773",
  "--base-dir",
  BASE_DIR,
  "--no-browser",
];

interface Exec {
  readonly command: ReadonlyArray<string>;
  readonly env?: Record<string, string>;
}

/**
 * A sandbox whose `t3` server runs or not, and whose `t3 connect` CLI keeps one request record
 * the way the real one does: `--for` files a pending request unless the sandbox is linked.
 */
const makeFakeSandbox = () => {
  const state = {
    serverRunning: false,
    archilMounted: false,
    linkedLocally: false,
    request: null as { requestId: string; status: string; code: string } | null,
    requestFails: false,
    requests: 0,
    execs: [] as Array<Exec>,
    starts: [] as Array<Exec>,
    files: new Map<string, string>(),
  };
  const ok = (stdout = "") => ({ exitCode: 0, stdout, stderr: "", result: stdout });
  const failed = (stderr: string) => ({ exitCode: 1, stdout: "", stderr, result: stderr });
  const sandbox = {
    sandboxId: "sbx_acme_1",
    files: {
      makeDir: () => Effect.undefined,
      readText: (path: string) => {
        const text = state.files.get(path);
        return text === undefined ? Effect.fail({ _tag: "FileNotFound" }) : Effect.succeed(text);
      },
      write: (path: string, data: string) =>
        Effect.sync(() => {
          state.files.set(path, data);
        }),
    },
    exec: (command: ReadonlyArray<string>, options?: { readonly env?: Record<string, string> }) =>
      Effect.sync(() => {
        state.execs.push({ command, ...(options?.env === undefined ? {} : { env: options.env }) });
        if (command[0] === "mountpoint") return state.archilMounted ? ok() : failed("");
        if (command[0] === "archil") {
          state.archilMounted = true;
          return ok();
        }
        if (command[0] === "bash") return state.serverRunning ? ok() : failed("");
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
    start: (command: ReadonlyArray<string>, options?: { readonly env?: Record<string, string> }) =>
      Effect.sync(() => {
        state.starts.push({ command, ...(options?.env === undefined ? {} : { env: options.env }) });
        state.serverRunning = true;
        return { id: `proc-t3-${state.starts.length}` };
      }),
  } as unknown as DaytonaV2.ScopedDaytonaV2Sandbox;
  const layer = DaytonaV2SandboxBootstrap.layer.pipe(
    Layer.provide(
      DaytonaV2SandboxPool.layerCreateSandbox(
        {
          get: (sandboxId: string) =>
            Effect.succeed(sandboxId === "sbx_acme_1" ? sandbox : undefined),
        } as unknown as DaytonaV2.CreateSandboxClient,
        FAKE_RUNTIME_CONTEXT,
      ),
    ),
  );
  return { state, layer };
};

const serve = (requestLinkFor?: string) =>
  DaytonaV2SandboxBootstrap.DaytonaV2SandboxBootstrap.pipe(
    Effect.flatMap((bootstrapper) =>
      bootstrapper.bootstrapAndServe({
        target: { providerInstanceId: "plana-daytona", externalId: "sbx_acme_1" },
        environmentId: EnvironmentId.make("env-acme-1"),
        orgId: "plana",
        relayUrl: "https://relay.planasolutions.ai",
        extraEnv: { T3CODE_HOSTED_APP_URL: "https://app.example" },
        ...(requestLinkFor === undefined ? {} : { requestLinkFor }),
      }),
    ),
    Effect.map((result) => result.approval),
  );

describe("DaytonaV2SandboxBootstrap", () => {
  it.effect(
    "mounts Archil, starts t3 and asks to join the account once, without pre-seeded secrets",
    () => {
      const { state, layer } = makeFakeSandbox();
      return Effect.gen(function* () {
        const bootstrapper = yield* DaytonaV2SandboxBootstrap.DaytonaV2SandboxBootstrap;
        const served = yield* bootstrapper.bootstrapAndServe({
          target: { providerInstanceId: "plana-prod-acme", externalId: "sbx_acme_1" },
          environmentId: EnvironmentId.make("env-acme-1"),
          orgId: "org_acme",
          relayUrl: "https://relay.planasolutions.ai",
          archil: { diskId: "dsk-acme-1", mountToken: Redacted.make("archil-mount-secret") },
          requestLinkFor: "owner@example.com",
        });
        expect(served).toEqual({
          environmentId: EnvironmentId.make("env-acme-1"),
          externalId: "sbx_acme_1",
          archilMounted: true,
          approval: { requestId: "hr_1", code: "CODE-0001" },
        });
        expect(state.files).toEqual(
          new Map([[`${BASE_DIR}/userdata/environment-id`, "env-acme-1\n"]]),
        );
        expect(state.execs.map((exec) => exec.command.slice(0, 3))).toEqual([
          ["mountpoint", "-q", "/mnt/plana"],
          ["archil", "mount", "dsk-acme-1"],
          ["bash", "-c", expect.stringContaining(`${BASE_DIR}/userdata/server-runtime.json`)],
          ["t3", "connect", "request"],
          ["t3", "connect", "--for"],
        ]);
        expect(state.execs[4]?.command).toEqual([
          "t3",
          "connect",
          "--for",
          "owner@example.com",
          "--json",
          "--base-dir",
          BASE_DIR,
        ]);
        expect(state.execs[4]?.env).toMatchObject({
          T3CODE_RELAY_URL: "https://relay.planasolutions.ai",
          T3CODE_HOME: BASE_DIR,
        });
        expect(state.starts).toHaveLength(1);
        expect(state.starts[0]?.command).toEqual(T3_SERVER);
        for (const exec of [...state.starts, ...state.execs.slice(3)]) {
          expect(exec.env).not.toHaveProperty("ARCHIL_MOUNT_TOKEN");
          expect(exec.env).not.toHaveProperty("CLOUDFLARED_TUNNEL_TOKEN");
        }
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "answers the same request while it waits and files a new one only after it ends",
    () => {
      const { state, layer } = makeFakeSandbox();
      return Effect.gen(function* () {
        expect(yield* serve("owner@example.com")).toEqual({ requestId: "hr_1", code: "CODE-0001" });
        // A poll while the request waits: the server runs, nothing is started or filed again.
        expect(yield* serve("owner@example.com")).toEqual({ requestId: "hr_1", code: "CODE-0001" });
        expect(state.starts).toHaveLength(1);
        expect(state.requests).toBe(1);

        // The server stopped with the sandbox: it is started again.
        state.serverRunning = false;
        expect(yield* serve("owner@example.com")).toEqual({ requestId: "hr_1", code: "CODE-0001" });
        expect(state.starts).toHaveLength(2);

        // Expired, rejected or cancelled: the sandbox asks again.
        state.request = { ...state.request!, status: "expired" };
        expect(yield* serve("owner@example.com")).toEqual({ requestId: "hr_2", code: "CODE-0002" });

        // Approved: the server links by itself, so no approval is shown and nothing is filed.
        state.request = { ...state.request!, status: "approved" };
        expect(yield* serve("owner@example.com")).toBeNull();
        state.request = null;
        state.linkedLocally = true;
        expect(yield* serve("owner@example.com")).toBeNull();
        expect(state.requests).toBe(2);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("only makes sure the server runs without an address to ask", () => {
    const { state, layer } = makeFakeSandbox();
    return Effect.gen(function* () {
      expect(yield* serve()).toBeNull();
      expect(yield* serve()).toBeNull();
      expect(state.starts).toHaveLength(1);
      expect(state.execs.some((exec) => exec.command[1] === "connect")).toBe(false);
    }).pipe(Effect.provide(layer));
  });

  it.effect("fails at connect_request when t3 connect --for fails", () => {
    const { state, layer } = makeFakeSandbox();
    state.requestFails = true;
    return Effect.gen(function* () {
      const result = yield* Effect.result(serve("owner@example.com"));
      expect(Result.isFailure(result)).toBe(true);
      if (Result.isFailure(result)) {
        expect(result.failure).toMatchObject({
          _tag: "DaytonaV2BootstrapError",
          step: "connect_request",
          detail: "t3 connect --for exited with code 1: Could not reach T3 Connect.",
        });
      }
    }).pipe(Effect.provide(layer));
  });

  it.effect("fails with DaytonaV2BootstrapError when archil mount exits non-zero", () => {
    const fakeSandbox = {
      sandboxId: "sbx_acme_1",
      files: {
        makeDir: () => Effect.undefined,
        readText: () => Effect.fail({ _tag: "FileNotFound" }),
        write: () => Effect.undefined,
      },
      exec: () => Effect.succeed({ exitCode: 1, stdout: "", stderr: "mount failed", result: "" }),
    } as unknown as DaytonaV2.ScopedDaytonaV2Sandbox;
    const fakeClient = {
      get: () => Effect.succeed(fakeSandbox),
    } as unknown as DaytonaV2.CreateSandboxClient;

    const layer = DaytonaV2SandboxBootstrap.layer.pipe(
      Layer.provide(DaytonaV2SandboxPool.layerCreateSandbox(fakeClient, FAKE_RUNTIME_CONTEXT)),
    );

    return Effect.gen(function* () {
      const bootstrapper = yield* DaytonaV2SandboxBootstrap.DaytonaV2SandboxBootstrap;
      const result = yield* Effect.result(
        bootstrapper.bootstrapAndServe({
          target: { providerInstanceId: "plana-prod-acme", externalId: "sbx_acme_1" },
          environmentId: EnvironmentId.make("env-acme-1"),
          orgId: "org_acme",
          relayUrl: "https://relay.planasolutions.ai",
          archil: {
            diskId: "dsk-acme-1",
            mountToken: Redacted.make("archil-mount-secret"),
          },
        }),
      );
      expect(Result.isFailure(result)).toBe(true);
      if (Result.isFailure(result)) {
        expect(result.failure).toMatchObject({
          _tag: "DaytonaV2BootstrapError",
          step: "mount_archil",
        });
      }
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "fails before starting anything when the state dir holds a different environment id",
    () => {
      let started = false;
      const fakeSandbox = {
        sandboxId: "sbx_acme_1",
        files: {
          makeDir: () => Effect.undefined,
          readText: () => Effect.succeed("env-other\n"),
          write: () => Effect.die("must not overwrite an existing environment id"),
        },
        start: () =>
          Effect.sync(() => {
            started = true;
          }),
      } as unknown as DaytonaV2.ScopedDaytonaV2Sandbox;
      const fakeClient = {
        get: () => Effect.succeed(fakeSandbox),
      } as unknown as DaytonaV2.CreateSandboxClient;

      const layer = DaytonaV2SandboxBootstrap.layer.pipe(
        Layer.provide(DaytonaV2SandboxPool.layerCreateSandbox(fakeClient, FAKE_RUNTIME_CONTEXT)),
      );

      return Effect.gen(function* () {
        const bootstrapper = yield* DaytonaV2SandboxBootstrap.DaytonaV2SandboxBootstrap;
        const result = yield* Effect.result(
          bootstrapper.bootstrapAndServe({
            target: { providerInstanceId: "plana-prod-acme", externalId: "sbx_acme_1" },
            environmentId: EnvironmentId.make("env-acme-1"),
            orgId: "org_acme",
            relayUrl: "https://relay.planasolutions.ai",
          }),
        );
        expect(Result.isFailure(result)).toBe(true);
        if (Result.isFailure(result)) {
          expect(result.failure).toMatchObject({
            _tag: "DaytonaV2BootstrapError",
            step: "write_environment_id",
          });
        }
        expect(started).toBe(false);
      }).pipe(Effect.provide(layer));
    },
  );
});
