import type { BrowserApi } from "../shared/browserApi.ts";
import {
  SUPPORTED_OPERATIONS,
  type BridgeContainer,
  type BridgeErrorMessage,
  type BridgeRequest,
  type BridgeTabEvent,
  type ClientMessage,
  type ServerMessage,
  type SupportedOperation,
  type ViewerStateMessage,
} from "../shared/protocol.ts";
import { asRecord, randomId } from "../shared/values.ts";
import { BridgeOperationError, interruptedError, type PolicyGate } from "./policyGate.ts";

export type BridgeStatus = "disconnected" | "pairing" | "connecting" | "connected" | "revoked";

export interface BridgeRequestContext {
  readonly url?: string | undefined;
  readonly containerId?: string | undefined;
  readonly currentUrl?: string | null | undefined;
}

export interface SocketMessageEvent {
  readonly data: unknown;
}

export interface SocketCloseEvent {
  readonly code?: number;
  readonly reason?: string;
}

export interface BridgeSocket {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "open" | "error", listener: () => void): void;
  addEventListener(type: "message", listener: (event: SocketMessageEvent) => void): void;
  addEventListener(type: "close", listener: (event: SocketCloseEvent) => void): void;
}

export type BridgeSocketConstructor = new (url: string) => BridgeSocket;

export interface BridgeClientOptions {
  readonly api: BrowserApi;
  readonly policy: PolicyGate;
  readonly supportedOperations: ReadonlySet<string>;
  readonly dispatch: (request: BridgeRequest) => Promise<unknown>;
  readonly requestContext: (
    request: BridgeRequest,
  ) => BridgeRequestContext | Promise<BridgeRequestContext>;
  readonly containers: () => Promise<BridgeContainer[]>;
  readonly onViewerState: (message: ViewerStateMessage) => void;
  readonly onStatus?: (status: BridgeStatus, detail?: string) => void;
  readonly onDisconnect?: () => void;
  readonly fetchImpl?: typeof fetch;
  readonly WebSocketImpl?: BridgeSocketConstructor;
}

export interface Credentials {
  readonly serverUrl: string;
  readonly accessToken: string;
}

const CREDENTIALS_KEY = "t3.bridge.credentials";
const BRIDGE_ID_KEY = "t3.bridge.bridgeId";
const CONNECT_SCOPE = "browser-bridge:connect";
const OPEN_READY_STATE = 1;
const RECONNECT_BASE_MS = 1_000;
const RECONNECT_MAX_MS = 30_000;

class RevokedError extends Error {}

const defaultFetch: typeof fetch = (input, init) => globalThis.fetch(input, init);

const normalizeServerUrl = (value: string): string => {
  const trimmed = value.trim();
  const withProtocol = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  const url = new URL(withProtocol);
  if (url.protocol === "ws:") url.protocol = "http:";
  if (url.protocol === "wss:") url.protocol = "https:";
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new BridgeOperationError(
      "PreviewAutomationExecutionError",
      "The T3 server URL must be http(s).",
    );
  }
  url.pathname = url.pathname.replace(/\/+$/, "");
  url.search = "";
  url.hash = "";
  return url.toString().replace(/\/$/, "");
};

const bridgeSocketUrl = (serverUrl: string, ticket: string): string => {
  const url = new URL(serverUrl);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  const base = url.pathname.replace(/\/+$/, "");
  url.pathname = `${base}/api/browser-bridge/ws`;
  url.search = `?wsTicket=${encodeURIComponent(ticket)}`;
  return url.toString();
};

const isSupportedOperation = (value: string): value is SupportedOperation =>
  (SUPPORTED_OPERATIONS as readonly string[]).includes(value);

const isAuthFailure = (response: Response): boolean =>
  response.status === 401 || response.status === 403;

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const errorOf = (error: unknown): BridgeErrorMessage => {
  if (error instanceof BridgeOperationError) {
    return {
      _tag: error.tag,
      message: error.message,
      ...(error.detail === undefined ? {} : { detail: error.detail }),
    };
  }
  return { _tag: "PreviewAutomationExecutionError", message: errorMessage(error) };
};

