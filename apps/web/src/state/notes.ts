import {
  IssueTrackerKind,
  WS_METHODS,
  type IssueSnapshotResult,
  type ThreadId,
} from "@t3tools/contracts";
import {
  createEnvironmentRpcCommand,
  executeAtomQuery,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";

import { connectionAtomRuntime } from "../connection/runtime";
import type { NoteChipRef } from "../lib/noteContext";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { issueEnvironment } from "./issues";
import { threadEnvironment } from "./threads";

export { NOTE_TEXT_MAX_CHARS } from "../lib/noteContext";

/**
 * Read when the message is sent, never earlier: the server copies each of the note's files to a
 * fresh pending attachment, so the message owns copies a later edit of the note cannot change.
 */
export const noteSnapshot = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:notes:snapshot",
  tag: WS_METHODS.issuesSnapshot,
});

/** The 60 seconds a message dispatch already waits for its host to confirm it. */
export const NOTE_SNAPSHOT_DEADLINE_MS = 60_000;

const issueRef = ({ projectId, tracker, host, scope, key }: NoteChipRef) => ({
  projectId,
  tracker: IssueTrackerKind.make(tracker),
  host,
  scope,
  key,
});

export async function fetchNoteSnapshot(
  note: NoteChipRef,
  signal: AbortSignal,
): Promise<IssueSnapshotResult> {
  const result = await runAtomCommand(
    appAtomRegistry,
    noteSnapshot,
    { environmentId: note.environmentId, input: issueRef(note) },
    { signal, reportFailure: false },
  );
  if (result._tag === "Failure") throw squashAtomCommandFailure(result);
  return result.value;
}

export async function readNoteLinkMetadata(
  note: NoteChipRef,
): Promise<{ readonly url: string; readonly displayKey: string }> {
  const result = await executeAtomQuery(
    appAtomRegistry,
    issueEnvironment.detail({ environmentId: note.environmentId, input: issueRef(note) }),
    { reportFailure: false },
  );
  if (result._tag === "Failure") throw squashAtomCommandFailure(result);
  return { url: result.value.url, displayKey: result.value.displayKey };
}

export async function linkNoteToThread(input: {
  readonly note: NoteChipRef;
  readonly threadId: ThreadId;
  readonly projectId: NoteChipRef["projectId"];
  readonly url: string;
  readonly displayKey: string;
  readonly title: string;
}): Promise<void> {
  const { note } = input;
  const result = await runAtomCommand(
    appAtomRegistry,
    threadEnvironment.linkIssue,
    {
      environmentId: note.environmentId,
      input: {
        threadId: input.threadId,
        tracker: IssueTrackerKind.make(note.tracker),
        host: note.host,
        scope: note.scope,
        key: note.key,
        projectId: input.projectId,
        url: input.url,
        displayKey: input.displayKey,
        title: input.title,
        source: "manual",
      },
    },
    { reportFailure: false },
  );
  if (result._tag === "Failure") throw squashAtomCommandFailure(result);
}
