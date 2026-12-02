import {
  ISSUE_CREATE_MAX_ATTACHMENTS,
  IssueTrackerKind,
  type EnvironmentId,
  type IssueCreateInput,
  type IssueListInput,
  type IssueUpdateInput,
  type ProjectId,
  type RepositoryIdentity,
} from "@t3tools/contracts";

import type { AttachmentUploadState } from "~/lib/attachmentUploadState";

export const NOTES_TRACKER = "notes";

export const NOTE_TITLE_MAX = 1024;
export const NOTE_BODY_MAX = 65_536;
const NOTE_LABELS_MAX = 50;
export const NOTE_MAX_FILES = ISSUE_CREATE_MAX_ATTACHMENTS;

export function defaultNoteRepository(
  identity: Pick<RepositoryIdentity, "owner" | "name"> | null | undefined,
): string {
  return identity?.owner && identity.name ? `${identity.owner}/${identity.name}` : "";
}

export interface NoteCaptureTarget {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
}

export type NoteCaptureResolution =
  | { readonly status: "ready"; readonly target: NoteCaptureTarget }
  | { readonly status: "unavailable"; readonly environmentId: EnvironmentId | null };

/**
 * The current thread's project when its environment can hold notes; a known environment that
 * cannot is reported, not replaced, so the note never lands on a machine the user did not mean.
 * Without a current thread (or on an unknown environment) it is the first project of the first
 * environment that can. Every project carries the notes tracker, so the project only routes.
 */
export function resolveNoteCaptureTarget(input: {
  readonly current: NoteCaptureTarget | null;
  readonly environments: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly supportsIssues: boolean;
  }>;
  readonly projects: ReadonlyArray<NoteCaptureTarget>;
}): NoteCaptureResolution {
  const currentEnvironment =
    input.current === null
      ? undefined
      : input.environments.find((env) => env.environmentId === input.current?.environmentId);
  if (input.current && currentEnvironment) {
    return currentEnvironment.supportsIssues
      ? { status: "ready", target: input.current }
      : { status: "unavailable", environmentId: currentEnvironment.environmentId };
  }
  for (const environment of input.environments) {
    if (!environment.supportsIssues) continue;
    const project = input.projects.find(
      (entry) => entry.environmentId === environment.environmentId,
    );
    if (project) {
      return {
        status: "ready",
        target: { environmentId: project.environmentId, projectId: project.projectId },
      };
    }
  }
  return { status: "unavailable", environmentId: null };
}

export type NoteFileStatus = "uploading" | "ready" | "failed";

/** A file whose upload has not started yet counts as uploading, as does one another environment holds. */
export function noteFileStatus(
  upload: AttachmentUploadState | undefined,
  environmentId: EnvironmentId,
): NoteFileStatus {
  if (upload === undefined || upload.environmentId !== environmentId) return "uploading";
  return upload.status === "ready" ? "ready" : upload.status === "failed" ? "failed" : "uploading";
}

export interface NoteUploadSummary {
  readonly uploading: number;
  readonly failedIds: ReadonlyArray<string>;
  readonly attachmentIds: ReadonlyArray<string>;
  /** The files' own names, in the order of `attachmentIds`. */
  readonly attachmentNames: ReadonlyArray<string>;
}

export function summarizeNoteUploads(
  files: ReadonlyArray<{ readonly id: string; readonly name: string }>,
  uploads: Readonly<Record<string, AttachmentUploadState | undefined>>,
  environmentId: EnvironmentId,
): NoteUploadSummary {
  let uploading = 0;
  const failedIds: string[] = [];
  const attachmentIds: string[] = [];
  const attachmentNames: string[] = [];
  for (const file of files) {
    const upload = uploads[file.id];
    const status = noteFileStatus(upload, environmentId);
    if (status === "failed") failedIds.push(file.id);
    else if (status === "uploading") uploading += 1;
    else if (upload?.status === "ready") {
      attachmentIds.push(upload.attachmentId);
      attachmentNames.push(file.name);
    }
  }
  return { uploading, failedIds, attachmentIds, attachmentNames };
}

export type NoteSaveBlock =
  | "saving"
  | "no-target"
  | "title"
  | "title-too-long"
  | "body-too-long"
  | "upload-failed"
  | "uploading";

export function noteSaveBlock(input: {
  readonly title: string;
  readonly body: string;
  readonly saving: boolean;
  readonly hasTarget: boolean;
  readonly uploads: NoteUploadSummary;
}): NoteSaveBlock | null {
  const title = input.title.trim();
  if (input.saving) return "saving";
  if (!input.hasTarget) return "no-target";
  if (title.length === 0) return "title";
  if (title.length > NOTE_TITLE_MAX) return "title-too-long";
  if (input.body.length > NOTE_BODY_MAX) return "body-too-long";
  if (input.uploads.failedIds.length > 0) return "upload-failed";
  if (input.uploads.uploading > 0) return "uploading";
  return null;
}

export function hasUnsavedNoteContent(input: {
  readonly title: string;
  readonly body: string;
  readonly labels: ReadonlyArray<string>;
  readonly fileCount: number;
}): boolean {
  return (
    input.title.trim().length > 0 ||
    input.body.trim().length > 0 ||
    input.labels.length > 0 ||
    input.fileCount > 0
  );
}

/** Adds a label typed by hand; a name already chosen, in any case, is not added twice. */
export function addNoteLabel(labels: ReadonlyArray<string>, typed: string): ReadonlyArray<string> {
  const name = typed.trim();
  if (name.length === 0 || labels.length >= NOTE_LABELS_MAX) return labels;
  const taken = labels.some((label) => label.toLowerCase() === name.toLowerCase());
  return taken ? labels : [...labels, name];
}

