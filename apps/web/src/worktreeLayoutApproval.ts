import {
  ensureLayoutCommandsApproved,
  type WorktreeLayoutApprovalOutcome,
} from "@t3tools/client-runtime/worktree-layout-approval";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { WorktreeLayoutCommand } from "@t3tools/contracts/workspaceFolders";
import { getMessages } from "gt-react";

import { appAtomRegistry } from "./rpc/atomRegistry";
import { filesystemEnvironment } from "./state/filesystem";
import { environmentPresentations } from "./state/presentation";
import { readEnvironmentScope } from "./state/session";

export interface WorktreeLayoutApprovalRequest {
  /** Names this request, so an answer reaches only the request whose commands were on screen. */
  readonly id: number;
  readonly projectTitle: string;
  /** The commands that need approval, with the exact text that will be approved. */
  readonly commands: ReadonlyArray<WorktreeLayoutCommand>;
}

/** `open` goes false on an answer while `request` stays, so the closing dialog keeps its text. */
export interface WorktreeLayoutApprovalState {
  readonly request: WorktreeLayoutApprovalRequest | null;
  readonly open: boolean;
}

let state: WorktreeLayoutApprovalState = { request: null, open: false };
let resolvePending: ((approved: boolean) => void) | null = null;
let lastRequestId = 0;
const listeners = new Set<() => void>();

function publish(next: WorktreeLayoutApprovalState): void {
  state = next;
  for (const listener of listeners) listener();
}

export function readWorktreeLayoutApprovalState(): WorktreeLayoutApprovalState {
  return state;
}

/** Only the dialog host subscribes; when it unmounts, an open question resolves as declined. */
export function subscribeWorktreeLayoutApprovalHost(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    if (!listeners.delete(listener) || listeners.size > 0) return;
    if (state.request !== null) respondToWorktreeLayoutApproval(state.request.id, false);
  };
}

/** Answers the request `requestId` names. An answer to one that was since replaced is dropped. */
export function respondToWorktreeLayoutApproval(requestId: number, approved: boolean): void {
  if (state.request?.id !== requestId) return;
  const resolve = resolvePending;
  resolvePending = null;
  if (state.open) publish({ ...state, open: false });
  resolve?.(approved);
}

function requestWorktreeLayoutApproval(
  input: Omit<WorktreeLayoutApprovalRequest, "id">,
): Promise<boolean> {
  // No host to show the commands means nobody saw them.
  if (listeners.size === 0) return Promise.resolve(false);
  resolvePending?.(false);
  const request = { ...input, id: ++lastRequestId };
  return new Promise((resolve) => {
    resolvePending = resolve;
    publish({ request, open: true });
  });
}

/** Before a worktree thread starts: asks for the project's layout commands if they need approval. */
export async function ensureWorktreeLayoutApproved(input: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly projectTitle: string;
}): Promise<WorktreeLayoutApprovalOutcome> {
  const { environmentId, projectId, projectTitle } = input;
  return ensureLayoutCommandsApproved(
    {
      registry: appAtomRegistry,
      filesystem: filesystemEnvironment,
      environmentId,
      projectId,
      hasScope: readEnvironmentScope,
      readManagedPolicy: () =>
        appAtomRegistry.get(environmentPresentations.serverConfigsAtom).get(environmentId)
          ?.managedPolicy,
      ask: (commands) => requestWorktreeLayoutApproval({ projectTitle, commands }),
    },
    await getMessages(),
  );
}
