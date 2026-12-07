import {
  LAN_GROUP_HOST_PREFIX,
  LanGroupCommandResult,
  LanGroupEventEnvelope,
  type LanGroupConnectionState,
  type LanGroupId,
  type LanGroupInviteParts,
  type LanGroupJoinRequest,
  LanGroupJoinResult,
  LanGroupSnapshot,
  parseLanGroupInviteUrl,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { msg } from "gt-react";

import { m } from "../../i18n/messages";
import { type LanGroupClient, newLanGroupRequestId } from "../client/LanGroupClient";

const decodeSnapshot = Schema.decodeUnknownOption(Schema.toCodecJson(LanGroupSnapshot));
const decodeJoinResult = Schema.decodeUnknownOption(Schema.toCodecJson(LanGroupJoinResult));
const decodeCommandResult = Schema.decodeUnknownOption(Schema.toCodecJson(LanGroupCommandResult));
const decodeEnvelope = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.toCodecJson(LanGroupEventEnvelope)),
);
const decodeErrorBody = Schema.decodeUnknownOption(
  Schema.Struct({ code: Schema.optional(Schema.String), message: Schema.String }),
);

/** A refusal from the group port, with its HTTP status (401/403: not, or no longer, a member). */
export class LanGroupHttpError extends Schema.TaggedError<LanGroupHttpError>()(
  "LanGroupHttpError",
  { status: Schema.Number, code: Schema.optional(Schema.String), message: Schema.String },
) {}

/** The group port closes the event socket with this once the member is removed. */
const REMOVED_CLOSE_CODE = 4001;

/**
 * The invite in the page's own address. A browser cannot pin the certificate, so it only checks
 * the link is whole; a development page served over http reads the same way.
 */
export function parsePageInvite(href: string): LanGroupInviteParts | null {
  return parseLanGroupInviteUrl(href.replace(/^http:\/\//i, "https://"));
}

const isLanGroupHttpError = Schema.is(LanGroupHttpError);

export function isLanGroupMembershipError(error: unknown): boolean {
  return isLanGroupHttpError(error) && (error.status === 401 || error.status === 403);
}

interface SocketLike {
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { readonly data: unknown }) => void) | null;
  onclose: ((event: { readonly code?: number }) => void) | null;
  close(): void;
}

export interface BrowserLanGroupEnvironment {
  readonly fetch: (input: string, init?: RequestInit) => Promise<Response>;
  readonly openSocket: (url: string) => SocketLike;
  /** The page's own origin: the group port served it. */
  readonly origin: string;
}

const RETRY_BASE_MS = 1_000;
const RETRY_MAX_MS = 30_000;
/** Failed attempts in a row before the page says the owner's computer is unreachable. */
const OFFLINE_AFTER_FAILURES = 3;

const pageEnvironment = (): BrowserLanGroupEnvironment => ({
  fetch: (input, init) => globalThis.fetch(input, init),
  openSocket: (url) => {
    const native = new WebSocket(url);
    const socket: SocketLike = {
      onopen: null,
      onmessage: null,
      onclose: null,
      close: () => native.close(),
    };
    native.onopen = (event) => socket.onopen?.(event);
    native.onmessage = (event) => socket.onmessage?.(event);
    native.onclose = (event) => socket.onclose?.(event);
    return socket;
  },
  origin: window.location.origin,
});

