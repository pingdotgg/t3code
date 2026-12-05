import { Android, iOS, type HybridObject } from "nitro-core";

export * from "#nitro/T3WebSocket";

/** A socket native opened before JavaScript loaded, as it stood when JavaScript took it over. */
export interface EarlySocketState {
  readonly opened: boolean;
  /** The requests native already sent on the socket. Their replies arrive as messages. */
  readonly sentBootstrapFrames: string[];
}

/**
 * Native WebSocket supporting custom HTTP handshake headers (e.g. Authorization: Bearer).
 * Constructing one takes over the socket native opened at launch for the same address and
 * authorization, when there is one.
 */
@iOS({ language: "swift", implementation: { className: "HybridT3WebSocket" } })
@Android({ language: "kotlin", implementation: { className: "HybridT3WebSocket" } })
export declare class T3WebSocket extends HybridObject {
  public constructor(url: string, headers: Record<string, string>);

  /** Set when this socket was opened at launch, before JavaScript. */
  earlyState(): EarlySocketState | undefined;
  /** The HTTP status of an upgrade the host refused, once the socket failed to open. */
  upgradeStatus(): number | undefined;
  send(data: string | ArrayBuffer): Promise<void>;
  close(): void;
  setOnOpened(listener: (() => void) | undefined): void;
  setOnMessage(listener: ((data: string | ArrayBuffer) => void) | undefined): void;
  setOnError(listener: ((message: string) => void) | undefined): void;
  setOnClosed(listener: (() => void) | undefined): void;
}
