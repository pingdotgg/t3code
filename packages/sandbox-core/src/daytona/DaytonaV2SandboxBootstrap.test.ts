import type * as DaytonaV2 from "@alchemy.run/daytona-v2";
import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts";
import type * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";

import * as DaytonaV2SandboxBootstrap from "./DaytonaV2SandboxBootstrap.ts";
import * as DaytonaV2SandboxPool from "./DaytonaV2SandboxPool.ts";

const FAKE_RUNTIME_CONTEXT = {} as Alchemy.BaseRuntimeContext;
const BASE_DIR = "/var/lib/t3/env-acme-1";

/**
 * A sandbox whose `t3 connect` CLI keeps one request record the way the real one does: `--for`
 * files a pending request unless the sandbox is linked. Anything else it is asked to run fails
 * the test.
 */
const makeFakeSandbox = () => {
  const state = {
    linkedLocally: false,
    request: null as { requestId: string; status: string; code: string } | null,
    requestFails: false,
    requests: 0,
    execs: [] as Array<ReadonlyArray<string>>,
  };
  const ok = (stdout = "") => ({ exitCode: 0, stdout, stderr: "", result: stdout });
  const failed = (stderr: string) => ({ exitCode: 1, stdout: "", stderr, result: stderr });
  const sandbox = {
    sandboxId: "sbx_acme_1",
    exec: (command: ReadonlyArray<string>) =>
      Effect.sync(() => {
        state.execs.push(command);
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

const requestLink = DaytonaV2SandboxBootstrap.DaytonaV2SandboxBootstrap.pipe(
  Effect.flatMap((bootstrapper) =>
    bootstrapper.requestLink({
      target: { providerInstanceId: "plana-daytona", externalId: "sbx_acme_1" },
      environmentId: EnvironmentId.make("env-acme-1"),
      email: "owner@example.com",
    }),
  ),
);

describe("DaytonaV2SandboxBootstrap", () => {
  it.effect("asks to join the account with t3 connect --for on the sandbox's state dir", () => {
    const { state, layer } = makeFakeSandbox();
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
      const { state, layer } = makeFakeSandbox();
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

  it.effect("fails at connect_request when t3 connect --for fails", () => {
    const { state, layer } = makeFakeSandbox();
    state.requestFails = true;
    return Effect.gen(function* () {
      const result = yield* Effect.result(requestLink);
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
});
