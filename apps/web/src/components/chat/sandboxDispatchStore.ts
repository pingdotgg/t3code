import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { ThreadContextRecord, UnknownContextRecord } from "@t3tools/contracts/composerContext";
import * as Atom from "effect/reactivity/Atom";

import type {
  ComposerFileAttachment,
  ComposerImageAttachment,
  ComposerThreadDraftState,
  DraftSandboxTarget,
  DraftId,
  DraftThreadEnvMode,
} from "../../composerDraftStore";
import type { buildMessageContext } from "../../lib/composerContextRecords";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import type { PreparedSandboxWorkspace } from "../../state/sandbox";
import type { MultipleModelTarget } from "./chatViewSend";
import type { ProviderSignInRequest } from "./ProviderSignInDialog";

export type SandboxDispatchPhase =
  | "idle"
  | "ensuring"
  | "connecting"
  | "opening_project"
  | "waiting_auth"
  | "dispatching"
  | "error";

export type SandboxDispatchMode = "new" | "existing" | "wake";

export interface SandboxDispatchState {
  readonly phase: SandboxDispatchPhase;
  readonly mode: SandboxDispatchMode | null;
  readonly stageLabel: string;
  readonly sandboxName: string | null;
  readonly logs: ReadonlyArray<string>;
  readonly error: string | null;
  readonly hasQueuedPrompt: boolean;
  readonly queuedPromptPreview: string | null;
  readonly queuedAttachmentCount: number;
  readonly authRequest: ProviderSignInRequest | null;
}

export const IDLE_SANDBOX_DISPATCH_STATE: SandboxDispatchState = {
  phase: "idle",
  mode: null,
  stageLabel: "",
  sandboxName: null,
  logs: [],
  error: null,
  hasQueuedPrompt: false,
  queuedPromptPreview: null,
  queuedAttachmentCount: 0,
  authRequest: null,
};

export interface SandboxComposerSendPayload {
  readonly sandboxTarget: DraftSandboxTarget;
  readonly multiple?: {
    readonly targets: ReadonlyArray<MultipleModelTarget>;
    readonly fresh: boolean;
    readonly routeKey: string;
  };
  readonly draftBeforeSend: ComposerThreadDraftState | null;
  readonly rawMessageText: string;
  readonly outgoingMessageText: string;
  readonly title: string;
  readonly attachments: ReadonlyArray<ComposerImageAttachment | ComposerFileAttachment>;
  readonly files: ReadonlyArray<ComposerFileAttachment>;
  readonly queuedAttachmentCount: number;
  readonly threadContexts: ReadonlyArray<ThreadContextRecord>;
  readonly buildOutgoingMessageContext: (
    attachmentIds: ReadonlyArray<string>,
    threadContextsOverride?: ReadonlyArray<ThreadContextRecord | UnknownContextRecord>,
  ) => ReturnType<typeof buildMessageContext>;
  readonly selectedModelSelection: ModelSelection;
  readonly selectedProviderDriverKind: ProviderDriverKind;
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
  readonly envMode: DraftThreadEnvMode;
  readonly startFromOrigin: boolean;
  readonly sandboxBranch: string | null;
  readonly composerClearOnSuccess: () => void;
  readonly restoreDraft: () => void;
}

export interface SandboxWakeSendPayload {
  readonly threadId: ThreadId;
  readonly rawMessageText: string;
  readonly outgoingMessageText: string;
  readonly title: string;
  readonly attachments: ReadonlyArray<ComposerImageAttachment | ComposerFileAttachment>;
  readonly files: ReadonlyArray<ComposerFileAttachment>;
  readonly queuedAttachmentCount: number;
  readonly threadContexts: ReadonlyArray<ThreadContextRecord>;
  readonly buildOutgoingMessageContext: (
    attachmentIds: ReadonlyArray<string>,
    threadContextsOverride?: ReadonlyArray<ThreadContextRecord | UnknownContextRecord>,
  ) => ReturnType<typeof buildMessageContext>;
  readonly selectedModelSelection: ModelSelection;
  readonly selectedProviderDriverKind: ProviderDriverKind;
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
  readonly dispatchMode: "auto" | "queue";
  readonly composerClearOnSuccess: () => void;
  readonly restoreDraft: () => void;
}

export interface SandboxDispatchEntry {
  controller: AbortController | null;
  inFlight: boolean;
  launchInFlight: boolean;
  queuedPayload: SandboxComposerSendPayload | null;
  queuedWakePayload: SandboxWakeSendPayload | null;
  readonly preparedByName: Map<string, PreparedSandboxWorkspace>;
  liveNavigate:
    | ((
        opts:
          | { to: "/draft/$draftId"; params: { draftId: DraftId } }
          | {
              to: "/$environmentId/$threadId";
              params: { environmentId: EnvironmentId; threadId: ThreadId };
              replace?: boolean;
            },
      ) => Promise<void>)
    | null;
  isActiveOwner: () => boolean;
  ownerRegistrationToken: symbol | null;
}

