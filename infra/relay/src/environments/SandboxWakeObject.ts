import type * as Alchemy from "alchemy";
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import * as EnvironmentWakeClient from "./EnvironmentWakeClient.ts";
import * as SandboxWake from "./SandboxWake.ts";

type Call<A> = Effect.Effect<A, never, Alchemy.RuntimeContext>;

/** One per account, named by its user id: every connect and ensure for the account joins its wake. */
export class SandboxWakeObject extends Cloudflare.DurableObject<
  SandboxWakeObject,
  {
    readonly awaitReady: (
      target: SandboxWake.SandboxWakeTarget,
      waitMs: number,
    ) => Call<SandboxWake.SandboxReadiness>;
  }
>()("SandboxWakeObject") {}

const RESTART_PENDING_KEY = "restartPending";

export const layer = SandboxWakeObject.make(
  Effect.gen(function* () {
    const state = yield* Cloudflare.DurableObjectState;
    const binding = yield* EnvironmentWakeClient.SandboxWakeBinding;
    return Effect.sync(() => {
      // Deploy may build this object without the binding; at runtime
      // RelaySandboxes.make reaches it only when the binding is set.
      const client = Option.getOrThrowWith(
        binding,
        () => new Error("SandboxWakeObject needs the SandboxWake binding"),
      );
      const stepFailed = (step: "run" | "restart") => (cause: unknown) =>
        new SandboxWake.SandboxWakeStepFailed({ step, cause });
      const waker = SandboxWake.makeSandboxWaker<Alchemy.RuntimeContext>({
        run: (userId) =>
          EnvironmentWakeClient.ensureSandboxVia(client)({ userId, linked: true }).pipe(
            Effect.asVoid,
            Effect.mapError(stepFailed("run")),
          ),
        restart: (userId) =>
          EnvironmentWakeClient.restartSandboxVia(client)({ userId }).pipe(
            Effect.mapError(stepFailed("restart")),
          ),
        serverAnswers: (target) =>
          SandboxWake.serverAnswers(target).pipe(Effect.provide(FetchHttpClient.layer)),
        restartPending: {
          get: state.storage
            .get<boolean>(RESTART_PENDING_KEY)
            .pipe(Effect.map((pending) => pending === true)),
          set: (pending) => state.storage.put(RESTART_PENDING_KEY, pending),
        },
        background: (effect) => state.waitUntil(effect),
      });
      return {
        awaitReady: (target: SandboxWake.SandboxWakeTarget, waitMs: number) =>
          waker.awaitReady(target, Duration.millis(waitMs)).pipe(
            Effect.withSpan("relay.sandbox_wake.await_ready", {
              root: true,
              attributes: { "relay.environment_id": target.environmentId },
            }),
          ),
      };
    });
  }),
);
