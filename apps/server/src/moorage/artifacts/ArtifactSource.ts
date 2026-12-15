import { MessageId, MoorageArtifactKind, RunId, ThreadId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

/** Where T3 Code holds the file while it is being kept. */
const ArtifactSourceFile = Schema.Union([
  Schema.Struct({ type: Schema.Literal("attachment"), attachmentId: Schema.String }),
  /** A saved picture of the browser, by its name in T3 Code's folder for them. */
  Schema.Struct({ type: Schema.Literal("screenshot"), fileName: Schema.String }),
  /** A file of this computer that a reply shows. An agent wrote the path, so it is checked. */
  Schema.Struct({ type: Schema.Literal("shown"), path: Schema.String }),
  /** The folder of a website a reply links to, read when it is kept. */
  Schema.Struct({
    type: Schema.Literal("site"),
    folder: Schema.String,
    workspaceRoot: Schema.String,
  }),
]);

/** One thing that was made, written down before its bytes are copied so that a crash loses none. */
export const ArtifactSource = Schema.Struct({
  /** The same thing always has the same key, whoever reports it. */
  key: Schema.String,
  file: ArtifactSourceFile,
  kind: MoorageArtifactKind,
  title: Schema.String,
  fileName: Schema.String,
  mimeType: Schema.String,
  /** The agent of `threadId`, or another one, which sent it there. */
  madeBy: Schema.Literals(["person", "agent", "other-agent"]),
  madeAt: Schema.Number,
  threadId: Schema.NullOr(ThreadId),
  /** The other agent's thread, when this server has it. */
  makerThreadId: Schema.NullOr(ThreadId),
  runId: Schema.NullOr(RunId),
  messageId: Schema.NullOr(MessageId),
  /** Where a Snap was taken, as its maker's app reported it. */
  facts: Schema.optionalKey(Schema.Array(Schema.Tuple([Schema.String, Schema.String]))),
  /** False for a file whose name was made up, which says nothing about which file it is. */
  joinsVersions: Schema.optionalKey(Schema.Boolean),
});
export type ArtifactSource = typeof ArtifactSource.Type;

export const ArtifactSourceJson = Schema.fromJsonString(ArtifactSource);

export const attachmentKey = (attachmentId: string) => `attachment:${attachmentId}`;
export const screenshotKey = (fileName: string) => `screenshot:${fileName}`;
