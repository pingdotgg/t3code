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
    readonly ensureUnlinked: (
      userId: string,
      linkGrant: string,
    ) => Call<SandboxWake.SandboxUnlinkedEnsureResult>;
    readonly clear: () => Call<void>;
  }
>()("SandboxWakeObject") {}

const RESTART_ATTEMPTED_AT_KEY = "restartAttemptedAt";

export const layer = SandboxWakeObject.make(
  Effect.gen(function* () {
    const state = yield* Cloudflare.DurableObjectState;
    const binding = yield* EnvironmentWakeClient.SandboxWakeBinding;
    return Effect.sync(() => {
      // Deploy may build this object without the binding (`RELAY_SANDBOX_WAKE_STACK` unset);
      // return safe no-op/unavailable handlers rather than throwing during DO construction.
      if (Option.isNone(binding)) {
        return {
          awaitReady: () =>
            Effect.succeed<SandboxWake.SandboxReadiness>({
              status: "failed",
              reason: "wake_failed",
            }),
          ensureUnlinked: () =>
            Effect.succeed<SandboxWake.SandboxUnlinkedEnsureResult>({ status: "unavailable" }),
          clear: () => state.storage.deleteAll(),
        };
      }
      const client = binding.value;
      const stepFailed = (step: "run" | "restart") => (cause: unknown) =>
        new SandboxWake.SandboxWakeStepFailed({ step, cause });
      const waker = SandboxWake.makeSandboxWaker<Alchemy.RuntimeContext>({
        run: (userId) =>
          client
            .ensureSandbox({ userId, linked: true })
            .pipe(Effect.asVoid, Effect.mapError(stepFailed("run"))),
        ensureUnlinked: (userId, linkGrant) =>
          client.ensureSandbox({ userId, linked: false, linkGrant }),
        restart: (userId) =>
          client.restartSandbox({ userId }).pipe(Effect.mapError(stepFailed("restart"))),
        serverAnswers: (target) =>
          SandboxWake.serverAnswers(target).pipe(Effect.provide(FetchHttpClient.layer)),
        restartAttemptedAt: {
          get: state.storage
            .get<number>(RESTART_ATTEMPTED_AT_KEY)
            .pipe(Effect.map((value) => (typeof value === "number" ? value : undefined))),
          set: (atMillis) =>
            atMillis === undefined
              ? state.storage.delete(RESTART_ATTEMPTED_AT_KEY).pipe(Effect.asVoid)
              : state.storage.put(RESTART_ATTEMPTED_AT_KEY, atMillis),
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
        ensureUnlinked: (userId: string, linkGrant: string) =>
          waker.ensureUnlinked(userId, linkGrant).pipe(
            Effect.withSpan("relay.sandbox_wake.ensure_unlinked", {
              root: true,
              attributes: { "relay.user_id": userId },
            }),
          ),
        clear: () =>
          waker
            .clear()
            .pipe(
              Effect.andThen(state.storage.deleteAll()),
              Effect.withSpan("relay.sandbox_wake.clear", { root: true }),
            ),
      };
    });
  }),
);
