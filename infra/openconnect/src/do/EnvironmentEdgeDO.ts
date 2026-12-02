import {
  decodeEdgeMuxFrame,
  decodeJsonPayload,
  decompressPayload,
  EDGE_MUX_MAX_AGGREGATE_BUFFER_BYTES,
  EDGE_MUX_MAX_CHUNK_BYTES,
  EDGE_MUX_VERSION,
  type EdgeMuxFrame,
  EdgeMuxFlags,
  EdgeMuxFrameType,
  encodeEdgeMuxFrame,
  encodeJsonPayload,
  unpackBatchPayloads,
} from "@t3tools/shared/edgeMux";

import { sha256Hex, timingSafeEqual } from "../crypto.ts";
import type { OpenConnectEnv } from "../types.ts";
import type { VaultSqlStorage } from "./UserVaultDO.ts";

export interface EdgeSocketAttachment {
  readonly role: "uplink" | "client_rpc" | "client_preview" | "client_guest";
  readonly channelId: number;
  readonly sessionId: string;
  readonly protocolVersion: "v1" | "v2";
  readonly authenticated: boolean;
  readonly uplinkGeneration?: number;
  readonly endpointKey?: string;
}

interface PendingHttpStream {
  readonly channelId: number;
  readonly endpointKey?: string;
  readonly uplink: WebSocket;
  requestReader: ReadableStreamDefaultReader<Uint8Array> | null;
  headReceived: boolean;
  resolveHead: (meta: {
    readonly status: number;
    readonly headers: Readonly<Record<string, string>>;
  }) => void;
  rejectHead: (error: Error) => void;
  controller: ReadableStreamDefaultController<Uint8Array> | null;
  readonly queuedChunks: Array<Uint8Array>;
  bufferedBytes: number;
  pullPending: boolean;
  eof: boolean;
  closed: boolean;
}

const CLIENT_RPC_ALLOWED_FRAMES = new Set<number>([
  EdgeMuxFrameType.RPC_DATA,
  EdgeMuxFrameType.E2EE_INIT,
  EdgeMuxFrameType.E2EE_ACK,
]);
const CLIENT_PREVIEW_ALLOWED_FRAMES = new Set<number>([EdgeMuxFrameType.TCP_DATA]);
const CLIENT_GUEST_ALLOWED_FRAMES = new Set<number>();
const v1Utf8Decoder = new TextDecoder("utf-8", { fatal: true });

const HTTP_HEAD_TIMEOUT_MS = 15_000;
const MAX_PENDING_HTTP_STREAMS = 256;
const HOOK_MAX_HELD_ROWS = 200;
const HOOK_RETRY_BASE_MS = 30_000;
const HOOK_RETRY_MAX_MS = 15 * 60_000;
const HOOK_TTL_MS = 24 * 60 * 60_000;

export interface EdgeStateLike {
  readonly storage: {
    readonly sql: VaultSqlStorage;
    getAlarm(): Promise<number | null>;
    setAlarm(scheduledTime: number): Promise<void>;
    deleteAlarm(): Promise<void>;
  };
  acceptWebSocket(ws: WebSocket, tags?: string[]): void;
  getWebSockets(tag?: string): WebSocket[];
  setWebSocketAutoResponse?(pair: WebSocketRequestResponsePair): void;
}

/**
 * Per-environment SQLite + Hibernatable WS Durable Object: routes blind-E2EE `/ws`, preview TCP,
 * bounded HTTP-over-WS, hibernatable Guest WS, and embedded offline `HookInbox` with `$0` idle GB-s.
 */
export class EnvironmentEdgeCore {
  private readonly state: EdgeStateLike;
  private readonly sql: VaultSqlStorage;
  private nextChannelId = 1;
  private aggregateBufferedBytes = 0;
  private cachedUplinkGeneration: number | null = null;
  private readonly pendingHttp = new Map<number, PendingHttpStream>();
  private readonly v1ChannelChains = new Map<number, Promise<void>>();

  constructor(state: EdgeStateLike) {
    this.state = state;
    this.sql = state.storage.sql;
    this.migrate();
    // Auto-response handles `"ping"` -> `"pong"` at the Cloudflare edge without waking JS ($0 req / $0 GB-s).
    if (
      typeof this.state.setWebSocketAutoResponse === "function" &&
      typeof WebSocketRequestResponsePair !== "undefined"
    ) {
      this.state.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    }
  }