/** The browser member's client: straight to the group port, carried by the group's cookie. */
export function createBrowserLanGroupClient(
  environment: BrowserLanGroupEnvironment = pageEnvironment(),
): LanGroupClient {
  const route = (path: string, groupId?: LanGroupId, after?: number) => {
    const url = new URL(`${LAN_GROUP_HOST_PREFIX}${path}`, environment.origin);
    if (groupId !== undefined) url.searchParams.set("group", groupId);
    if (after !== undefined) url.searchParams.set("after", String(after));
    return url;
  };

  const request = async <A>(
    url: URL,
    decode: (json: unknown) => Option.Option<A>,
    body?: unknown,
  ): Promise<A> => {
    let response: Response;
    try {
      response = await environment.fetch(
        url.toString(),
        body === undefined
          ? {}
          : {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify(body),
            },
      );
    } catch {
      throw new LanGroupHttpError({
        status: 0,
        code: "unreachable",
        message: m(msg("Could not reach the group owner's computer.")),
      });
    }
    const json: unknown = await response.json().catch(() => null);
    if (!response.ok) {
      const refusal = Option.getOrNull(decodeErrorBody(json));
      throw new LanGroupHttpError({
        status: response.status,
        ...(refusal?.code === undefined ? {} : { code: refusal.code }),
        message: refusal?.message ?? m(msg("The group owner's computer refused the request.")),
      });
    }
    return Option.getOrThrowWith(
      decode(json),
      () => new Error(m(msg("The group owner's computer sent an answer this page cannot read."))),
    );
  };

  const unavailable = () =>
    Promise.reject(new Error(m(msg("This is only available in the T3 Code app."))));

  return {
    kind: "browser",
    subscribeList(onValue) {
      // The browser page shows one group and no sidebar.
      onValue({ groups: [], pendingAiRequests: 0 });
      return () => undefined;
    },
    subscribeGroup(groupId, onItem, onError = () => undefined) {
      let closed = false;
      let lastSeq: number | null = null;
      let socket: SocketLike | null = null;
      let timer: ReturnType<typeof setTimeout> | null = null;
      let failures = 0;
      let connection: LanGroupConnectionState | null = null;
      // Live events that arrive while a resync's snapshot loads, to apply after it.
      let held: LanGroupEventEnvelope[] | null = null;

      const setConnection = (state: LanGroupConnectionState) => {
        if (state === connection) return;
        connection = state;
        onItem({ type: "connection", state });
      };
      const dropSocket = () => {
        const current = socket;
        socket = null;
        current?.close();
      };
      // Not a member: retrying cannot help until the person joins again.
      const stop = (error: unknown) => {
        closed = true;
        dropSocket();
        setConnection("offline");
        onError(error);
      };
      const retry = (error?: unknown) => {
        if (closed) return;
        if (error !== undefined) onError(error);
        failures += 1;
        setConnection(failures >= OFFLINE_AFTER_FAILURES ? "offline" : "reconnecting");
        timer = setTimeout(
          () => void connect(),
          Math.min(RETRY_BASE_MS * 2 ** (failures - 1), RETRY_MAX_MS),
        );
      };
      const loadSnapshot = async (): Promise<boolean> => {
        let snapshot: LanGroupSnapshot;
        try {
          snapshot = await request(route("/snapshot", groupId), decodeSnapshot);
        } catch (error) {
          if (closed) return false;
          if (isLanGroupMembershipError(error)) {
            stop(error);
            return false;
          }
          lastSeq = null;
          dropSocket();
          retry(error);
          return false;
        }
        if (closed) return false;
        lastSeq = snapshot.lastSeq;
        onItem({ type: "snapshot", snapshot });
        return true;
      };
      const deliver = (envelope: LanGroupEventEnvelope) => {
        if (lastSeq !== null && envelope.seq <= lastSeq) return;
        lastSeq = envelope.seq;
        onItem({ type: "event", envelope });
        if (envelope.event.type === "you.removed") {
          closed = true;
          dropSocket();
        }
      };
      // The host goes on sending live events after resync.required; only the past is missing.
      const resync = async () => {
        held = [];
        setConnection("reconnecting");
        const loaded = await loadSnapshot();
        const replay = held;
        held = null;
        if (!loaded) return;
        for (const envelope of replay) deliver(envelope);
        if (!closed && socket !== null) setConnection("connected");
      };
      const connect = async (): Promise<void> => {
        timer = null;
        if (closed) return;
        if (lastSeq === null && !(await loadSnapshot())) return;
        const url = route("/events", groupId, lastSeq ?? 0);
        url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
        const opened = environment.openSocket(url.toString());
        let wasOpen = false;
        socket = opened;
        opened.onopen = () => {
          wasOpen = true;
          failures = 0;
          setConnection("connected");
        };
        opened.onmessage = (event) => {
          if (socket !== opened) return;
          const envelope = Option.getOrNull(decodeEnvelope(event.data));
          if (envelope === null) return;
          if (envelope.event.type === "resync.required") {
            if (held === null) void resync();
            return;
          }
          if (held !== null) held.push(envelope);
          else deliver(envelope);
        };
        opened.onclose = (event) => {
          if (socket !== opened) return;
          socket = null;
          if (event.code === REMOVED_CLOSE_CODE) {
            stop(
              new LanGroupHttpError({
                status: 401,
                code: "unauthorized",
                message: m(msg("You are no longer in this group.")),
              }),
            );
            return;
          }
          // A socket refused before opening may mean the cookie no longer counts; a fresh
          // snapshot says so with a status, where a socket only closes.
          if (!wasOpen) lastSeq = null;
          retry();
        };
      };

      void connect();
      return () => {
        closed = true;
        if (timer !== null) clearTimeout(timer);
        dropSocket();
      };
    },
    command: (groupId, command, requestId = newLanGroupRequestId()) =>
      request(route("/command", groupId), decodeCommandResult, { requestId, command }),
    create: unavailable,
    async join(input) {
      const invite = parsePageInvite(input.inviteUrl);
      if (invite === null) {
        throw new Error(
          m(msg("This invite link is incomplete. Ask the group owner for it again.")),
        );
      }
      const body: LanGroupJoinRequest = {
        inviteCode: invite.code,
        name: input.name,
        client: "browser",
        offersAi: false,
      };
      const result = await request(route("/join"), decodeJoinResult, body);
      return { groupId: result.groupId };
    },
    leave: unavailable,
    subscribePersonalAi: () => () => undefined,
    updatePersonalAi: unavailable,
    decidePersonalAi: unavailable,
    answerPersonalAi: unavailable,
  };
}
