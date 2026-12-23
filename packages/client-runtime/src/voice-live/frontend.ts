import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type {
  VoiceBridgeSessionEvent,
  VoiceBridgeSnapshot,
  VoiceFrontendKind,
  VoiceLiveCloseSessionInput,
  VoiceLiveCloseSessionResult,
  VoiceLiveExecuteToolInput,
  VoiceLiveExecuteToolResult,
  VoiceLiveSessionId,
  VoiceLiveStartSessionInput,
  VoiceLiveStartSessionResult,
  VoiceSpokenUpdate,
} from "@t3tools/contracts/voiceBridge";

export type VoiceLiveFrontendState =
  | "idle"
  | "connecting"
  | "live"
  | "closing"
  | "closed"
  | "error";

export interface VoiceLiveMediaTrack {
  readonly kind: string;
  enabled: boolean;
  stop(): void;
}

export interface VoiceLiveSessionDescription {
  readonly type: string;
  readonly sdp: string;
}

export interface VoiceLiveRtcDataChannel {
  send(data: string): void;
  close(): void;
  onopen: (() => void) | null;
  onmessage: ((event: { readonly data: unknown }) => void) | null;
  onclose: (() => void) | null;
  onerror: ((event: { readonly message?: string }) => void) | null;
}

export interface VoiceLiveRtcPeerConnection {
  createDataChannel(label: string): VoiceLiveRtcDataChannel;
  createOffer(): Promise<VoiceLiveSessionDescription>;
  setLocalDescription(description: VoiceLiveSessionDescription): Promise<void>;
  setRemoteDescription(description: VoiceLiveSessionDescription): Promise<void>;
  addTrack(track: VoiceLiveMediaTrack): void;
  close(): void;
  readonly connectionState: string;
  ontrack:
    | ((event: {
        readonly track: VoiceLiveMediaTrack;
        readonly streams: ReadonlyArray<unknown>;
      }) => void)
    | null;
  onconnectionstatechange: (() => void) | null;
}

export interface VoiceLiveBridgeTransport {
  readonly startSession: (
    input: VoiceLiveStartSessionInput,
  ) => Promise<VoiceLiveStartSessionResult>;
  readonly executeTool: (input: VoiceLiveExecuteToolInput) => Promise<VoiceLiveExecuteToolResult>;
  readonly closeSession: (
    input: VoiceLiveCloseSessionInput,
  ) => Promise<VoiceLiveCloseSessionResult>;
}

export type VoiceLiveFrontendEvent =
  | { readonly type: "state"; readonly state: VoiceLiveFrontendState }
  | {
      readonly type: "transcript";
      readonly speaker: "user" | "assistant";
      readonly text: string;
      readonly isNew: boolean;
    }
  | { readonly type: "tool_started"; readonly callId: string; readonly name: string }
  | {
      readonly type: "tool_finished";
      readonly callId: string;
      readonly name: string;
      readonly snapshot: VoiceBridgeSnapshot;
    }
  | {
      readonly type: "handback";
      readonly update: VoiceSpokenUpdate;
      readonly snapshot: VoiceBridgeSnapshot;
    }
  | { readonly type: "snapshot"; readonly snapshot: VoiceBridgeSnapshot }
  | { readonly type: "remote_track"; readonly track: VoiceLiveMediaTrack }
  | { readonly type: "error"; readonly message: string };

/**
 * Client-side front-end agnostic voice session interface. GPT-Live implements this over WebRTC;
 * future front ends (Codex realtime, local cascade) can implement the exact same surface.
 */
export interface VoiceLiveFrontend {
  readonly kind: VoiceFrontendKind;
  start(options?: {
    readonly activeProjectId?: ProjectId | null;
    readonly voice?: string;
    readonly liveModel?: string;
    readonly backendModel?: string;
  }): Promise<{
    readonly sessionId: VoiceLiveSessionId;
    readonly snapshot: VoiceBridgeSnapshot;
  }>;
  close(reason?: string): Promise<void>;
  setMuted(muted: boolean): void;
  handleBridgeEvent(event: VoiceBridgeSessionEvent): void;
  onEvent(listener: (event: VoiceLiveFrontendEvent) => void): () => void;
}
