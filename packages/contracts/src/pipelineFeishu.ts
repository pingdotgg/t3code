import * as Schema from "effect/Schema";

import { ProjectId, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { BwsKeyName } from "./bws.ts";
import {
  FEISHU_RELAY_WS_PATH,
  FeishuInbound,
  FeishuNotification,
  FeishuTicketId,
} from "./pipelineFeishuProtocol.ts";
import { SecretReference } from "./secretReference.ts";

const validKey = Schema.is(BwsKeyName);
const BwsRelayToken = Schema.Struct({
  ...SecretReference.fields,
  reference: SecretReference.fields.reference.check(
    Schema.makeFilter(
      (reference) => reference.startsWith("bws://") && validKey(reference.slice(6)),
    ),
  ),
});

const RelayUrl = TrimmedNonEmptyString.check(
  Schema.isMaxLength(2048),
  Schema.makeFilter((text) => {
    try {
      const url = new URL(text);
      const secure = url.protocol === "https:" || url.protocol === "wss:";
      const loopback = ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname);
      const development = loopback && (url.protocol === "http:" || url.protocol === "ws:");
      return (
        (secure || development) &&
        !url.username &&
        !url.password &&
        !url.hash &&
        !url.search &&
        (url.pathname === "/" || url.pathname === FEISHU_RELAY_WS_PATH)
      );
    } catch {
      return false;
    }
  }),
);

export const PipelineFeishuConfig = Schema.Struct({
  relayUrl: Schema.NullOr(RelayUrl),
  relayToken: Schema.NullOr(BwsRelayToken),
  projectId: Schema.NullOr(ProjectId),
  autoReadOnlyReply: Schema.Boolean,
  replyInThread: Schema.Boolean,
  notifyOnNeedsYou: Schema.Boolean,
});
export type PipelineFeishuConfig = typeof PipelineFeishuConfig.Type;

export const PipelineFeishuConnection = Schema.Struct({
  state: Schema.Literals([
    "unconfigured",
    "connecting",
    "connected",
    "secret_unavailable",
    "offline",
  ]),
  queuedCount: Schema.NullOr(Schema.Number),
});
export type PipelineFeishuConnection = typeof PipelineFeishuConnection.Type;

export const PipelineFeishuTicket = Schema.Struct({
  ...FeishuInbound.fields,
  status: Schema.Literals(["pending", "answered", "converted"]),
  replyText: Schema.NullOr(Schema.String),
  projectId: Schema.NullOr(ProjectId),
  spawnedThreadId: Schema.NullOr(ThreadId),
  updatedAt: Schema.String,
});
export type PipelineFeishuTicket = typeof PipelineFeishuTicket.Type;

export const PipelineFeishuPath = Schema.Struct({ id: FeishuTicketId });

export const PipelineFeishuPreparedThread = Schema.Struct({
  projectId: ProjectId,
  prompt: Schema.String,
  title: Schema.String,
  threadId: Schema.NullOr(ThreadId),
});
export type PipelineFeishuPreparedThread = typeof PipelineFeishuPreparedThread.Type;

export const PipelineFeishuNotify = Schema.Struct({
  ...FeishuNotification.fields,
  kind: Schema.optionalKey(Schema.Literals(["needs-you", "reading-chain"])),
});
export type PipelineFeishuNotify = typeof PipelineFeishuNotify.Type;

export class PipelineFeishuInvalid extends Schema.TaggedError<PipelineFeishuInvalid>()(
  "PipelineFeishuInvalid",
  { code: Schema.Literals(["config", "project", "model", "worktree"]) },
  { httpApiStatus: 400 },
) {}
export class PipelineFeishuMissing extends Schema.TaggedError<PipelineFeishuMissing>()(
  "PipelineFeishuMissing",
  { code: Schema.Literal("ticket") },
  { httpApiStatus: 404 },
) {}
export class PipelineFeishuUnavailable extends Schema.TaggedError<PipelineFeishuUnavailable>()(
  "PipelineFeishuUnavailable",
  { code: Schema.Literals(["disconnected", "notification_failed", "notifications_disabled"]) },
  { httpApiStatus: 503 },
) {}
