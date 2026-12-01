import type {
  LabServantError,
  LabServantLogCursor,
  LabServantLogFile,
  LabServantQueryResult,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { notImplementedFn } from "./lib/notImplemented.ts";

export type LogRead = Extract<LabServantQueryResult, { readonly _tag: "logs.read" }>;

/**
 * Logs under `storage/logs` and `application/logs` only, never through symlinks.
 * Port of LS Manager's `logs.ts`. `target` is an environment id or `"source"`.
 */
export class LabServantLogs extends Context.Service<
  LabServantLogs,
  {
    readonly list: (
      target: string,
    ) => Effect.Effect<ReadonlyArray<LabServantLogFile>, LabServantError>;
    /** ≤200 entries and 256 KB; `after` reads forward from a cursor and detects rotation. */
    readonly read: (
      target: string,
      input: {
        readonly file: string;
        readonly before?: number;
        readonly after?: LabServantLogCursor;
        readonly errorsOnly?: boolean;
      },
    ) => Effect.Effect<LogRead, LabServantError>;
    readonly clear: (target: string, file: string) => Effect.Effect<void, LabServantError>;
    /** Errors logged in the last hour in a checkout, for health. */
    readonly recentErrors: (
      path: string,
    ) => Effect.Effect<
      { readonly count: number; readonly last?: string; readonly message?: string },
      LabServantError
    >;
  }
>()("t3/labservant/LabServantLogs") {}

// T4 replaces this stub.
export const layer = Layer.succeed(
  LabServantLogs,
  LabServantLogs.of({
    list: notImplementedFn,
    read: notImplementedFn,
    clear: notImplementedFn,
    recentErrors: notImplementedFn,
  }),
);