const parseJson = (value: unknown): unknown => {
  if (typeof value !== "string") return undefined;
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
};

export class BridgeClient {
  private status: BridgeStatus = "disconnected";
  private socket: BridgeSocket | null = null;
  private socketGeneration = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private reconnectAttempt = 0;
  private connecting = false;
  private userClosed = true;
  private readonly pending = new Map<string, string>();
  private epoch = 0;
  private credentials: Credentials | null = null;
  private readonly options: BridgeClientOptions;
  private readonly fetchImpl: typeof fetch;
  private readonly WebSocketImpl: BridgeSocketConstructor;

  constructor(options: BridgeClientOptions) {
    this.options = options;
    this.fetchImpl = options.fetchImpl ?? defaultFetch;
    const socketCtor =
      options.WebSocketImpl ??
      (globalThis.WebSocket as unknown as BridgeSocketConstructor | undefined);
    if (socketCtor === undefined) {
      throw new Error("WebSocket is not available in this extension host.");
    }
    this.WebSocketImpl = socketCtor;
  }

  get state(): BridgeStatus {
    return this.status;
  }

  get pairedServerUrl(): string | null {
    return this.credentials?.serverUrl ?? null;
  }

  async loadCredentials(): Promise<Credentials | null> {
    const stored = await this.options.api.storage.local.get([CREDENTIALS_KEY]);
    const record = asRecord(stored[CREDENTIALS_KEY]);
    const serverUrl = record?.serverUrl;
    const accessToken = record?.accessToken;
    if (typeof serverUrl !== "string" || typeof accessToken !== "string") {
      this.credentials = null;
      return null;
    }
    this.credentials = { serverUrl, accessToken };
    return this.credentials;
  }

  async pair(serverUrl: string, pairingCode: string): Promise<void> {
    this.userClosed = false;
    this.setStatus("pairing");
    try {
      const base = normalizeServerUrl(serverUrl);
      const accessToken = await this.exchangePairingCode(base, pairingCode.trim());
      this.credentials = { serverUrl: base, accessToken };
      await this.options.api.storage.local.set({ [CREDENTIALS_KEY]: this.credentials });
      this.reconnectAttempt = 0;
      this.setStatus("connecting");
      await this.attemptConnect();
    } catch (error) {
      if (error instanceof RevokedError) {
        await this.clearCredentials();
        this.setStatus("revoked", error.message);
      } else {
        this.setStatus("disconnected", errorMessage(error));
      }
      throw error;
    }
  }

  async connect(): Promise<void> {
    this.userClosed = false;
    this.reconnectAttempt = 0;
    await this.attemptConnect();
  }

  async disconnect(): Promise<void> {
    this.userClosed = true;
    this.clearReconnect();
    this.disposeSocket();
    await this.clearCredentials();
    this.setStatus("disconnected");
    this.options.onDisconnect?.();
  }

  send(message: ClientMessage): void {
    this.sendRaw(JSON.stringify(message));
  }

  sendTabEvent(event: Omit<BridgeTabEvent, "type">): void {
    this.send({ type: "bridge.tabEvent", ...event });
  }

  async sendContainersChanged(): Promise<void> {
    try {
      const containers = await this.options.containers();
      this.send({ type: "bridge.containersChanged", containers });
    } catch {
      // Keep the server's current profiles rather than replacing them with a failed query.
    }
  }

  /** The kill switch aborts requests already on the wire, not just later ones. */
  abortPending(reason: string): void {
    this.epoch += 1;
    for (const requestId of this.pending.keys()) {
      this.respondError(requestId, interruptedError(reason));
    }
    this.pending.clear();
  }

  private setStatus(status: BridgeStatus, detail?: string): void {
    if (this.status === status && detail === undefined) return;
    this.status = status;
    this.options.onStatus?.(status, detail);
  }

