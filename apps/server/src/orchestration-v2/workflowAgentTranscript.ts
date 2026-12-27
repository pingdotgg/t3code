// oxlint-disable effecttsgo/node-builtin-import -- joins the transcript path for workflowFileRead, which takes native paths
/** Workflow members appear only in transcripts, not provider events. */
import * as NodePath from "node:path";

import { OrchestrationWorkflowFileError } from "@t3tools/contracts/orchestrationV2";
import { routineSpan } from "@t3tools/shared/observability";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { field, text } from "./unknownField.ts";
import { readContainedWorkflowFile, type WorkflowFileIdentity } from "./workflowFileRead.ts";

const TRANSCRIPT_READ_BYTE_CAP = 512 * 1024;
// Workflow Read tool results embed base64 images (up to Claude's 5 MB raw image cap), so allow
// individual transcript lines past the normal 512 KB read chunk while still bounding memory.
const TRANSCRIPT_MAX_LINE_BYTES = 8 * 1024 * 1024;

const AGENT_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

const decodeJsonLine = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

export interface WorkflowAgentTranscriptCursor {
  readonly offset: number;
  readonly identity: WorkflowFileIdentity | null;
}

export const initialWorkflowAgentTranscriptCursor: WorkflowAgentTranscriptCursor = {
  offset: 0,
  identity: null,
};

export const WorkflowAgentTranscriptReadObserver = Context.Reference<
  (read: {
    readonly agentId: string;
    readonly startOffset: number;
    readonly endOffset: number;
    readonly lineCount: number;
  }) => Effect.Effect<void>
>("t3/orchestration/WorkflowAgentTranscriptReadObserver", {
  defaultValue: () => () => Effect.void,
});

/** Skip harness bookkeeping (attachment and isMeta user lines) and lines without uuids needed for idempotent projection. */
function parseWorkflowAgentTranscriptLines(contents: string): ReadonlyArray<unknown> {
  return contents.split("\n").flatMap((line) => {
    if (line.trim().length === 0) return [];
    const entry = Option.getOrUndefined(decodeJsonLine(line));
    const type = text(field(entry, "type"));
    if (type !== "assistant" && type !== "user") return [];
    if (field(entry, "isMeta") === true || text(field(entry, "uuid")) === undefined) return [];
    return [entry];
  });
}

/** Reads the complete lines written since `cursor`, and the cursor after them.
 * `startOffset` is below the cursor's when a replaced or shortened file was read again from zero. */
export const readWorkflowAgentTranscript = Effect.fn("orchestration.readWorkflowAgentTranscript", {
  attributes: routineSpan,
})(function* (input: {
  readonly transcriptDir: string;
  readonly agentId: string;
  readonly cursor: WorkflowAgentTranscriptCursor;
  readonly configDir?: string;
}) {
  if (!AGENT_ID_PATTERN.test(input.agentId)) {
    return yield* new OrchestrationWorkflowFileError({
      reason: "invalid-path",
      path: input.agentId,
    });
  }
  const file = yield* readContainedWorkflowFile({
    path: NodePath.join(input.transcriptDir, `agent-${input.agentId}.jsonl`),
    extension: ".jsonl",
    byteCap: TRANSCRIPT_READ_BYTE_CAP,
    maxLineBytes: TRANSCRIPT_MAX_LINE_BYTES,
    fromOffset: input.cursor,
    ...(input.configDir === undefined ? {} : { configDir: input.configDir }),
  });
  const lines = parseWorkflowAgentTranscriptLines(file.contents);
  yield* (yield* WorkflowAgentTranscriptReadObserver)({
    agentId: input.agentId,
    startOffset: file.startOffset,
    endOffset: file.endOffset,
    lineCount: lines.length,
  });
  return {
    lines,
    startOffset: file.startOffset,
    cursor: { offset: file.endOffset, identity: file.identity },
    truncated: file.truncated,
  };
});