const EMPTY_DISPATCH_STATES: ReadonlyMap<string, SandboxDispatchState> = new Map();

const sandboxDispatchStatesAtom = Atom.make<ReadonlyMap<string, SandboxDispatchState>>(
  EMPTY_DISPATCH_STATES,
).pipe(Atom.keepAlive, Atom.withLabel("sandbox:dispatch-states"));

const dispatchEntriesByOwnerKey = new Map<string, SandboxDispatchEntry>();

export function isSandboxDispatchBusy(phase: SandboxDispatchPhase): boolean {
  return (
    phase === "ensuring" ||
    phase === "connecting" ||
    phase === "opening_project" ||
    phase === "waiting_auth" ||
    phase === "dispatching"
  );
}

export function isSandboxDispatchActive(state: SandboxDispatchState | undefined): boolean {
  return state !== undefined && (isSandboxDispatchBusy(state.phase) || state.phase === "error");
}

export function hasActiveSandboxDispatch(ownerKey: string): boolean {
  return isSandboxDispatchActive(readSandboxDispatchState(ownerKey));
}

export function canQueueSandboxPrompt(state: SandboxDispatchState): boolean {
  return (
    isSandboxDispatchBusy(state.phase) &&
    state.phase !== "dispatching" &&
    state.phase !== "waiting_auth" &&
    !state.hasQueuedPrompt
  );
}

export function getSandboxDispatchEntry(ownerKey: string): SandboxDispatchEntry {
  let entry = dispatchEntriesByOwnerKey.get(ownerKey);
  if (!entry) {
    entry = {
      controller: null,
      inFlight: false,
      launchInFlight: false,
      queuedPayload: null,
      queuedWakePayload: null,
      preparedByName: new Map(),
      liveNavigate: null,
      isActiveOwner: () => false,
      ownerRegistrationToken: null,
    };
    dispatchEntriesByOwnerKey.set(ownerKey, entry);
  }
  return entry;
}

export function registerSandboxDispatchOwner(
  ownerKey: string,
  owner: {
    readonly liveNavigate: NonNullable<SandboxDispatchEntry["liveNavigate"]>;
    readonly isActiveOwner: () => boolean;
  },
): () => void {
  const entry = getSandboxDispatchEntry(ownerKey);
  const token = Symbol(ownerKey);
  entry.liveNavigate = owner.liveNavigate;
  entry.isActiveOwner = owner.isActiveOwner;
  entry.ownerRegistrationToken = token;
  return () => {
    if (entry.ownerRegistrationToken === token) {
      entry.isActiveOwner = () => false;
      entry.ownerRegistrationToken = null;
    }
  };
}

export function readSandboxDispatchState(ownerKey: string): SandboxDispatchState {
  const states = appAtomRegistry.get(sandboxDispatchStatesAtom);
  return states instanceof Map
    ? (states.get(ownerKey) ?? IDLE_SANDBOX_DISPATCH_STATE)
    : IDLE_SANDBOX_DISPATCH_STATE;
}

export function updateSandboxDispatchState(
  ownerKey: string,
  updater: SandboxDispatchState | ((previous: SandboxDispatchState) => SandboxDispatchState),
): void {
  const currentMap = appAtomRegistry.get(sandboxDispatchStatesAtom);
  const previous = currentMap.get(ownerKey) ?? IDLE_SANDBOX_DISPATCH_STATE;
  const nextState = typeof updater === "function" ? updater(previous) : updater;
  if (nextState === previous) return;

  const nextMap = new Map(currentMap);
  if (nextState === IDLE_SANDBOX_DISPATCH_STATE || nextState.phase === "idle") {
    nextMap.delete(ownerKey);
  } else {
    nextMap.set(ownerKey, nextState);
  }
  appAtomRegistry.set(sandboxDispatchStatesAtom, nextMap);
}

export function useSandboxDispatchState(ownerKey: string): SandboxDispatchState {
  return useAtomValue(
    sandboxDispatchStatesAtom,
    (states) => states.get(ownerKey) ?? IDLE_SANDBOX_DISPATCH_STATE,
  );
}

export function useActiveSandboxDispatches(): ReadonlyMap<string, SandboxDispatchState> {
  return useAtomValue(sandboxDispatchStatesAtom);
}

export function abortSandboxDispatch(ownerKey: string): void {
  const entry = dispatchEntriesByOwnerKey.get(ownerKey);
  if (entry) {
    const controller = entry.controller;
    entry.controller = null;
    entry.inFlight = false;
    entry.launchInFlight = false;
    entry.queuedPayload = null;
    entry.queuedWakePayload = null;
    controller?.abort();
  }
  updateSandboxDispatchState(ownerKey, IDLE_SANDBOX_DISPATCH_STATE);
}
