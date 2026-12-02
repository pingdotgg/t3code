import type { IssueCreateInput, IssueSetStateInput } from "@t3tools/contracts";

import {
  buildNoteCreateInput,
  NOTE_TITLE_MAX,
  type NoteCaptureTarget,
} from "../issue/noteCapture.logic";
import type { NoteRepositoryGroup } from "./noteGrouping.logic";

export const NOTE_DONE_STATE = "Done";
export const NOTE_OPEN_STATE = "Open";

export type NoteListActionState = typeof NOTE_DONE_STATE | typeof NOTE_OPEN_STATE;

export function buildNoteStateCommand(
  note: NoteCaptureTarget & Omit<IssueSetStateInput, "state">,
  state: IssueSetStateInput["state"],
): { environmentId: NoteCaptureTarget["environmentId"]; input: IssueSetStateInput } {
  const { environmentId, projectId, tracker, host, scope, key } = note;
  return { environmentId, input: { projectId, tracker, host, scope, key, state } };
}

export function buildAddToTodayCommand(
  group: NoteRepositoryGroup<NoteCaptureTarget>,
  title: string,
): { environmentId: NoteCaptureTarget["environmentId"]; input: IssueCreateInput } | null {
  const [target] = group.rows;
  const trimmedTitle = title.trim();
  if (!target || trimmedTitle.length === 0 || trimmedTitle.length > NOTE_TITLE_MAX) return null;

  return {
    environmentId: target.environmentId,
    input: buildNoteCreateInput({
      projectId: target.projectId,
      title: trimmedTitle,
      body: "",
      repository: group.repository ?? "",
      labels: [],
      attachmentIds: [],
      attachmentNames: [],
    }),
  };
}