  private async exchangePairingCode(serverUrl: string, pairingCode: string): Promise<string> {
    const body = new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
      subject_token: pairingCode,
      subject_token_type: "urn:t3:params:oauth:token-type:environment-bootstrap",
      requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
      scope: CONNECT_SCOPE,
      client_label: "Zen Browser",
      client_device_type: "desktop",
    });
    const response = await this.fetchImpl(`${serverUrl}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: body.toString(),
    });
    if (isAuthFailure(response)) {
      throw new RevokedError(
        "The pairing code was rejected. Create a new browser-bridge:connect code.",
      );
    }
    if (!response.ok) {
      throw new BridgeOperationError(
        "PreviewAutomationExecutionError",
        `The T3 server refused pairing (${response.status}).`,
      );
    }
    const payload = asRecord(await response.json().catch(() => undefined));
    const token = payload?.access_token;
    if (typeof token !== "string" || token.length === 0) {
      throw new BridgeOperationError(
        "PreviewAutomationExecutionError",
        "The T3 server returned no access token.",
      );
    }
    return token;
  }

  private async attemptConnect(): Promise<void> {
    if (this.connecting || this.status === "connected" || this.status === "revoked") return;
    this.connecting = true;
    try {
      const credentials = this.credentials ?? (await this.loadCredentials());
      if (credentials === null) {
        this.setStatus("disconnected", "Pair with a T3 server first.");
        return;
      }
      this.setStatus("connecting");
      const ticket = await this.mintTicket(credentials);
      this.openSocket(bridgeSocketUrl(credentials.serverUrl, ticket));
    } catch (error) {
      if (error instanceof RevokedError) {
        await this.clearCredentials();
        this.setStatus("revoked", error.message);
        return;
      }
      this.scheduleReconnect(errorMessage(error));
    } finally {
      this.connecting = false;
    }
  }

  private async mintTicket(credentials: Credentials): Promise<string> {
    const response = await this.fetchImpl(
      `${credentials.serverUrl}/api/auth/websocket-ticket/media`,
      {
        method: "POST",
        headers: { authorization: `Bearer ${credentials.accessToken}` },
      },
    );
    if (isAuthFailure(response)) {
      throw new RevokedError("This browser bridge session was revoked. Pair the extension again.");
    }
    if (!response.ok) {
      throw new BridgeOperationError(
        "PreviewAutomationExecutionError",
        `The T3 server refused a socket ticket (${response.status}).`,
      );
    }
    const payload = asRecord(await response.json().catch(() => undefined));
    const ticket = payload?.ticket;
    if (typeof ticket !== "string" || ticket.length === 0) {
      throw new BridgeOperationError(
        "PreviewAutomationExecutionError",
        "The T3 server returned no WebSocket ticket.",
      );
    }
    return ticket;
  }

  private openSocket(url: string): void {
    this.disposeSocket();
    const generation = this.socketGeneration + 1;
    this.socketGeneration = generation;
    const socket = new this.WebSocketImpl(url);
    this.socket = socket;
    socket.addEventListener("open", () => {
      if (this.socketGeneration !== generation) return;
      void this.sendHello();
    });
    socket.addEventListener("message", (event) => {
      if (this.socketGeneration !== generation) return;
      this.handleMessage(event.data);
    });
    socket.addEventListener("close", () => {
      if (this.socketGeneration !== generation) return;
      this.socket = null;
      this.options.onDisconnect?.();
      if (this.userClosed || this.status === "revoked") return;
      this.scheduleReconnect("The browser bridge socket closed.");
    });
    socket.addEventListener("error", () => undefined);
  }

  private async sendHello(): Promise<void> {
    const generation = this.socketGeneration;
    const bridgeId = await this.bridgeId();
    const containers = await this.options.containers().catch(() => []);
    const browserVersion = await this.browserVersion();
    if (generation !== this.socketGeneration) return;
    this.send({
      type: "bridge.hello",
      bridgeId,
      browserName: "Zen Browser",
      ...(browserVersion === undefined ? {} : { browserVersion }),
      ...(typeof navigator === "undefined" || navigator.platform.length === 0
        ? {}
        : { platform: navigator.platform }),
      supportedOperations: [...this.options.supportedOperations].filter(isSupportedOperation),
      containers,
    });
  }

  private async bridgeId(): Promise<string> {
    const stored = await this.options.api.storage.local.get([BRIDGE_ID_KEY]);
    const existing = stored[BRIDGE_ID_KEY];
    if (typeof existing === "string" && existing.length > 0) return existing;
    const created = randomId();
    await this.options.api.storage.local.set({ [BRIDGE_ID_KEY]: created });
    return created;
  }

  private async browserVersion(): Promise<string | undefined> {
    const getBrowserInfo = this.options.api.runtime.getBrowserInfo;
    if (getBrowserInfo !== undefined) {
      const info = await getBrowserInfo.call(this.options.api.runtime).catch(() => undefined);
      if (info !== undefined && info.version.length > 0) return info.version;
    }
    if (typeof navigator === "undefined") return undefined;
    return /Firefox\/([\d.]+)/.exec(navigator.userAgent)?.[1];
  }

  private handleMessage(raw: unknown): void {
    const message = parseJson(raw) as ServerMessage | undefined;
    if (message === undefined || typeof message !== "object" || message === null) return;
    switch (message.type) {
      case "bridge.welcome":
        this.reconnectAttempt = 0;
        this.setStatus("connected");
        return;
      case "bridge.ping":
        this.send({ type: "bridge.pong" });
        return;
      case "bridge.request":
        void this.handleRequest(message);
        return;
      case "bridge.viewerState":
        this.options.onViewerState(message);
        return;
      case "bridge.turn":
        return;
      default:
        return;
    }
  }

  private async handleRequest(request: BridgeRequest): Promise<void> {
    const epoch = this.epoch;
    if (!this.options.supportedOperations.has(request.operation)) {
      this.respondError(
        request.requestId,
        new BridgeOperationError(
          "PreviewAutomationUnsupportedClientError",
          `The Zen browser bridge does not support ${request.operation}. Use preview_handoff or a server tab.`,
          { operation: request.operation },
        ),
      );
      return;
    }
    this.pending.set(request.requestId, request.operation);
    try {
      const context = await this.options.requestContext(request);
      this.options.policy.checkRequest({
        operation: request.operation,
        ...(context.url === undefined ? {} : { url: context.url }),
        ...(context.containerId === undefined ? {} : { containerId: context.containerId }),
        ...(context.currentUrl === undefined ? {} : { currentUrl: context.currentUrl }),
      });
      const result = await this.options.dispatch(request);
      if (epoch !== this.epoch) return;
      this.respondOk(request.requestId, result);
    } catch (error) {
      if (epoch !== this.epoch) return;
      this.respondError(request.requestId, error);
    }
  }

  private respondOk(requestId: string, result: unknown): void {
    this.pending.delete(requestId);
    this.send({
      type: "bridge.response",
      requestId,
      ok: true,
      result: result ?? null,
    });
  }

  private respondError(requestId: string, error: unknown): void {
    this.pending.delete(requestId);
    this.send({
      type: "bridge.response",
      requestId,
      ok: false,
      error: errorOf(error),
    });
  }

  private scheduleReconnect(detail?: string): void {
    if (this.userClosed || this.status === "revoked" || this.reconnectTimer !== undefined) return;
    this.reconnectAttempt += 1;
    const delay = Math.min(
      RECONNECT_MAX_MS,
      RECONNECT_BASE_MS * 2 ** Math.max(0, this.reconnectAttempt - 1),
    );
    this.setStatus("connecting", detail);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      void this.attemptConnect();
    }, delay);
  }

  private clearReconnect(): void {
    if (this.reconnectTimer !== undefined) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
  }

  private disposeSocket(): void {
    const socket = this.socket;
    this.socket = null;
    this.socketGeneration += 1;
    if (socket === null) return;
    try {
      socket.close(1000, "disconnected");
    } catch {
      // Already closing.
    }
  }

  private sendRaw(payload: string): void {
    const socket = this.socket;
    if (socket === null || socket.readyState !== OPEN_READY_STATE) return;
    try {
      socket.send(payload);
    } catch {
      // A close raced the send; the close handler owns reconnection.
    }
  }

  private async clearCredentials(): Promise<void> {
    this.credentials = null;
    await this.options.api.storage.local.remove(CREDENTIALS_KEY).catch(() => undefined);
  }
}
