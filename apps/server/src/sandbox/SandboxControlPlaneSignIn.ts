/**
 * This server's own sign-ins to sbxctl control planes, kept in its secret store, for the web and
 * desktop clients (an issuer sends no CORS headers, so a page can't sign in itself). A request
 * that carries its own token (a phone's) is sent with that one.
 */
import {
  type SandboxControlPlane,
  type SandboxControlPlaneSignInStart,
  type SandboxControlPlaneSignInState,
  SandboxOperationError,
} from "@t3tools/contracts/sandbox";
import {
  type ControlPlaneSession,
  createControlPlaneSignIns,
  type PendingControlPlaneSignIn,
} from "@t3tools/shared/sandbox/controlPlaneSignIn";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { fromControlPlanePromise } from "./SandboxControlPlane.ts";

const SECRET_NAME = "sandbox-control-plane-sign-ins";

export interface SandboxControlPlaneSignInShape {
  readonly state: (
    url: string,
  ) => Effect.Effect<SandboxControlPlaneSignInState, SandboxOperationError>;
  readonly start: (
    url: string,
  ) => Effect.Effect<SandboxControlPlaneSignInStart, SandboxOperationError>;
  /** Waits for the sign-in `start` began to be approved. */
  readonly finish: (
    url: string,
  ) => Effect.Effect<SandboxControlPlaneSignInState, SandboxOperationError>;
  readonly signOut: (
    url: string,
  ) => Effect.Effect<SandboxControlPlaneSignInState, SandboxOperationError>;
  /** `input` with this server's sign-in in its control plane, where it carries no token of its own. */
  readonly withSignIn: <A extends { readonly controlPlane?: SandboxControlPlane | undefined }>(
    input: A,
  ) => Effect.Effect<A, SandboxOperationError>;
}

export class SandboxControlPlaneSignIn extends Context.Service<
  SandboxControlPlaneSignIn,
  SandboxControlPlaneSignInShape
>()("t3/sandbox/SandboxControlPlaneSignIn") {}

const make = Effect.gen(function* () {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const services = yield* Effect.context<never>();
  const run = Effect.runPromiseWith(services);

  const readAll = (): Promise<Record<string, ControlPlaneSession>> =>
    run(
      secrets.get(SECRET_NAME).pipe(
        Effect.map((value) => {
          if (Option.isNone(value)) return {};
          try {
            const parsed = JSON.parse(new TextDecoder().decode(value.value)) as unknown;
            return typeof parsed === "object" && parsed !== null
              ? (parsed as Record<string, ControlPlaneSession>)
              : {};
          } catch {
            return {};
          }
        }),
        Effect.orElseSucceed(() => ({})),
      ),
    );

  const signIns = createControlPlaneSignIns({
    store: {
      read: async (url) => (await readAll())[url] ?? null,
      write: async (url, session) => {
        const all = await readAll();
        if (session) all[url] = session;
        else delete all[url];
        await run(
          Object.keys(all).length > 0
            ? secrets.set(SECRET_NAME, new TextEncoder().encode(JSON.stringify(all)))
            : secrets.remove(SECRET_NAME).pipe(Effect.ignore),
        );
      },
    },
  });

  const pending = new Map<string, PendingControlPlaneSignIn>();

  const state: SandboxControlPlaneSignInShape["state"] = (url) =>
    fromControlPlanePromise(() => signIns.state(url));

  const start: SandboxControlPlaneSignInShape["start"] = (url) =>
    fromControlPlanePromise(async () => {
      const begun = await signIns.start(url);
      pending.set(begun.url, begun);
      return {
        url: begun.url,
        userCode: begun.userCode,
        verificationUri: begun.verificationUri,
        expiresAt: begun.expiresAt,
      };
    });

  const finish: SandboxControlPlaneSignInShape["finish"] = (url) =>
    fromControlPlanePromise(async (signal) => {
      const state = await signIns.state(url);
      const begun = pending.get(state.url);
      if (!begun) {
        if (state.signedIn) return state;
        throw new SandboxOperationError({ message: "No sign-in was started. Start again." });
      }
      const done = await signIns.finish(begun, signal);
      pending.delete(state.url);
      return done;
    });

  const signOut: SandboxControlPlaneSignInShape["signOut"] = (url) =>
    fromControlPlanePromise(() => signIns.signOut(url));

  const withSignIn: SandboxControlPlaneSignInShape["withSignIn"] = (input) => {
    const given = input.controlPlane;
    if (!given || given.token) return Effect.succeed(input);
    return fromControlPlanePromise(() => signIns.controlPlane(given.url)).pipe(
      Effect.map((signedIn) => (signedIn ? { ...input, controlPlane: signedIn } : input)),
    );
  };

  return SandboxControlPlaneSignIn.of({ state, start, finish, signOut, withSignIn });
});

export const layer = Layer.effect(SandboxControlPlaneSignIn, make);
