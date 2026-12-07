import type {
  LanGroupCommand,
  LanGroupCommandResult,
  LanGroupCreateInput,
  LanGroupId,
  LanGroupJoinInput,
  LanGroupListResult,
  LanGroupPersonalAiAnswerInput,
  LanGroupPersonalAiDecideInput,
  LanGroupPersonalAiSettings,
  LanGroupPersonalAiState,
  LanGroupRef,
  LanGroupStreamItem,
} from "@t3tools/contracts";

/**
 * What every LAN group screen talks to: `rpc` (desktop, via its own T3 server), `browser` (the
 * group port's page) and `fake` (prototype data). Owned by the contract; add optional members
 * only if a line must.
 */
export type Unsubscribe = () => void;

export interface LanGroupClient {
  readonly kind: "rpc" | "browser" | "fake";
  subscribeList(
    onValue: (value: LanGroupListResult) => void,
    onError?: (error: unknown) => void,
  ): Unsubscribe;
  /** A snapshot first, then events; resubscribes and resnapshots on its own after a drop. */
  subscribeGroup(
    groupId: LanGroupId,
    onItem: (item: LanGroupStreamItem) => void,
    onError?: (error: unknown) => void,
  ): Unsubscribe;
  /** `requestId`: the id of an earlier try, so a retry is not done twice; a new one by default. */
  command(
    groupId: LanGroupId,
    command: LanGroupCommand,
    requestId?: string,
  ): Promise<LanGroupCommandResult>;
  create(input: LanGroupCreateInput): Promise<LanGroupRef>;
  join(input: LanGroupJoinInput): Promise<LanGroupRef>;
  leave(groupId: LanGroupId): Promise<void>;
  /** Not on the browser page: a browser member runs no AI. */
  subscribePersonalAi(
    onValue: (state: LanGroupPersonalAiState) => void,
    onError?: (error: unknown) => void,
  ): Unsubscribe;
  updatePersonalAi(settings: LanGroupPersonalAiSettings): Promise<LanGroupPersonalAiState>;
  decidePersonalAi(input: LanGroupPersonalAiDecideInput): Promise<void>;
  /** The AI's owner settles what their own AI waits on, on this machine. */
  answerPersonalAi(input: LanGroupPersonalAiAnswerInput): Promise<void>;
  /** Only the fake client: where a file uploaded to it is shown from; null for any other file. */
  fileUrl?(attachmentId: string): string | null;
}

/** An id for one command; the host answers a repeated id with the first result. */
export function newLanGroupRequestId(): string {
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}
