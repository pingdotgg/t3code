import {
  type BrowserImportInput,
  type BrowserImportResult,
  type BrowserImportSource,
  BrowserImportFailureReason,
} from "@t3tools/contracts/browserImport";
import {
  type ManagedPolicyDocument,
  managedPolicyDeniedMessage,
} from "@t3tools/contracts/managedPolicy";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import type { ManagedPolicyFileError } from "@t3tools/shared/managedPolicyFile";

import * as DesktopManagedPolicy from "../../app/DesktopManagedPolicy.ts";
import * as BrowserSession from "../BrowserSession.ts";

export class BrowserImportFailedError extends Schema.TaggedError<BrowserImportFailedError>()(
  "BrowserImportFailedError",
  {
    sourceId: Schema.String,
    reason: BrowserImportFailureReason,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  // IPC preserves only the message; the renderer needs its reason token for user-facing copy.
  override get message(): string {
    return `Importing cookies from ${this.sourceId} failed: ${this.reason}.`;
  }
}

/** An administrator's policy forbids the import, or the policy file could not be checked. */
export class BrowserImportPolicyError extends Schema.TaggedError<BrowserImportPolicyError>()(
  "BrowserImportPolicyError",
  {
    policyPath: Schema.String,
    /** Absent when the policy could not be read or decoded. */
    organization: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.organization === undefined
      ? `The managed policy at ${this.policyPath} could not be read, so importing browser cookies is not allowed.`
      : managedPolicyDeniedMessage(this.organization, "importing browser cookies");
  }
}

/**
 * A policy that cannot be read or decoded denies the import: cookies are credentials, and the
 * server refuses to start on the same policy anyway.
 */
export const checkBrowserImportPolicy = Effect.fn("BrowserImport.checkPolicy")(function* <R>(
  readPolicy: Effect.Effect<
    { readonly source: string; readonly document: ManagedPolicyDocument } | undefined,
    ManagedPolicyFileError,
    R
  >,
) {
  const policy = yield* readPolicy.pipe(
    Effect.mapError((cause) => new BrowserImportPolicyError({ policyPath: cause.path, cause })),
  );
  if (policy?.document.limits?.browserCookieImport === false) {
    return yield* new BrowserImportPolicyError({
      policyPath: policy.source,
      organization: policy.document.organization,
    });
  }
});

export class BrowserCookieWriteError extends Schema.TaggedError<BrowserCookieWriteError>()(
  "BrowserCookieWriteError",
  {
    url: Schema.String,
    cookieName: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Could not write imported cookie ${this.cookieName} for ${this.url}.`;
  }
}

export class BrowserImport extends Context.Service<
  BrowserImport,
  {
    readonly listSources: Effect.Effect<ReadonlyArray<BrowserImportSource>>;
    readonly importCookies: (input: {
      readonly input: BrowserImportInput;
      readonly scope: string;
      readonly persistent: boolean;
      readonly namespace?: BrowserSession.BrowserSessionPartitionNamespace;
    }) => Effect.Effect<BrowserImportResult, BrowserImportFailedError | BrowserImportPolicyError>;
  }
>()("@t3tools/desktop/preview/BrowserImport/BrowserImport") {}

/** @public */
export const make = Effect.gen(function* BrowserImportMake() {
  const services = yield* Effect.context<
    | BrowserSession.BrowserSession
    | DesktopManagedPolicy.DesktopManagedPolicy
    | FileSystem.FileSystem
    | Path.Path
    | ChildProcessSpawner.ChildProcessSpawner
  >();
  // Defer loading cookie database readers (including nodeSqliteClient) until the first import UI call.
  const loadRuntime = yield* Effect.cached(
    Effect.promise(() => import("./BrowserImportRuntime.ts")).pipe(
      Effect.flatMap((mod) => mod.makeBrowserImportRuntime),
      Effect.provide(services),
    ),
  );

  return BrowserImport.of({
    listSources: Effect.flatMap(loadRuntime, (runtime) => runtime.listSources),
    importCookies: Effect.fn("BrowserImport.importCookies")((input) =>
      Effect.flatMap(loadRuntime, (runtime) => runtime.importCookies(input)),
    ),
  });
});

export const layer = Layer.effect(BrowserImport, make);