export function buildNoteCreateInput(input: {
  readonly projectId: ProjectId;
  readonly title: string;
  readonly body: string;
  readonly repository: string;
  readonly labels: ReadonlyArray<string>;
  readonly attachmentIds: ReadonlyArray<string>;
  readonly attachmentNames: ReadonlyArray<string>;
}): IssueCreateInput {
  const repository = input.repository.trim();
  return {
    projectId: input.projectId,
    tracker: IssueTrackerKind.make(NOTES_TRACKER),
    host: NOTES_TRACKER,
    scope: NOTES_TRACKER,
    title: input.title.trim(),
    body: input.body.trim().length === 0 ? "" : input.body,
    labels: input.labels,
    assignees: [],
    ...(repository.length > 0 ? { repository } : {}),
    ...(input.attachmentIds.length > 0
      ? { attachmentIds: input.attachmentIds, attachmentNames: input.attachmentNames }
      : {}),
  };
}

/** Newest-created first and past the server's shared copy, so a note made a moment ago is in it. */
export function noteListInput(projectId: ProjectId): IssueListInput {
  return {
    state: "all",
    host: NOTES_TRACKER,
    projectId,
    limit: 200,
    sort: "created",
    refresh: true,
  };
}

export interface ListedNote {
  readonly key: string;
  readonly title: string;
  readonly repository?: string | undefined;
}

/** The notes visible before a create was sent, and the create itself. */
export interface NoteSaveAttempt {
  readonly knownKeys: ReadonlySet<string>;
  readonly sent: IssueCreateInput;
  readonly pendingCreate?: { readonly result: Promise<{ readonly key: string }> };
}

export type NoteUpdatePatch = Partial<
  Pick<
    IssueUpdateInput,
    "title" | "body" | "labels" | "repository" | "addAttachmentIds" | "addAttachmentNames"
  >
>;

/** What the user changed after `sent` went out, as an update; null when nothing changed. */
function noteChangesSince(
  sent: IssueCreateInput,
  current: IssueCreateInput,
): NoteUpdatePatch | null {
  const sentIds = new Set(sent.attachmentIds ?? []);
  const currentIds = current.attachmentIds ?? [];
  const currentNames = current.attachmentNames ?? [];
  const newIndexes = currentIds.flatMap((id, index) => (sentIds.has(id) ? [] : [index]));
  const sentRepository = sent.repository ?? "";
  const currentRepository = current.repository ?? "";
  const labelsChanged =
    sent.labels.length !== current.labels.length ||
    sent.labels.some((label, index) => label !== current.labels[index]);
  const patch: NoteUpdatePatch = {
    ...(current.title !== sent.title ? { title: current.title } : {}),
    ...(current.body !== sent.body ? { body: current.body } : {}),
    ...(labelsChanged ? { labels: current.labels } : {}),
    ...(currentRepository !== sentRepository
      ? { repository: currentRepository === "" ? null : currentRepository }
      : {}),
    ...(newIndexes.length > 0
      ? {
          addAttachmentIds: newIndexes.map((index) => currentIds[index]!),
          addAttachmentNames: newIndexes.map((index) => currentNames[index]!),
        }
      : {}),
  };
  return Object.keys(patch).length === 0 ? null : patch;
}

export type NoteSaveOutcome =
  | { readonly kind: "created"; readonly key: string }
  | { readonly kind: "failed"; readonly error: unknown; readonly attempt: NoteSaveAttempt | null };

function raceSignal<A>(promise: Promise<A>, signal: AbortSignal | undefined): Promise<A> {
  if (!signal) return promise;
  return new Promise<A>((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

export async function runNoteSave(input: {
  readonly create: IssueCreateInput;
  readonly attempt: NoteSaveAttempt | null;
  readonly listNotes: () => Promise<ReadonlyArray<ListedNote>>;
  readonly createNote: (create: IssueCreateInput) => Promise<{ readonly key: string }>;
  readonly updateNote: (key: string, patch: NoteUpdatePatch) => Promise<void>;
  readonly signal?: AbortSignal;
}): Promise<NoteSaveOutcome> {
  let attempt = input.attempt;
  try {
    input.signal?.throwIfAborted();
    const listed = await raceSignal(input.listNotes(), input.signal);
    if (attempt !== null) {
      const known = attempt.knownKeys;
      const pending = attempt.pendingCreate;
      const title = attempt.sent.title;
      const repository = attempt.sent.repository ?? "";
      const existing = listed.find(
        (note) =>
          !known.has(note.key) &&
          note.title.trim() === title &&
          (note.repository ?? "") === repository,
      );
      let key = existing?.key;
      if (key === undefined && pending) {
        // The deadline only stops waiting. A listing can miss a create that is still writing.
        try {
          key = (await raceSignal(pending.result, input.signal)).key;
        } catch (error) {
          if (input.signal?.aborted) throw error;
        }
      }
      if (key !== undefined) {
        const patch = noteChangesSince(attempt.sent, input.create);
        if (patch !== null) await raceSignal(input.updateNote(key, patch), input.signal);
        return { kind: "created", key };
      }
    }
    input.signal?.throwIfAborted();
    attempt = { knownKeys: new Set(listed.map((note) => note.key)), sent: input.create };
    const result = input.createNote(input.create);
    try {
      const created = await raceSignal(result, input.signal);
      return { kind: "created", key: created.key };
    } catch (error) {
      if (input.signal?.aborted) {
        attempt = { ...attempt, pendingCreate: { result } };
      }
      throw error;
    }
  } catch (error) {
    return { kind: "failed", error, attempt };
  }
}
