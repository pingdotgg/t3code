import {
  type EnvironmentId,
  type VcsStatusResult,
  type VcsStatusSubscriptionInput,
  WS_METHODS,
} from "@t3tools/contracts";
import { applyGitStatusStreamEvent } from "@t3tools/shared/git";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { type EnvironmentRpcStreamFailure, subscribe } from "../rpc/client.ts";
import { followStreamInEnvironment } from "./runtime.ts";
import * as SharedSubscriptions from "./sharedSubscriptions.ts";

/**
 * A checkout whose status to follow; `includeRemote: false` asks for cached remote status only.
 * The working-tree file list is left out unless `omitWorkingTreeFiles` is `false`.
 */
export interface VcsStatusTarget {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly includeRemote?: boolean | undefined;
  readonly omitWorkingTreeFiles?: boolean | undefined;
}

export type VcsStatusError = EnvironmentRpcStreamFailure<typeof WS_METHODS.subscribeVcsStatus>;

/** The server's status stream for a checkout, folded into whole statuses. */
const makeVcsStatusChanges = (input: VcsStatusSubscriptionInput) =>
  subscribe(WS_METHODS.subscribeVcsStatus, input).pipe(
    Stream.mapAccum(
      () => null as VcsStatusResult | null,
      (current, event) => {
        const next = applyGitStatusStreamEvent(current, event);
        return [next, [next]] as const;
      },
    ),
  );

export class VcsStatuses extends Context.Service<
  VcsStatuses,
  {
    /** The checkout's status once the server sends it, then each change; one subscription per checkout. */
    readonly changes: (target: VcsStatusTarget) => Stream.Stream<VcsStatusResult, VcsStatusError>;
  }
>()("@t3tools/client-runtime/state/vcsStatuses") {}

interface StatusKey {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly includeRemote: boolean;
  readonly includeFiles: boolean;
}

// A control that remounts within this time keeps the subscription instead of resubscribing.
const IDLE_TIME_TO_LIVE = "10 seconds";

const make = Effect.gen(function* () {
  const statuses = yield* SharedSubscriptions.make({
    lookup: ({ environmentId, cwd, includeRemote, includeFiles }: StatusKey) =>
      Stream.suspend(() =>
        followStreamInEnvironment(
          environmentId,
          makeVcsStatusChanges({
            cwd,
            ...(includeRemote ? {} : { includeRemote: false }),
            omitWorkingTreeFiles: !includeFiles,
          }),
        ),
      ),
    idleTimeToLive: IDLE_TIME_TO_LIVE,
  });
  return VcsStatuses.of({
    changes: (target) =>
      // A fresh plain object: Effect compares those by value, so a reader's own fields cannot leak in.
      statuses({
        environmentId: target.environmentId,
        cwd: target.cwd,
        includeRemote: target.includeRemote !== false,
        includeFiles: target.omitWorkingTreeFiles === false,
      }),
  });
});

export const layer: Layer.Layer<VcsStatuses, never, EnvironmentRegistry> = Layer.effect(
  VcsStatuses,
  make,
);
