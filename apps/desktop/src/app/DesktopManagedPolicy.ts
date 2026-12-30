/**
 * DesktopManagedPolicy - the administrator's managed policy as the desktop app reads it, at most
 * once: every desktop check needs the same answer. Only an unavailable registry reader is not an
 * answer: the checks during startup share it, and later ones read again.
 *
 * @module DesktopManagedPolicy
 */
import * as NodeModule from "node:module";
import * as NodeURL from "node:url";

import type { ManagedPolicyDocument } from "@t3tools/contracts/managedPolicy";
import {
  isRegistryReaderUnavailable,
  layerWindowsRegistry,
  ManagedPolicyFileError,
  readManagedPolicy,
} from "@t3tools/shared/managedPolicyFile";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Electron from "electron";

import * as DesktopEnvironment from "./DesktopEnvironment.ts";

type FoundPolicy = Effect.Success<ReturnType<typeof readManagedPolicy>>;
const isManagedPolicyFileError = Schema.is(ManagedPolicyFileError);

export class DesktopManagedPolicy extends Context.Service<
  DesktopManagedPolicy,
  {
    /** The policy on this machine, undefined without one; fails when it cannot be used. */
    readonly read: Effect.Effect<FoundPolicy, ManagedPolicyFileError>;
  }
>()("@t3tools/desktop/app/DesktopManagedPolicy") {}

// Chromium trusts the certificates the OS does, which a corporate proxy may rely on; Node does not.
// It works only once Electron is ready, and layers read the policy before that.
const layerSystemHttpClient = FetchHttpClient.layer.pipe(
  Layer.provide(
    Layer.succeed(FetchHttpClient.Fetch, async (url, init) => {
      await Electron.app.whenReady();
      return Electron.net.fetch(String(url), { ...init, cache: "no-store", credentials: "omit" });
    }),
  ),
);

// Node remembers a failed import() per URL, so each retry needs its own.
let ffiAttempt = 0;
const loadFfi = async () => {
  if (ffiAttempt++ === 0) return import("ffi-rs");
  const url = NodeURL.pathToFileURL(NodeModule.createRequire(import.meta.url).resolve("ffi-rs"));
  url.searchParams.set("attempt", String(ffiAttempt));
  return (await import(url.href)) as typeof import("ffi-rs");
};

export const layer = Layer.effect(
  DesktopManagedPolicy,
  Effect.gen(function* () {
    const { platform } = yield* DesktopEnvironment.DesktopEnvironment;
    const read = yield* Effect.cachedWithTTL(
      readManagedPolicy(platform).pipe(
        Effect.provideContext(
          yield* Effect.context<Effect.Services<ReturnType<typeof readManagedPolicy>>>(),
        ),
      ),
      (exit) =>
        Option.exists(Exit.findErrorOption(exit), isRegistryReaderUnavailable)
          ? Duration.seconds(1)
          : Duration.infinity,
    );
    return DesktopManagedPolicy.of({ read });
  }),
).pipe(Layer.provide([layerWindowsRegistry(loadFfi), layerSystemHttpClient]));

/** A machine with `policy` deployed, one whose policy cannot be used, or none. */
export const layerTest = (policy?: ManagedPolicyDocument | ManagedPolicyFileError) =>
  Layer.succeed(
    DesktopManagedPolicy,
    DesktopManagedPolicy.of({
      read:
        policy === undefined
          ? Effect.undefined
          : isManagedPolicyFileError(policy)
            ? Effect.fail(policy)
            : Effect.succeed({ source: "/test/policy.json", document: policy }),
    }),
  );
