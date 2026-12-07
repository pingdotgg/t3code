import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentRpcStreamValue } from "@t3tools/client-runtime/rpc";
import { WS_METHODS } from "@t3tools/contracts";
import * as Stream from "effect/Stream";

import { connectionAtomRuntime } from "../connection/runtime";

type ReviewAskRecord = EnvironmentRpcStreamValue<typeof WS_METHODS.reviewAskSubscribe>;

export const reviewAskAtomFamily = createEnvironmentRpcSubscriptionAtomFamily(
  connectionAtomRuntime,
  {
    label: "environment-data:review-ask:thread",
    tag: WS_METHODS.reviewAskSubscribe,
    // Each event is one merge request's record, and an atom keeps only the last value.
    transform: (stream) =>
      stream.pipe(
        Stream.mapAccum(
          (): ReadonlyMap<string, ReviewAskRecord> => new Map(),
          (records, record) => {
            const next: ReadonlyMap<string, ReviewAskRecord> = new Map(records).set(
              record.prUrl,
              record,
            );
            return [next, [next]] as const;
          },
        ),
      ),
  },
);

export const reviewAskCommands = {
  send: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-data:review-ask:send",
    tag: WS_METHODS.reviewAskSend,
  }),
  dismiss: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-data:review-ask:dismiss",
    tag: WS_METHODS.reviewAskDismiss,
  }),
  undismiss: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-data:review-ask:undismiss",
    tag: WS_METHODS.reviewAskUndismiss,
  }),
  stop: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-data:review-ask:stop",
    tag: WS_METHODS.reviewAskStop,
  }),
};

export const reviewAskQueries = {
  suggest: createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
    label: "environment-data:review-ask:suggest",
    tag: WS_METHODS.reviewAskSuggest,
  }),
  searchPeople: createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
    label: "environment-data:review-ask:search-people",
    tag: WS_METHODS.reviewAskSearchPeople,
  }),
};
