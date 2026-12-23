import type { AuthSessionId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type {
  VoiceBridgeError,
  VoiceBridgeSessionEvent,
  VoiceBridgeSnapshot,
  VoiceBridgeToolName,
  VoiceFrontendKind,
  VoiceLiveSessionId,
} from "@t3tools/contracts/voiceBridge";
import type * as Effect from "effect/Effect";
import type * as Stream from "effect/Stream";

export interface VoiceBridgeToolDefinition {
  readonly type: "function";
  readonly name: VoiceBridgeToolName;
  readonly description: string;
  readonly parameters: Readonly<Record<string, unknown>>;
  readonly strict: true;
}

export interface VoiceBridgePromptContext {
  readonly liveInstructions: string;
  readonly backendInstructions: string;
  readonly snapshotText: string;
  readonly tools: ReadonlyArray<VoiceBridgeToolDefinition>;
}

export interface VoiceBridgeToolCall {
  readonly callId: string;
  readonly name: string;
  readonly argumentsJson: string;
}

export interface VoiceBridgeToolExecution {
  readonly callId: string;
  readonly outputJson: string;
  readonly snapshot: VoiceBridgeSnapshot;
}

/**
 * Front-end agnostic bridge port. Any voice front end (GPT-Live, Codex app-server realtime,
 * local STT+LLM+TTS cascade) interacts with T3 Code solely through this contract.
 */
export interface VoiceBridgePort {
  readonly toolDefinitions: ReadonlyArray<VoiceBridgeToolDefinition>;
  readonly buildPromptContext: (snapshot: VoiceBridgeSnapshot) => VoiceBridgePromptContext;
  readonly previewSnapshot: (
    activeProjectId?: ProjectId | null,
  ) => Effect.Effect<VoiceBridgeSnapshot, VoiceBridgeError>;
  readonly openSession: (input: {
    readonly sessionId: VoiceLiveSessionId;
    readonly ownerSessionId: AuthSessionId;
    readonly frontendKind: VoiceFrontendKind;
    readonly activeProjectId?: ProjectId | null;
  }) => Effect.Effect<VoiceBridgeSnapshot, VoiceBridgeError>;
  readonly executeTool: (
    sessionId: VoiceLiveSessionId,
    ownerSessionId: AuthSessionId,
    call: VoiceBridgeToolCall,
  ) => Effect.Effect<VoiceBridgeToolExecution, VoiceBridgeError>;
  readonly streamEvents: (
    sessionId: VoiceLiveSessionId,
    ownerSessionId: AuthSessionId,
  ) => Stream.Stream<VoiceBridgeSessionEvent, VoiceBridgeError>;
  readonly closeSession: (
    sessionId: VoiceLiveSessionId,
    ownerSessionId: AuthSessionId,
    reason?: string,
  ) => Effect.Effect<{ readonly closed: boolean }, VoiceBridgeError>;
}

/**
 * Pluggable front-end adapter contract. New front ends implement this against `VoiceBridge`
 * without duplicating orchestration logic, target resolution, confirmation gates, or hand-backs.
 */
export interface VoiceFrontendAdapter<TStartInput, TStartResult> {
  readonly kind: VoiceFrontendKind;
  readonly startSession: (
    input: TStartInput,
    ownerSessionId: AuthSessionId,
  ) => Effect.Effect<TStartResult, VoiceBridgeError>;
  readonly closeSession: (
    sessionId: VoiceLiveSessionId,
    ownerSessionId: AuthSessionId,
    reason?: string,
  ) => Effect.Effect<{ readonly closed: boolean }, VoiceBridgeError>;
}
