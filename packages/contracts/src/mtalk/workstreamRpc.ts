import * as Rpc from "effect/rpc/Rpc";
import * as Schema from "effect/Schema";
import { ThreadId } from "../baseSchemas.ts";
import { EnvironmentAuthorizationError } from "../auth.ts";
import {
  MTALK_WORKSTREAM_WS_METHODS as W,
  WorkstreamError,
  WorkstreamEvidence,
  WorkstreamDigest,
  WorkstreamStatus,
  WorkstreamPlaceInput,
  WorkstreamPlaceResult,
  WorkstreamName,
  ExistingWorkstreamName,
  WorkstreamBriefReadResult,
  WorkstreamBriefWriteInput,
  WorkstreamBriefWriteResult,
  WorkstreamRef,
} from "./workstreams.ts";
const error = Schema.Union([WorkstreamError, EnvironmentAuthorizationError]);
export const workstreamRpcs = [
  Rpc.make(W.mtalkWorkstreamsRename, {
    payload: Schema.Struct({
      from: ExistingWorkstreamName,
      to: WorkstreamName,
      merge: Schema.Boolean,
    }),
    success: Schema.Void,
    error,
  }),
  Rpc.make(W.mtalkWorkstreamsForget, {
    payload: Schema.Struct({ threads: Schema.Array(WorkstreamRef) }),
    success: Schema.Void,
    error,
  }),
  Rpc.make(W.mtalkWorkstreamsEvidence, {
    payload: Schema.Struct({
      threadIds: Schema.optionalKey(Schema.Array(ThreadId).check(Schema.isMaxLength(300))),
    }),
    success: Schema.Array(WorkstreamEvidence),
    error,
  }),
  Rpc.make(W.mtalkWorkstreamsDigest, {
    payload: Schema.Struct({ threadIds: Schema.Array(ThreadId).check(Schema.isMaxLength(300)) }),
    success: Schema.Array(WorkstreamDigest),
    error,
  }),
  Rpc.make(W.mtalkWorkstreamsStatus, {
    payload: Schema.Struct({}),
    success: WorkstreamStatus,
    error,
  }),
  Rpc.make(W.mtalkWorkstreamsPlace, {
    payload: WorkstreamPlaceInput,
    success: WorkstreamPlaceResult,
    error,
  }),
  Rpc.make(W.mtalkWorkstreamsBriefRead, {
    payload: Schema.Struct({ name: ExistingWorkstreamName }),
    success: WorkstreamBriefReadResult,
    error,
  }),
  Rpc.make(W.mtalkWorkstreamsBriefWrite, {
    payload: WorkstreamBriefWriteInput,
    success: WorkstreamBriefWriteResult,
    error,
  }),
] as const;