  private migrate(): void {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS env_credentials (
        credential_hash TEXT PRIMARY KEY,
        environment_id TEXT NOT NULL,
        environment_public_key TEXT NOT NULL,
        revoked_at TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS linked_accounts (
        user_id TEXT NOT NULL,
        environment_public_key TEXT NOT NULL,
        endpoint_key TEXT NOT NULL,
        hold_webhooks_while_offline INTEGER NOT NULL DEFAULT 0,
        revoked_at TEXT,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (user_id, environment_public_key)
      );

      CREATE TABLE IF NOT EXISTS link_revisions (
        user_id TEXT PRIMARY KEY,
        revision INTEGER NOT NULL,
        revoked INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS presence_state (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        status TEXT NOT NULL,
        descriptor_json TEXT,
        lan_hints_json TEXT NOT NULL DEFAULT '[]',
        e2ee_supported INTEGER NOT NULL DEFAULT 0,
        uplink_generation INTEGER NOT NULL DEFAULT 0,
        checked_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS held_hooks (
        id TEXT PRIMARY KEY,
        endpoint_key TEXT,
        method TEXT NOT NULL,
        path_with_search TEXT NOT NULL,
        headers_json TEXT NOT NULL,
        body_base64 TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        next_due_ms INTEGER NOT NULL,
        expires_at_ms INTEGER NOT NULL,
        created_at TEXT NOT NULL
      );
    `);
    const hookCols = this.sql.exec(`PRAGMA table_info(held_hooks)`).toArray();
    if (!hookCols.some((column) => column.name === "endpoint_key")) {
      this.sql.exec(`ALTER TABLE held_hooks ADD COLUMN endpoint_key TEXT`);
    }
    const presenceCols = this.sql.exec(`PRAGMA table_info(presence_state)`).toArray();
    if (!presenceCols.some((c) => c.name === "uplink_generation")) {
      this.sql.exec(
        `ALTER TABLE presence_state ADD COLUMN uplink_generation INTEGER NOT NULL DEFAULT 0`,
      );
    }
    if (!presenceCols.some((c) => c.name === "e2ee_supported")) {
      this.sql.exec(
        `ALTER TABLE presence_state ADD COLUMN e2ee_supported INTEGER NOT NULL DEFAULT 0`,
      );
    }
  }

  private getCurrentUplinkGeneration(): number {
    if (this.cachedUplinkGeneration !== null) {
      return this.cachedUplinkGeneration;
    }
    const row = this.sql
      .exec(`SELECT uplink_generation FROM presence_state WHERE id = 1`)
      .toArray()[0];
    const generation =
      typeof row?.uplink_generation === "number"
        ? row.uplink_generation
        : Number(row?.uplink_generation ?? 0);
    this.cachedUplinkGeneration = generation;
    return generation;
  }

  private allocateChannelId(): number {
    // 1..65535 wrapping, skipping active channels
    for (let i = 0; i < 65_535; i++) {
      const candidate = this.nextChannelId;
      this.nextChannelId = candidate >= 65_535 ? 1 : candidate + 1;
      if (!this.pendingHttp.has(candidate) && !this.findClientSocketByChannel(candidate)) {
        return candidate;
      }
    }
    throw new Error("exhausted_mux_channels");
  }

  private getUplinkSocket(): WebSocket | null {
    const currentGen = this.getCurrentUplinkGeneration();
    const sockets = this.state.getWebSockets("uplink");
    return (
      sockets.find(
        (ws) =>
          ws.readyState === 1 && (this.readAttachment(ws)?.uplinkGeneration ?? 0) === currentGen,
      ) ?? null
    );
  }

  private findClientSocketByChannel(channelId: number): WebSocket | null {
    return this.state.getWebSockets(`ch:${channelId}`)[0] ?? null;
  }

  private readAttachment(ws: WebSocket): EdgeSocketAttachment | null {
    const fn = (ws as unknown as { deserializeAttachment?: () => unknown }).deserializeAttachment;
    if (typeof fn !== "function") return null;
    const raw = fn.call(ws);
    if (!raw || typeof raw !== "object") return null;
    return raw as EdgeSocketAttachment;
  }

  private writeAttachment(ws: WebSocket, att: EdgeSocketAttachment): void {
    const fn = (ws as unknown as { serializeAttachment?: (v: unknown) => void })
      .serializeAttachment;
    if (typeof fn === "function") fn.call(ws, att);
  }

  async registerLinkAndCredential(input: {
    readonly userId: string;
    readonly environmentId: string;
    readonly environmentPublicKey: string;
    readonly endpointKey: string;
    readonly rawCredential: string;
    readonly holdWebhooksWhileOffline: boolean;
    readonly revision?: number;
    readonly nowIso: string;
  }): Promise<
    | { readonly ok: true }
    | { readonly ok: false; readonly error: "environment_key_mismatch" | "stale_link" }
  > {
    const credentialHash = await sha256Hex(input.rawCredential);
    const revision = input.revision ?? 0;
    const previous = this.sql
      .exec(`SELECT revision, revoked FROM link_revisions WHERE user_id = ?`, input.userId)
      .toArray()[0];
    if (
      previous &&
      (revision < Number(previous.revision) ||
        (revision === Number(previous.revision) && previous.revoked === 1))
    ) {
      return { ok: false, error: "stale_link" };
    }
    const existingCred = this.sql
      .exec(
        `SELECT environment_public_key FROM env_credentials
         WHERE revoked_at IS NULL AND environment_public_key != ?
         LIMIT 1`,
        input.environmentPublicKey,
      )
      .toArray()[0];
    const existingLink = this.sql
      .exec(
        `SELECT environment_public_key FROM linked_accounts
         WHERE revoked_at IS NULL AND environment_public_key != ?
         LIMIT 1`,
        input.environmentPublicKey,
      )
      .toArray()[0];
    if (existingCred || existingLink) {
      return { ok: false, error: "environment_key_mismatch" };
    }
    this.sql.exec(
      `INSERT OR REPLACE INTO link_revisions (user_id, revision, revoked) VALUES (?, ?, 0)`,
      input.userId,
      revision,
    );

    this.sql.exec(
      `INSERT OR REPLACE INTO env_credentials
       (credential_hash, environment_id, environment_public_key, revoked_at, created_at)
       VALUES (?, ?, ?, NULL, ?)`,
      credentialHash,
      input.environmentId,
      input.environmentPublicKey,
      input.nowIso,
    );
    this.sql.exec(
      `INSERT INTO linked_accounts
       (user_id, environment_public_key, endpoint_key, hold_webhooks_while_offline, revoked_at, updated_at)
       VALUES (?, ?, ?, ?, NULL, ?)
       ON CONFLICT(user_id, environment_public_key) DO UPDATE SET
         endpoint_key = excluded.endpoint_key,
         hold_webhooks_while_offline = excluded.hold_webhooks_while_offline,
         revoked_at = NULL,
         updated_at = excluded.updated_at`,
      input.userId,
      input.environmentPublicKey,
      input.endpointKey,
      input.holdWebhooksWhileOffline ? 1 : 0,
      input.nowIso,
    );
    return { ok: true };
  }

  /**
   * Preserves `AccountDeletion.ts` last-link invariant: revokes the environment credential and closes
   * the uplink ONLY when no other active account holds a link to `(environmentId, environmentPublicKey)`.
   */
  unlinkAccount(input: {
    readonly userId: string;
    readonly environmentPublicKey: string;
    readonly revision?: number;
    readonly nowIso: string;
  }): { readonly revokedCredential: boolean; readonly remainingActiveLinks: number } {
    const previous = this.sql
      .exec(`SELECT revision FROM link_revisions WHERE user_id = ?`, input.userId)
      .toArray()[0];
    const revision = input.revision ?? Number(previous?.revision ?? 0);
    const stale = previous !== undefined && revision < Number(previous.revision);
    if (!stale && input.revision !== undefined) {
      this.sql.exec(
        `INSERT OR REPLACE INTO link_revisions (user_id, revision, revoked) VALUES (?, ?, 1)`,
        input.userId,
        revision,
      );
    }
    const activeRow = this.sql
      .exec(
        `SELECT endpoint_key FROM linked_accounts
         WHERE user_id = ? AND environment_public_key = ? AND revoked_at IS NULL
         LIMIT 1`,
        input.userId,
        input.environmentPublicKey,
      )
      .toArray()[0];
    if (!activeRow || stale) {
      const totalRemaining = this.sql
        .exec(`SELECT COUNT(*) AS cnt FROM linked_accounts WHERE revoked_at IS NULL`)
        .toArray()[0];
      return {
        revokedCredential: false,
        remainingActiveLinks: Number(totalRemaining?.cnt ?? 0),
      };
    }

    this.sql.exec(
      `UPDATE linked_accounts SET revoked_at = ?, updated_at = ?
       WHERE user_id = ? AND environment_public_key = ? AND revoked_at IS NULL`,
      input.nowIso,
      input.nowIso,
      input.userId,
      input.environmentPublicKey,
    );
    const endpointKey = String(activeRow.endpoint_key);
    this.sql.exec(
      `DELETE FROM held_hooks WHERE endpoint_key = ? OR endpoint_key IS NULL`,
      endpointKey,
    );
    for (const [channelId, stream] of this.pendingHttp) {
      if (!stream.endpointKey || stream.endpointKey === endpointKey) {
        this.cancelHttpStream(channelId, new Error("endpoint_unlinked"));
      }
    }
    for (const ws of this.state.getWebSockets("client")) {
      const attachment = this.readAttachment(ws);
      if (!attachment?.endpointKey || attachment.endpointKey === endpointKey) {
        try {
          ws.close(4403, "endpoint_unlinked");
        } catch {}
      }
    }
    const remainingForKey = this.sql
      .exec(
        `SELECT COUNT(*) AS cnt FROM linked_accounts
         WHERE environment_public_key = ? AND revoked_at IS NULL`,
        input.environmentPublicKey,
      )
      .toArray()[0];
    const remainingForKeyCount = Number(remainingForKey?.cnt ?? 0);
    const totalRemaining = this.sql
      .exec(`SELECT COUNT(*) AS cnt FROM linked_accounts WHERE revoked_at IS NULL`)
      .toArray()[0];
    const totalRemainingCount = Number(totalRemaining?.cnt ?? 0);

    let revokedCredential = false;
    if (remainingForKeyCount === 0) {
      this.sql.exec(
        `UPDATE env_credentials SET revoked_at = ?
         WHERE environment_public_key = ? AND revoked_at IS NULL`,
        input.nowIso,
        input.environmentPublicKey,
      );
      revokedCredential = true;
    }
    if (totalRemainingCount === 0) {
      this.updatePresence({
        status: "offline",
        descriptor: null,
        lanHints: [],
        e2eeSupported: false,
        uplinkGeneration: this.getCurrentUplinkGeneration() + 1,
        nowIso: input.nowIso,
      });
      this.sql.exec(`UPDATE presence_state SET descriptor_json = NULL WHERE id = 1`);
      this.sql.exec(`DELETE FROM held_hooks`);
      for (const ws of this.state.getWebSockets("uplink")) {
        try {
          ws.close(4403, "unlinked");
        } catch {}
      }
    }
    return { revokedCredential, remainingActiveLinks: totalRemainingCount };
  }

  hasActiveEndpoint(endpointKey: string): boolean {
    return (
      this.sql
        .exec(
          `SELECT 1 FROM linked_accounts WHERE endpoint_key = ? AND revoked_at IS NULL LIMIT 1`,
          endpointKey,
        )
        .toArray().length > 0
    );
  }

  async verifyEnvironmentCredential(rawCredential: string): Promise<{
    readonly environmentId: string;
    readonly environmentPublicKey: string;
  } | null> {
    const hash = await sha256Hex(rawCredential);
    const row = this.sql
      .exec(
        `SELECT credential_hash, environment_id, environment_public_key
         FROM env_credentials
         WHERE credential_hash = ? AND revoked_at IS NULL
         LIMIT 1`,
        hash,
      )
      .toArray()[0];
    if (!row || !timingSafeEqual(String(row.credential_hash), hash)) {
      return null;
    }
    return {
      environmentId: String(row.environment_id),
      environmentPublicKey: String(row.environment_public_key),
    };
  }

  getPresence(endpointKey?: string): {
    readonly status: "online" | "offline";
    readonly checkedAt: string;
    readonly descriptor: Record<string, unknown> | null;
    readonly lanHints: ReadonlyArray<string>;
    readonly e2eeSupported: boolean;
  } {
    if (endpointKey !== undefined && !this.hasActiveEndpoint(endpointKey)) {
      return {
        status: "offline",
        checkedAt: new Date().toISOString(),
        descriptor: null,
        lanHints: [],
        e2eeSupported: false,
      };
    }
    const uplink = this.getUplinkSocket();
    const row = this.sql.exec(`SELECT * FROM presence_state WHERE id = 1`).toArray()[0];
    const e2eeSupported = Number(row?.e2ee_supported ?? 0) === 1;
    if (!uplink) {
      return {
        status: "offline",
        checkedAt: row ? String(row.checked_at) : new Date().toISOString(),
        descriptor: row?.descriptor_json
          ? (JSON.parse(String(row.descriptor_json)) as Record<string, unknown>)
          : null,
        lanHints: row?.lan_hints_json
          ? (JSON.parse(String(row.lan_hints_json)) as ReadonlyArray<string>)
          : [],
        e2eeSupported,
      };
    }
    return {
      status: "online",
      checkedAt: row ? String(row.checked_at) : new Date().toISOString(),
      descriptor: row?.descriptor_json
        ? (JSON.parse(String(row.descriptor_json)) as Record<string, unknown>)
        : null,
      lanHints: row?.lan_hints_json
        ? (JSON.parse(String(row.lan_hints_json)) as ReadonlyArray<string>)
        : [],
      e2eeSupported,
    };
  }

  updatePresence(input: {
    readonly status: "online" | "offline";
    readonly descriptor: Record<string, unknown> | null;
    readonly lanHints: ReadonlyArray<string>;
    readonly e2eeSupported?: boolean;
    readonly uplinkGeneration?: number;
    readonly nowIso: string;
  }): void {
    const e2eeSupportedValue =
      input.e2eeSupported === undefined ? null : input.e2eeSupported ? 1 : 0;
    this.sql.exec(
      `INSERT INTO presence_state (id, status, descriptor_json, lan_hints_json, e2ee_supported, uplink_generation, checked_at)
       VALUES (1, ?, ?, ?, COALESCE(?, 0), COALESCE(?, 0), ?)
       ON CONFLICT(id) DO UPDATE SET
         status = excluded.status,
         descriptor_json = COALESCE(excluded.descriptor_json, presence_state.descriptor_json),
         lan_hints_json = excluded.lan_hints_json,
         e2ee_supported = COALESCE(?, presence_state.e2ee_supported),
         uplink_generation = COALESCE(?, presence_state.uplink_generation),
         checked_at = excluded.checked_at`,
      input.status,
      input.descriptor ? JSON.stringify(input.descriptor) : null,
      JSON.stringify(input.lanHints),
      e2eeSupportedValue,
      input.uplinkGeneration ?? null,
      input.nowIso,
      e2eeSupportedValue,
      input.uplinkGeneration ?? null,
    );
    if (input.uplinkGeneration !== undefined) {
      this.cachedUplinkGeneration = input.uplinkGeneration;
    }
  }

  attachUplink(serverWs: WebSocket): number {
    const nextGeneration = this.getCurrentUplinkGeneration() + 1;
    // Advance persisted generation before closing stale sockets so old close callbacks are ignored.
    this.updatePresence({
      status: "online",
      descriptor: null,
      lanHints: [],
      uplinkGeneration: nextGeneration,
      nowIso: new Date().toISOString(),
    });
    // Close prior-generation clients and pending HTTP streams because the new uplink does not hold their channels.
    for (const chId of Array.from(this.pendingHttp.keys())) {
      this.cleanupHttpStream(chId, new Error("uplink_replaced"));
    }
    this.v1ChannelChains.clear();
    for (const clientWs of this.state.getWebSockets("client")) {
      try {
        clientWs.close(1012, "uplink_replaced");
      } catch {}
    }
    for (const old of this.state.getWebSockets("uplink")) {
      try {
        old.close(1012, "superseded");
      } catch {}
    }
    this.state.acceptWebSocket(serverWs, ["uplink"]);
    this.writeAttachment(serverWs, {
      role: "uplink",
      channelId: 0,
      sessionId: "uplink",
      protocolVersion: "v2",
      authenticated: true,
      uplinkGeneration: nextGeneration,
    });
    return nextGeneration;
  }

  attachClientSocket(input: {
    readonly serverWs: WebSocket;
    readonly role: "client_rpc" | "client_preview" | "client_guest";
    readonly protocolVersion: "v1" | "v2";
    readonly initialPathWithSearch: string;
    readonly endpointKey?: string;
    readonly headers: Readonly<Record<string, string>>;
  }): number {
    if (input.role === "client_preview") {
      throw new Error("unauthenticated_tcp_open_forbidden");
    }
    const uplink = this.getUplinkSocket();
    if (!uplink) {
      throw new Error("environment_offline");
    }
    const channelId = this.allocateChannelId();
    this.state.acceptWebSocket(input.serverWs, ["client", `ch:${channelId}`]);
    this.writeAttachment(input.serverWs, {
      role: input.role,
      channelId,
      sessionId: `s:${channelId}`,
      protocolVersion: input.protocolVersion,
      authenticated: input.protocolVersion === "v1",
      uplinkGeneration: this.getCurrentUplinkGeneration(),
      ...(input.endpointKey ? { endpointKey: input.endpointKey } : {}),
    });

    uplink.send(
      encodeEdgeMuxFrame({
        version: EDGE_MUX_VERSION,
        type: EdgeMuxFrameType.HELLO,
        flags: EdgeMuxFlags.NONE,
        channelId,
        seq: 0,
        payload: encodeJsonPayload({
          role: input.role,
          protocolVersion: input.protocolVersion,
          pathWithSearch: input.initialPathWithSearch,
          headers: input.headers,
        }),
      }),
    );
    return channelId;
  }

  resolveClientUpgrade(request: Request): {
    readonly role: "client_rpc" | "client_guest";
    readonly protocolVersion: "v1" | "v2";
    readonly initialPathWithSearch: string;
    readonly headers: Readonly<Record<string, string>>;
    readonly responseHeaders: Readonly<Record<string, string>>;
  } {
    const url = new URL(request.url);
    const role = url.pathname.startsWith("/api/guest") ? "client_guest" : "client_rpc";
    const protocolHeader = request.headers.get("sec-websocket-protocol") ?? "";
    const isV2 =
      role === "client_rpc" &&
      protocolHeader
        .split(",")
        .map((s) => s.trim())
        .includes("t3-rpc-v2");
    const protocolVersion = isV2 ? "v2" : "v1";
    const headers: Record<string, string> = {};
    request.headers.forEach((v, k) => {
      const lower = k.toLowerCase();
      if (lower === "sec-websocket-protocol") return;
      headers[lower] = v;
    });
    if (isV2) {
      headers["sec-websocket-protocol"] = "t3-rpc-v2";
    }
    return {
      role,
      protocolVersion,
      initialPathWithSearch: `${url.pathname}${url.search}`,
      headers,
      responseHeaders: isV2 ? { "sec-websocket-protocol": "t3-rpc-v2" } : {},
    };
  }

  /**
   * Short-lived HTTP-over-WS bridge for `/mcp`, `/api/assets/*`, `/guest`, and `/v1/hooks/*`.
   * Enforces a hard 2 MiB aggregate buffer cap across all concurrent streams to protect the 128 MB isolate.
   */
  async proxyHttpOverUplink(request: Request, endpointKey?: string): Promise<Response> {
    const uplink = this.getUplinkSocket();
    if (!uplink) {
      return Response.json({ error: "environment_offline" }, { status: 530 });
    }
    if (this.pendingHttp.size >= MAX_PENDING_HTTP_STREAMS) {
      return Response.json({ error: "environment_overloaded" }, { status: 429 });
    }
    const channelId = this.allocateChannelId();
    const url = new URL(request.url);
    const forwardedHeaders: Record<string, string> = {};
    request.headers.forEach((value, key) => {
      const lower = key.toLowerCase();
      if (lower !== "host" && lower !== "connection" && lower !== "upgrade") {
        forwardedHeaders[lower] = value;
      }
    });

    let resolveHead!: (meta: {
      readonly status: number;
      readonly headers: Readonly<Record<string, string>>;
    }) => void;
    let rejectHead!: (err: Error) => void;
    const headPromise = new Promise<{
      readonly status: number;
      readonly headers: Readonly<Record<string, string>>;
    }>((resolve, reject) => {
      resolveHead = resolve;
      rejectHead = reject;
    });

    const pending: PendingHttpStream = {
      channelId,
      ...(endpointKey ? { endpointKey } : {}),
      uplink,
      requestReader: null,
      headReceived: false,
      resolveHead,
      rejectHead,
      controller: null,
      queuedChunks: [],
      bufferedBytes: 0,
      pullPending: false,
      eof: false,
      closed: false,
    };
    const bodyStream = new ReadableStream<Uint8Array>(
      {
        start: (controller) => {
          pending.controller = controller;
          if (pending.closed) {
            try {
              controller.close();
            } catch {}
          }
        },
        pull: (controller) => {
          if (pending.closed) return;
          if (pending.queuedChunks.length > 0) {
            const next = pending.queuedChunks.shift()!;
            pending.bufferedBytes = Math.max(0, pending.bufferedBytes - next.byteLength);
            this.aggregateBufferedBytes = Math.max(
              0,
              this.aggregateBufferedBytes - next.byteLength,
            );
            controller.enqueue(next);
            if (pending.queuedChunks.length === 0 && pending.eof) {
              this.cleanupHttpStream(channelId);
            }
            return;
          }
          if (pending.eof) {
            this.cleanupHttpStream(channelId);
            return;
          }
          pending.pullPending = true;
        },
        cancel: () => {
          if (this.pendingHttp.get(channelId) === pending) {
            this.cancelHttpStream(channelId);
          }
        },
      },
      { highWaterMark: 0 },
    );
    this.pendingHttp.set(channelId, pending);

    // @effect-diagnostics-next-line globalTimers:off - Durable Object HTTP head deadline guard.
    const headTimer = setTimeout(() => {
      if (this.pendingHttp.get(channelId) === pending) {
        this.cancelHttpStream(channelId, new Error("upstream_http_timeout"));
      }
    }, HTTP_HEAD_TIMEOUT_MS);

    try {
      const sendRequest = async () => {
        let reqSeq = 0;
        uplink.send(
          encodeEdgeMuxFrame({
            version: EDGE_MUX_VERSION,
            type: EdgeMuxFrameType.HTTP_REQ_START,
            flags: EdgeMuxFlags.NONE,
            channelId,
            seq: reqSeq++,
            payload: encodeJsonPayload({
              method: request.method,
              pathWithSearch: `${url.pathname}${url.search}`,
              headers: forwardedHeaders,
            }),
          }),
        );

        if (request.body) {
          const reader = request.body.getReader();
          pending.requestReader = reader;
          try {
            while (!pending.closed) {
              const { done, value } = await reader.read();
              if (done) break;
              for (let offset = 0; offset < value.byteLength; offset += EDGE_MUX_MAX_CHUNK_BYTES) {
                const slice = value.subarray(
                  offset,
                  Math.min(offset + EDGE_MUX_MAX_CHUNK_BYTES, value.byteLength),
                );
                uplink.send(
                  encodeEdgeMuxFrame({
                    version: EDGE_MUX_VERSION,
                    type: EdgeMuxFrameType.HTTP_REQ_CHUNK,
                    flags: EdgeMuxFlags.NONE,
                    channelId,
                    seq: reqSeq++,
                    payload: slice,
                  }),
                );
              }
            }
          } finally {
            pending.requestReader = null;
            reader.releaseLock();
          }
        }
        if (pending.closed) return;
        uplink.send(
          encodeEdgeMuxFrame({
            version: EDGE_MUX_VERSION,
            type: EdgeMuxFrameType.HTTP_REQ_END,
            flags: EdgeMuxFlags.NONE,
            channelId,
            seq: reqSeq++,
            payload: new Uint8Array(0),
          }),
        );
      };
      void sendRequest().catch(() => {
        if (this.pendingHttp.get(channelId) === pending) {
          this.cancelHttpStream(channelId, new Error("upstream_http_failed"));
        }
      });
      const meta = await headPromise;
      clearTimeout(headTimer);
      if (
        meta.status === 204 ||
        meta.status === 205 ||
        meta.status === 304 ||
        request.method.toUpperCase() === "HEAD"
      ) {
        this.cleanupHttpStream(channelId);
        return new Response(null, {
          status: meta.status,
          headers: meta.headers,
        });
      }
      return new Response(bodyStream, {
        status: meta.status,
        headers: meta.headers,
      });
    } catch (error) {
      clearTimeout(headTimer);
      if (this.pendingHttp.get(channelId) === pending) {
        this.cancelHttpStream(channelId);
      }
      return Response.json(
        { error: error instanceof Error ? error.message : "upstream_http_failed" },
        { status: 504 },
      );
    }
  }

  private cancelHttpStream(channelId: number, error?: Error): void {
    const stream = this.pendingHttp.get(channelId);
    if (!stream) return;
    this.cleanupHttpStream(channelId, error);
    try {
      stream.uplink.send(
        encodeEdgeMuxFrame({
          version: EDGE_MUX_VERSION,
          type: EdgeMuxFrameType.CHANNEL_CLOSE,
          flags: EdgeMuxFlags.NONE,
          channelId,
          seq: 0,
          payload: new Uint8Array(0),
        }),
      );
    } catch {}
  }

  private cleanupHttpStream(channelId: number, error?: Error): void {
    const stream = this.pendingHttp.get(channelId);
    if (!stream) return;
    this.pendingHttp.delete(channelId);
    stream.queuedChunks.length = 0;
    this.aggregateBufferedBytes = Math.max(0, this.aggregateBufferedBytes - stream.bufferedBytes);
    stream.bufferedBytes = 0;
    stream.closed = true;
    void stream.requestReader?.cancel().catch(() => {});
    if (error) {
      try {
        stream.rejectHead(error);
      } catch {}
      try {
        stream.controller?.error(error);
      } catch {}
    } else {
      try {
        stream.controller?.close();
      } catch {}
    }
  }

  private sendV1PayloadItem(
    clientWs: WebSocket,
    frameType: EdgeMuxFrame["type"],
    item: Uint8Array,
  ): void {
    if (frameType === EdgeMuxFrameType.TCP_DATA) {
      clientWs.send(new Uint8Array(item));
      return;
    }
    try {
      clientWs.send(v1Utf8Decoder.decode(item));
    } catch {
      clientWs.send(new Uint8Array(item));
    }
  }

  private decodeChannelCloseMeta(payload: Uint8Array): {
    readonly code: number;
    readonly reason: string;
  } {
    if (payload.byteLength === 0) {
      return { code: 1000, reason: "closed_by_host" };
    }
    try {
      const parsed = decodeJsonPayload<{ readonly code?: unknown; readonly reason?: unknown }>(
        payload,
      );
      const rawCode = typeof parsed.code === "number" ? parsed.code : 1000;
      const code =
        rawCode === 1000 ||
        rawCode === 1008 ||
        rawCode === 1011 ||
        rawCode === 1012 ||
        (rawCode >= 3000 && rawCode <= 4999)
          ? rawCode
          : 1000;
      const reason =
        typeof parsed.reason === "string" && parsed.reason.trim().length > 0
          ? parsed.reason.slice(0, 120)
          : "closed_by_host";
      return { code, reason };
    } catch {
      return { code: 1000, reason: "closed_by_host" };
    }
  }

  private enqueueV1ChannelWork(channelId: number, work: () => Promise<void> | void): void {
    const prev = this.v1ChannelChains.get(channelId) ?? Promise.resolve();
    const next = prev.then(work).catch(() => {});
    this.v1ChannelChains.set(channelId, next);
    void next.finally(() => {
      if (this.v1ChannelChains.get(channelId) === next) {
        this.v1ChannelChains.delete(channelId);
      }
    });
  }

  private forwardUplinkFrameToV1Client(clientWs: WebSocket, frame: EdgeMuxFrame): void {
    if (frame.type !== EdgeMuxFrameType.RPC_DATA && frame.type !== EdgeMuxFrameType.TCP_DATA) {
      return;
    }
    if ((frame.flags & EdgeMuxFlags.ENCRYPTED_E2EE_V1) !== 0) {
      if (this.v1ChannelChains.has(frame.channelId)) {
        this.enqueueV1ChannelWork(frame.channelId, () => {
          try {
            clientWs.close(1008, "e2ee_unsupported_on_v1");
          } catch {}
        });
      } else {
        try {
          clientWs.close(1008, "e2ee_unsupported_on_v1");
        } catch {}
      }
      return;
    }
    const frameFlags = frame.flags;
    const frameType = frame.type;
    const deliverPayload = (payload: Uint8Array) => {
      const items =
        (frameFlags & EdgeMuxFlags.BATCHED_FRAMES) !== 0 ? unpackBatchPayloads(payload) : [payload];
      for (const item of items) {
        this.sendV1PayloadItem(clientWs, frameType, item);
      }
    };
    const isCompressed = (frameFlags & EdgeMuxFlags.COMPRESSED_DEFLATE_RAW) !== 0;
    if (!isCompressed && !this.v1ChannelChains.has(frame.channelId)) {
      deliverPayload(frame.payload);
      return;
    }
    const framePayload = new Uint8Array(frame.payload);
    this.enqueueV1ChannelWork(frame.channelId, async () => {
      try {
        const payload = isCompressed ? await decompressPayload(framePayload) : framePayload;
        deliverPayload(payload);
      } catch {
        try {
          clientWs.close(1008, "invalid_compressed_frame");
        } catch {}
      }
    });
  }

  /**
   * Hibernatable WebSocket message handler. Routes opaque E2EE ciphertext frames blindly
   * between `uplink` and client sockets by `channelId`.
   */
  handleWebSocketMessage(ws: WebSocket, message: string | ArrayBuffer): void {
    const att = this.readAttachment(ws);
    if (!att) return;

    if (att.role === "uplink") {
      if ((att.uplinkGeneration ?? 0) !== this.getCurrentUplinkGeneration()) return;
      if (typeof message === "string") return;
      const raw = new Uint8Array(message);
      let frame: EdgeMuxFrame;
      try {
        frame = decodeEdgeMuxFrame(raw);
      } catch {
        return;
      }

      if (frame.type === EdgeMuxFrameType.HELLO && frame.channelId === 0) {
        const hello = decodeJsonPayload<{
          readonly descriptor?: Record<string, unknown>;
          readonly lanHints?: ReadonlyArray<string>;
          readonly e2eeSupported?: boolean;
          readonly e2eeSuites?: ReadonlyArray<string>;
        }>(frame.payload);
        const advertisedE2ee =
          typeof hello.e2eeSupported === "boolean"
            ? hello.e2eeSupported
            : Array.isArray(hello.e2eeSuites)
              ? hello.e2eeSuites.some(
                  (suite) =>
                    suite === "e2ee_v1:p256-hkdf-aes256gcm" ||
                    suite === "e2ee_v2:p256-hkdf-aes256gcm",
                )
              : undefined;
        this.updatePresence({
          status: "online",
          descriptor: hello.descriptor ?? null,
          lanHints: hello.lanHints ?? [],
          ...(advertisedE2ee !== undefined ? { e2eeSupported: advertisedE2ee } : {}),
          nowIso: new Date().toISOString(),
        });
        return;
      }

      if (frame.type === EdgeMuxFrameType.HTTP_RES_START) {
        const stream = this.pendingHttp.get(frame.channelId);
        if (!stream || stream.headReceived) return;
        try {
          const meta = decodeJsonPayload<{
            readonly status: number;
            readonly headers: Readonly<Record<string, string>>;
          }>(frame.payload);
          stream.headReceived = true;
          stream.resolveHead(meta);
        } catch {
          this.cancelHttpStream(frame.channelId, new Error("invalid_upstream_http_response"));
        }
        return;
      }

      if (frame.type === EdgeMuxFrameType.HTTP_RES_CHUNK) {
        const stream = this.pendingHttp.get(frame.channelId);
        if (!stream || !stream.headReceived || stream.eof || frame.payload.byteLength === 0) return;
        if (
          this.aggregateBufferedBytes + frame.payload.byteLength >
          EDGE_MUX_MAX_AGGREGATE_BUFFER_BYTES
        ) {
          this.cancelHttpStream(frame.channelId, new Error("aggregate_buffer_limit_exceeded"));
          return;
        }
        const copy = new Uint8Array(frame.payload);
        stream.bufferedBytes += copy.byteLength;
        this.aggregateBufferedBytes += copy.byteLength;
        if (stream.pullPending && stream.controller) {
          stream.pullPending = false;
          stream.bufferedBytes = Math.max(0, stream.bufferedBytes - copy.byteLength);
          this.aggregateBufferedBytes = Math.max(0, this.aggregateBufferedBytes - copy.byteLength);
          stream.controller.enqueue(copy);
        } else {
          stream.queuedChunks.push(copy);
        }
        return;
      }

      if (frame.type === EdgeMuxFrameType.HTTP_RES_END) {
        const stream = this.pendingHttp.get(frame.channelId);
        if (!stream) return;
        if (!stream.headReceived) {
          this.cancelHttpStream(frame.channelId, new Error("invalid_upstream_http_response"));
          return;
        }
        stream.eof = true;
        if (stream.queuedChunks.length === 0) {
          this.cleanupHttpStream(frame.channelId);
        }
        return;
      }

      if (
        frame.type === EdgeMuxFrameType.CHANNEL_CLOSE ||
        frame.type === EdgeMuxFrameType.TCP_CLOSE ||
        frame.type === EdgeMuxFrameType.ERROR
      ) {
        if (this.pendingHttp.has(frame.channelId)) {
          this.cleanupHttpStream(
            frame.channelId,
            new Error(
              frame.type === EdgeMuxFrameType.ERROR
                ? "upstream_channel_error"
                : "upstream_channel_closed",
            ),
          );
          return;
        }
      }

      // Forward blind E2EE / RPC / TCP / Guest frames straight to target client socket
      const clientWs = this.findClientSocketByChannel(frame.channelId);
      if (!clientWs) return;
      const clientAtt = this.readAttachment(clientWs);
      if (
        clientWs.readyState >= 2 ||
        (clientAtt?.uplinkGeneration !== undefined &&
          clientAtt.uplinkGeneration !== this.getCurrentUplinkGeneration())
      ) {
        return;
      }
      if (
        frame.type === EdgeMuxFrameType.CHANNEL_CLOSE ||
        frame.type === EdgeMuxFrameType.TCP_CLOSE
      ) {
        const closeMeta = this.decodeChannelCloseMeta(frame.payload);
        if (clientAtt?.protocolVersion === "v1" && this.v1ChannelChains.has(frame.channelId)) {
          this.enqueueV1ChannelWork(frame.channelId, () => {
            try {
              clientWs.close(closeMeta.code, closeMeta.reason);
            } catch {}
          });
          return;
        }
        try {
          clientWs.close(closeMeta.code, closeMeta.reason);
        } catch {}
        return;
      }
      if (clientAtt?.protocolVersion === "v1") {
        this.forwardUplinkFrameToV1Client(clientWs, frame);
        return;
      }
      clientWs.send(raw);
      return;
    }

    if (
      ws.readyState >= 2 ||
      (att.uplinkGeneration !== undefined &&
        att.uplinkGeneration !== this.getCurrentUplinkGeneration())
    ) {
      return;
    }
    // Client -> Uplink routing (opaque passthrough; DO never decrypts RPC_DATA)
    const uplink = this.getUplinkSocket();
    if (!uplink) {
      try {
        ws.close(1013, "environment_offline");
      } catch {}
      return;
    }
    if (typeof message === "string") {
      if (message === "ping") {
        ws.send("pong");
        return;
      }
      if (message === "pong") {
        return;
      }
      if (att.role === "client_rpc" && att.protocolVersion === "v2") {
        // v2 blind-E2EE sockets never send plaintext auth or RPC frames; auth travels inside encrypted RPC_DATA after E2EE_ACK.
        try {
          ws.close(1008, "forbidden_frame_type");
        } catch {}
        return;
      }
      // Text frames (e.g., legacy RPC v1 JSON, guest WS JSON, or first-frame v2 auth JSON) are wrapped by channelId
      const wrapped = encodeEdgeMuxFrame({
        version: EDGE_MUX_VERSION,
        type: att.role === "client_preview" ? EdgeMuxFrameType.TCP_DATA : EdgeMuxFrameType.RPC_DATA,
        flags: EdgeMuxFlags.NONE,
        channelId: att.channelId,
        seq: 0,
        payload: new TextEncoder().encode(message),
      });
      uplink.send(wrapped);
      return;
    }
    const raw = new Uint8Array(message);
    let clientFrame: EdgeMuxFrame;
    try {
      clientFrame = decodeEdgeMuxFrame(raw);
    } catch {
      try {
        ws.close(1008, "forbidden_frame_type");
      } catch {}
      return;
    }
    const allowedTypes =
      att.role === "client_rpc"
        ? CLIENT_RPC_ALLOWED_FRAMES
        : att.role === "client_preview"
          ? CLIENT_PREVIEW_ALLOWED_FRAMES
          : CLIENT_GUEST_ALLOWED_FRAMES;
    if (!allowedTypes.has(clientFrame.type)) {
      try {
        ws.close(1008, "forbidden_frame_type");
      } catch {}
      return;
    }
    // Rewrite channelId authoritatively in-place so a client can NEVER spoof another client's channel.
    new DataView(raw.buffer, raw.byteOffset, raw.byteLength).setUint16(3, att.channelId, false);
    uplink.send(raw);
  }

  handleWebSocketClose(ws: WebSocket): void {
    const att = this.readAttachment(ws);
    if (!att) return;
    if (att.role === "uplink") {
      if ((att.uplinkGeneration ?? 0) !== this.getCurrentUplinkGeneration()) {
        return;
      }
      this.updatePresence({
        status: "offline",
        descriptor: null,
        lanHints: [],
        nowIso: new Date().toISOString(),
      });
      for (const chId of Array.from(this.pendingHttp.keys())) {
        this.cleanupHttpStream(chId, new Error("uplink_disconnected"));
      }
      this.v1ChannelChains.clear();
      for (const clientWs of this.state.getWebSockets("client")) {
        try {
          clientWs.close(1012, "uplink_disconnected");
        } catch {}
      }
      return;
    }
    this.v1ChannelChains.delete(att.channelId);
    if (
      att.uplinkGeneration !== undefined &&
      att.uplinkGeneration !== this.getCurrentUplinkGeneration()
    ) {
      return;
    }
    const uplink = this.getUplinkSocket();
    if (uplink) {
      uplink.send(
        encodeEdgeMuxFrame({
          version: EDGE_MUX_VERSION,
          type:
            att.role === "client_preview"
              ? EdgeMuxFrameType.TCP_CLOSE
              : EdgeMuxFrameType.CHANNEL_CLOSE,
          flags: EdgeMuxFlags.NONE,
          channelId: att.channelId,
          seq: 0,
          payload: new Uint8Array(0),
        }),
      );
    }
  }

  async holdWebhook(input: {
    readonly id: string;
    readonly endpointKey?: string;
    readonly method: string;
    readonly pathWithSearch: string;
    readonly headers: Readonly<Record<string, string>>;
    readonly bodyBase64: string;
    readonly nowMs: number;
  }): Promise<boolean> {
    const allowedRow = input.endpointKey
      ? this.sql
          .exec(
            `SELECT 1 FROM linked_accounts
             WHERE endpoint_key = ? AND revoked_at IS NULL AND hold_webhooks_while_offline = 1
             LIMIT 1`,
            input.endpointKey,
          )
          .toArray()[0]
      : this.sql
          .exec(
            `SELECT 1 FROM linked_accounts
             WHERE revoked_at IS NULL AND hold_webhooks_while_offline = 1
             LIMIT 1`,
          )
          .toArray()[0];
    if (!allowedRow) {
      return false;
    }
    const countRow = this.sql.exec(`SELECT COUNT(*) AS cnt FROM held_hooks`).toArray()[0];
    if (Number(countRow?.cnt ?? 0) >= HOOK_MAX_HELD_ROWS) {
      return false;
    }
    const nextDueMs = input.nowMs + HOOK_RETRY_BASE_MS;
    this.sql.exec(
      `INSERT OR IGNORE INTO held_hooks
       (id, endpoint_key, method, path_with_search, headers_json, body_base64, attempts, next_due_ms, expires_at_ms, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`,
      input.id,
      input.endpointKey ?? null,
      input.method,
      input.pathWithSearch,
      JSON.stringify(input.headers),
      input.bodyBase64,
      nextDueMs,
      input.nowMs + HOOK_TTL_MS,
      new Date(input.nowMs).toISOString(),
    );
    const current = await this.state.storage.getAlarm();
    if (current === null || current > nextDueMs) {
      await this.state.storage.setAlarm(nextDueMs);
    }
    return true;
  }

  async drainDueWebhooks(
    nowMs: number,
  ): Promise<{ readonly delivered: number; readonly remaining: number }> {
    this.sql.exec(`DELETE FROM held_hooks WHERE expires_at_ms <= ?`, nowMs);
    const due = this.sql
      .exec(
        `SELECT id FROM held_hooks WHERE next_due_ms <= ? ORDER BY created_at ASC LIMIT 25`,
        nowMs,
      )
      .toArray();
    let delivered = 0;
    for (const entry of due) {
      const id = String(entry.id);
      // An unlink can remove queued deliveries while the preceding request is in flight.
      const row = this.sql
        .exec(`SELECT * FROM held_hooks WHERE id = ? AND next_due_ms <= ?`, id, nowMs)
        .toArray()[0];
      if (!row) continue;
      const endpointKey = typeof row.endpoint_key === "string" ? row.endpoint_key : undefined;
      if (endpointKey && !this.hasActiveEndpoint(endpointKey)) continue;
      if (!this.getUplinkSocket()) {
        const attempts = Number(row.attempts) + 1;
        const backoff = Math.min(
          HOOK_RETRY_MAX_MS,
          HOOK_RETRY_BASE_MS * 2 ** Math.min(attempts, 6),
        );
        this.sql.exec(
          `UPDATE held_hooks SET attempts = ?, next_due_ms = ? WHERE id = ?`,
          attempts,
          nowMs + backoff,
          id,
        );
        continue;
      }
      const method = String(row.method).toUpperCase();
      let res: Response;
      try {
        const headers = JSON.parse(String(row.headers_json)) as Record<string, string>;
        const bin = globalThis.atob(String(row.body_base64));
        const bodyBytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bodyBytes[i] = bin.charCodeAt(i);
        res = await this.proxyHttpOverUplink(
          new Request(`https://hook.internal${String(row.path_with_search)}`, {
            method,
            headers,
            body: method === "GET" || method === "HEAD" ? null : bodyBytes,
          }),
          endpointKey,
        );
      } catch {
        // Drop malformed stored webhook rows so one bad entry cannot wedge subsequent queued deliveries.
        this.sql.exec(`DELETE FROM held_hooks WHERE id = ?`, id);
        continue;
      }
      await res.body?.cancel().catch(() => {});
      if (res.status < 500 && res.status !== 429) {
        this.sql.exec(`DELETE FROM held_hooks WHERE id = ?`, id);
        delivered += 1;
      } else {
        const attempts = Number(row.attempts) + 1;
        const backoff = Math.min(
          HOOK_RETRY_MAX_MS,
          HOOK_RETRY_BASE_MS * 2 ** Math.min(attempts, 6),
        );
        this.sql.exec(
          `UPDATE held_hooks SET attempts = ?, next_due_ms = ? WHERE id = ?`,
          attempts,
          nowMs + backoff,
          id,
        );
      }
    }
    const nextRow = this.sql
      .exec(`SELECT MIN(next_due_ms) AS next_due FROM held_hooks`)
      .toArray()[0];
    const remainingRow = this.sql.exec(`SELECT COUNT(*) AS cnt FROM held_hooks`).toArray()[0];
    const nextDue = typeof nextRow?.next_due === "number" ? nextRow.next_due : null;
    if (nextDue !== null) {
      await this.state.storage.setAlarm(Math.max(nowMs + 5_000, nextDue));
    }
    return { delivered, remaining: Number(remainingRow?.cnt ?? 0) };
  }
}

export class EnvironmentEdgeDO implements DurableObject {
  private readonly core: EnvironmentEdgeCore;

  constructor(state: DurableObjectState, _env: OpenConnectEnv) {
    this.core = new EnvironmentEdgeCore(state as unknown as EdgeStateLike);
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const isInternal =
      url.hostname === "edge.internal" && request.headers.get("x-openconnect-internal") === "1";

    if (url.pathname.startsWith("/internal/")) {
      if (!isInternal) {
        return new Response("Not Found", { status: 404 });
      }
      if (url.pathname === "/internal/register") {
        const body = (await request.json()) as {
          readonly userId: string;
          readonly environmentId: string;
          readonly environmentPublicKey: string;
          readonly endpointKey: string;
          readonly rawCredential: string;
          readonly holdWebhooksWhileOffline: boolean;
          readonly revision?: number;
        };
        const res = await this.core.registerLinkAndCredential({ ...body, nowIso });
        if (!res.ok) {
          return Response.json(res, { status: 409 });
        }
        return Response.json({ ok: true });
      }
      if (url.pathname === "/internal/unlink-account") {
        const body = (await request.json()) as {
          readonly userId: string;
          readonly environmentPublicKey: string;
          readonly revision?: number;
        };
        return Response.json(this.core.unlinkAccount({ ...body, nowIso }));
      }
      if (url.pathname === "/internal/presence") {
        return Response.json(
          this.core.getPresence(url.searchParams.get("endpointKey") ?? undefined),
        );
      }
      if (url.pathname === "/internal/hooks/hold") {
        const body = (await request.json()) as {
          readonly id: string;
          readonly endpointKey?: string;
          readonly method: string;
          readonly pathWithSearch: string;
          readonly headers: Readonly<Record<string, string>>;
          readonly bodyBase64: string;
        };
        const stored = await this.core.holdWebhook({ ...body, nowMs });
        return Response.json({ stored });
      }
      if (url.pathname === "/internal/hooks/wake") {
        return Response.json(await this.core.drainDueWebhooks(nowMs));
      }
      if (
        url.pathname === "/internal/uplink" &&
        request.headers.get("upgrade")?.toLowerCase() === "websocket"
      ) {
        const auth = request.headers.get("authorization") ?? "";
        const token = auth.replace(/^Bearer\s+/i, "").trim();
        const verified = token ? await this.core.verifyEnvironmentCredential(token) : null;
        if (!verified) {
          return new Response("Unauthorized", { status: 401 });
        }
        const pair = new WebSocketPair();
        const [client, server] = Object.values(pair) as [WebSocket, WebSocket];
        this.core.attachUplink(server);
        return new Response(null, { status: 101, webSocket: client });
      }
      return new Response("Not Found", { status: 404 });
    }

    // D1 locates the edge, whose link state controls endpoint access.
    const endpointKey = url.hostname.split(".")[0] ?? "";
    if (!this.core.hasActiveEndpoint(endpointKey)) {
      return Response.json({ error: "environment_not_found" }, { status: 404 });
    }

    // Client WebSocket upgrade (`/ws`, `/api/guest/ws`)
    if (request.headers.get("upgrade")?.toLowerCase() === "websocket") {
      const upgrade = this.core.resolveClientUpgrade(request);
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair) as [WebSocket, WebSocket];
      try {
        this.core.attachClientSocket({
          serverWs: server,
          role: upgrade.role,
          protocolVersion: upgrade.protocolVersion,
          initialPathWithSearch: upgrade.initialPathWithSearch,
          endpointKey,
          headers: upgrade.headers,
        });
      } catch {
        return Response.json({ error: "environment_offline" }, { status: 530 });
      }
      return new Response(null, {
        status: 101,
        webSocket: client,
        ...(Object.keys(upgrade.responseHeaders).length > 0
          ? { headers: upgrade.responseHeaders }
          : {}),
      });
    }

    // Standard HTTP proxy over uplink (`/mcp`, `/.well-known/*`, `/guest`, `/api/assets/*`, `/oauth/token`, webhooks)
    return this.core.proxyHttpOverUplink(request, endpointKey);
  }

  webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): void {
    this.core.handleWebSocketMessage(ws, message);
  }

  webSocketClose(ws: WebSocket): void {
    this.core.handleWebSocketClose(ws);
  }

  webSocketError(ws: WebSocket): void {
    this.core.handleWebSocketClose(ws);
  }

  async alarm(): Promise<void> {
    await this.core.drainDueWebhooks(Date.now());
  }
}
