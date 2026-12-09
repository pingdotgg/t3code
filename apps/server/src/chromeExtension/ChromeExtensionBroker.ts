import {
  type ChromeConnectedProfile,
  ChromeExtensionClientFrame,
  type ChromeExtensionCloseReason,
  ChromeExtensionError,
  type ChromeExtensionErrorReason,
  type ChromeExtensionOperation,
  type ChromeExtensionServerFrame,
  type ChromeTabId,
} from "@t3tools/contracts";
import {
  CHROME_EXTENSION_PROTOCOL_VERSION,
  CHROME_EXTENSION_SECRET_NAME,
} from "@t3tools/shared/chromeExtension";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SynchronizedRef from "effect/SynchronizedRef";

import { ServerSecretStore } from "../auth/ServerSecretStore.ts";
import { makeTreeBaselines, type TreeBaselines } from "../mcp/TreeBaselines.ts";
import { constantTimeEquals } from "../scheduledTasks/webhookVerification.ts";

const SECRET_BYTES = 32;
const HELLO_TIMEOUT = "10 seconds";
// The extension pings every 20 seconds; three missed pings mean it is gone.
const IDLE_TIMEOUT = "60 seconds";
const DEFAULT_TIMEOUT_MS = 15_000;
const RESPONSE_GRACE_MS = 1_000;
const MAX_DETAIL_CHARS = 500;

/** One connected native host, framed by the transport. */
export interface ChromeExtensionChannel {
  /** The next frame, or none once the peer is gone. */
  readonly receive: Effect.Effect<Option.Option<string>>;
  readonly send: (frame: string) => Effect.Effect<void>;
  readonly close: Effect.Effect<void>;
}

/** One connected browser profile, as agents and Settings name it. */
export interface ChromeProfileTarget extends ChromeConnectedProfile {
  /** Stable per extension install, so per browser profile; survives reconnects. */
  readonly key: string;
  readonly connectionId: number;
}

export interface ChromeExtensionBlob {
  readonly id: string;
  readonly bytes: Uint8Array;
}

export interface ChromeExtensionInvokeInput {
  readonly target: ChromeProfileTarget;
  readonly operation: ChromeExtensionOperation;
  readonly input: unknown;
  readonly timeoutMs?: number;
  /** Files the request names by id, sent ahead of it in pieces. */
  readonly blobs?: ReadonlyArray<ChromeExtensionBlob>;
}

// A multiple of 3, so the pieces' base64 joins into the whole file's; well under Chrome's 1 MB.
const BLOB_CHUNK_BYTES = 510 * 1024;

/** A file as the frames that carry it, each small enough for one native message. */
export const blobFrames = (
  blob: ChromeExtensionBlob,
  chunkBytes = BLOB_CHUNK_BYTES,
): ReadonlyArray<ChromeExtensionServerFrame> => {
  const count = Math.max(1, Math.ceil(blob.bytes.byteLength / chunkBytes));
  return Array.from({ length: count }, (_, index) => ({
    type: "blob" as const,
    id: blob.id,
    index,
    last: index === count - 1,
    data: Base64.encode(blob.bytes.subarray(index * chunkBytes, (index + 1) * chunkBytes)),
  }));
};

export interface ChromeCurrentTab {
  readonly profileKey: string;
  readonly tabId: ChromeTabId;
}

export class ChromeExtensionBroker extends Context.Service<
  ChromeExtensionBroker,
  {
    readonly status: Effect.Effect<{
      readonly connected: boolean;
      readonly extensionVersion: string | null;
      readonly profiles: ReadonlyArray<ChromeConnectedProfile>;
    }>;
    readonly profiles: Effect.Effect<ReadonlyArray<ChromeProfileTarget>>;
    /** The profile `name` (label or email) names; without one, the only one connected. */
    readonly resolveProfile: (
      operation: ChromeExtensionOperation,
      name: string | undefined,
    ) => Effect.Effect<ChromeProfileTarget, ChromeExtensionError>;
    readonly serve: (channel: ChromeExtensionChannel) => Effect.Effect<void>;
    readonly invoke: <A = unknown>(
      request: ChromeExtensionInvokeInput,
    ) => Effect.Effect<A, ChromeExtensionError>;
    /** The profile and tab a thread last opened or used. */
    readonly currentTab: (key: string) => Effect.Effect<ChromeCurrentTab | undefined>;
    readonly setCurrentTab: (key: string, tab: ChromeCurrentTab | undefined) => Effect.Effect<void>;
    /** Shows a thread's read of a tab against its last one, which the next read diffs against. */
    readonly readTree: TreeBaselines["read"];
    /** Drops every thread's baseline of a tab that closed. */
    readonly forgetTree: TreeBaselines["forgetTarget"];
    /** Lets every connected profile release a chat's tabs, ending Chrome's debugging banner. */
    readonly releaseChat: (chat: {
      readonly id: string;
      readonly title: string;
    }) => Effect.Effect<void>;
  }
>()("t3/chromeExtension/ChromeExtensionBroker") {}

interface Connection {
  readonly id: number;
  readonly version: string;
  readonly channel: ChromeExtensionChannel;
  /** Extensions from before profiles report none and share one key. */
  readonly profileKey: string;
  readonly label: string | undefined;
  readonly email: string | undefined;
  readonly browser: string;
  readonly userDataDir: string | undefined;
}

interface PendingRequest {
  readonly connectionId: number;
  readonly operation: ChromeExtensionOperation;
  readonly deferred: Deferred.Deferred<unknown, ChromeExtensionError>;
}

interface BrokerState {
  readonly connections: ReadonlyMap<number, Connection>;
  readonly pending: ReadonlyMap<string, PendingRequest>;
  readonly sequence: number;
}

const LEGACY_PROFILE_KEY = "legacy";
const DEFAULT_PROFILE_NAME = "Chrome profile";

const decodeFrame = Schema.decodeUnknownOption(Schema.fromJsonString(ChromeExtensionClientFrame));
const isChromeExtensionError = Schema.is(ChromeExtensionError);

type HelloFrame = Extract<ChromeExtensionClientFrame, { type: "hello" }>;

const nonEmpty = (value: string | undefined) => {
  const trimmed = value?.trim();
  return trimmed === undefined || trimmed === "" ? undefined : trimmed;
};

/** The macOS app name names channels (Chrome Beta, Arc) the extension's brand list cannot. */
const browserName = (hello: HelloFrame) => {
  const name = nonEmpty(hello.host?.app) ?? nonEmpty(hello.browser?.name) ?? "Chrome";
  const version = nonEmpty(hello.browser?.version);
  return version === undefined ? name : `${name} ${version}`;
};

/** Connected profiles in connection order, each with a name no other connected profile has. */
const profileTargets = (connections: Iterable<Connection>): ReadonlyArray<ChromeProfileTarget> => {
  const seen = new Map<string, number>();
  return [...connections]
    .sort((left, right) => left.id - right.id)
    .map((connection) => {
      const base = connection.label ?? connection.email ?? DEFAULT_PROFILE_NAME;
      const count = (seen.get(base.toLowerCase()) ?? 0) + 1;
      seen.set(base.toLowerCase(), count);
      return {
        key: connection.profileKey,
        connectionId: connection.id,
        profile: count === 1 ? base : `${base} (${count})`,
        ...(connection.email === undefined ? {} : { email: connection.email }),
        browser: connection.browser,
        extensionVersion: connection.version,
        ...(connection.userDataDir === undefined ? {} : { userDataDir: connection.userDataDir }),
      };
    });
};

const describeTargets = (targets: ReadonlyArray<ChromeProfileTarget>) =>
  targets
    .map((target) =>
      target.email === undefined || target.email === target.profile
        ? `"${target.profile}"`
        : `"${target.profile}" (${target.email})`,
    )
    .join(", ");

const pickProfile = (
  targets: ReadonlyArray<ChromeProfileTarget>,
  operation: ChromeExtensionOperation,
  name: string | undefined,
): ChromeProfileTarget | ChromeExtensionError => {
  if (targets.length === 0) return new ChromeExtensionError({ operation, reason: "not_connected" });
  const wanted = nonEmpty(name)?.toLowerCase();
  if (wanted !== undefined) {
    // Names are unique, so a name wins over an email two profiles may share.
    const named = targets.find((target) => target.profile.toLowerCase() === wanted);
    if (named !== undefined) return named;
    const matches = targets.filter((target) => target.email?.toLowerCase() === wanted);
    if (matches.length === 1) return matches[0]!;
    return new ChromeExtensionError({
      operation,
      reason: matches.length === 0 ? "profile_not_found" : "profile_ambiguous",
      detail: describeTargets(matches.length === 0 ? targets : matches),
    });
  }
  if (targets.length === 1) return targets[0]!;
  return new ChromeExtensionError({
    operation,
    reason: "profile_ambiguous",
    detail: describeTargets(targets),
  });
};

const encode = (frame: ChromeExtensionServerFrame) => JSON.stringify(frame);

const closeWith = (channel: ChromeExtensionChannel, reason: ChromeExtensionCloseReason) =>
  channel.send(encode({ type: "closed", reason })).pipe(Effect.andThen(channel.close));

export const make = Effect.gen(function* () {
  const secrets = yield* ServerSecretStore;
  const digest = yield* Digest.Digest;
  const state = yield* SynchronizedRef.make<BrokerState>({
    connections: new Map(),
    pending: new Map(),
    sequence: 0,
  });
  const currentTabs = yield* SynchronizedRef.make<ReadonlyMap<string, ChromeCurrentTab>>(new Map());
  const trees = makeTreeBaselines();

  // Created now so the native host can read it before the first connection.
  const secret = Base64Url.encode(
    yield* secrets.getOrCreateRandom(CHROME_EXTENSION_SECRET_NAME, SECRET_BYTES).pipe(Effect.orDie),
  );

  const release = (connectionId: number, reason: ChromeExtensionErrorReason) =>
    SynchronizedRef.modify(state, (current) => {
      const failed: PendingRequest[] = [];
      const pending = new Map(current.pending);
      for (const [id, entry] of pending) {
        if (entry.connectionId !== connectionId) continue;
        pending.delete(id);
        failed.push(entry);
      }
      const connections = new Map(current.connections);
      connections.delete(connectionId);
      return [failed, { ...current, connections, pending }] as const;
    }).pipe(
      Effect.flatMap((failed) =>
        Effect.forEach(
          failed,
          ({ deferred, operation }) =>
            Deferred.fail(deferred, new ChromeExtensionError({ operation, reason })),
          { discard: true },
        ),
      ),
    );

  const profiles = SynchronizedRef.get(state).pipe(
    Effect.map(({ connections }) => profileTargets(connections.values())),
  );

  const status = profiles.pipe(
    Effect.map((targets) => ({
      connected: targets.length > 0,
      extensionVersion: targets[0]?.extensionVersion ?? null,
      profiles: targets.map(({ key: _key, connectionId: _connectionId, ...profile }) => profile),
    })),
  );

  const resolveProfile = Effect.fn("ChromeExtensionBroker.resolveProfile")(function* (
    operation: ChromeExtensionOperation,
    name: string | undefined,
  ) {
    const picked = pickProfile(yield* profiles, operation, name);
    return isChromeExtensionError(picked) ? yield* picked : picked;
  });

  const updateProfile = (
    connectionId: number,
    frame: Extract<ChromeExtensionClientFrame, { type: "profile" }>,
  ) =>
    SynchronizedRef.update(state, (current) => {
      const connection = current.connections.get(connectionId);
      if (connection === undefined) return current;
      const connections = new Map(current.connections);
      connections.set(connectionId, {
        ...connection,
        label: nonEmpty(frame.label),
        email: nonEmpty(frame.email),
      });
      return { ...current, connections };
    });

  const settle = Effect.fn("ChromeExtensionBroker.settle")(function* (
    connectionId: number,
    frame: ChromeExtensionClientFrame,
  ) {
    if (frame.type !== "response") return;
    const entry = yield* SynchronizedRef.modify(state, (current) => {
      const found = current.pending.get(frame.id);
      if (found === undefined || found.connectionId !== connectionId) {
        return [undefined, current] as const;
      }
      const pending = new Map(current.pending);
      pending.delete(frame.id);
      return [found, { ...current, pending }] as const;
    });
    if (entry === undefined) return;
    if (frame.ok) {
      yield* Deferred.succeed(entry.deferred, frame.result);
      return;
    }
    const detail = frame.detail?.slice(0, MAX_DETAIL_CHARS);
    yield* Deferred.fail(
      entry.deferred,
      new ChromeExtensionError({
        operation: entry.operation,
        reason: frame.reason,
        ...(detail === undefined ? {} : { detail }),
      }),
    );
  });

  const serve = Effect.fn("ChromeExtensionBroker.serve")(function* (
    channel: ChromeExtensionChannel,
  ) {
    const first = Option.flatten(yield* channel.receive.pipe(Effect.timeoutOption(HELLO_TIMEOUT)));
    const hello = Option.flatMap(first, decodeFrame);
    if (Option.isNone(hello) || hello.value.type !== "hello") {
      return yield* closeWith(channel, "rejected");
    }
    if (hello.value.protocol !== CHROME_EXTENSION_PROTOCOL_VERSION) {
      return yield* closeWith(channel, "unsupported");
    }
    const accepted = yield* constantTimeEquals(hello.value.secret, secret).pipe(
      Effect.provideService(Digest.Digest, digest),
      Effect.orElseSucceed(() => false),
    );
    if (!accepted) return yield* closeWith(channel, "rejected");

    const greeting = hello.value;
    const version = greeting.version;
    const profileKey = greeting.profile?.key ?? LEGACY_PROFILE_KEY;
    // Every connection stays: each browser profile runs its own native host, and two profiles
    // sharing a key (a copied profile folder) are still two profiles the user can tell apart.
    const connection = yield* SynchronizedRef.modify(state, (current) => {
      const next: Connection = {
        id: current.sequence,
        version,
        channel,
        profileKey,
        label: nonEmpty(greeting.profile?.label),
        email: nonEmpty(greeting.profile?.email),
        browser: browserName(greeting),
        userDataDir: nonEmpty(greeting.host?.userDataDir),
      };
      return [
        next,
        {
          ...current,
          connections: new Map(current.connections).set(next.id, next),
          sequence: current.sequence + 1,
        },
      ] as const;
    });
    yield* Effect.logInfo("Chrome extension connected", { version, browser: connection.browser });

    const receive = (text: string) =>
      Option.match(decodeFrame(text), {
        onNone: () => Effect.void,
        onSome: (frame) =>
          frame.type === "ping"
            ? channel.send(encode({ type: "pong" }))
            : frame.type === "profile"
              ? updateProfile(connection.id, frame)
              : settle(connection.id, frame),
      });

    yield* Effect.gen(function* () {
      yield* channel.send(encode({ type: "ready" }));
      while (true) {
        const next = Option.flatten(
          yield* channel.receive.pipe(Effect.timeoutOption(IDLE_TIMEOUT)),
        );
        if (Option.isNone(next)) return;
        yield* receive(next.value);
      }
    }).pipe(
      Effect.ensuring(
        release(connection.id, "disconnected").pipe(
          Effect.andThen(channel.close),
          Effect.andThen(Effect.logInfo("Chrome extension disconnected")),
        ),
      ),
    );
  });

  const invoke = Effect.fn("ChromeExtensionBroker.invoke")(function* <A = unknown>(
    request: ChromeExtensionInvokeInput,
  ): Effect.fn.Return<A, ChromeExtensionError> {
    const { operation, target } = request;
    const timeoutMs = request.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const deferred = yield* Deferred.make<unknown, ChromeExtensionError>();
    const route = yield* SynchronizedRef.modify(state, (current) => {
      const connection = current.connections.get(target.connectionId);
      if (connection === undefined) return [undefined, current] as const;
      const id = `chrome-${current.sequence}`;
      const pending = new Map(current.pending);
      pending.set(id, { connectionId: connection.id, operation, deferred });
      return [
        { id, channel: connection.channel },
        { ...current, pending, sequence: current.sequence + 1 },
      ] as const;
    });
    if (route === undefined) {
      return yield* new ChromeExtensionError({ operation, reason: "disconnected" });
    }
    const removePending = SynchronizedRef.update(state, (current) => {
      if (!current.pending.has(route.id)) return current;
      const pending = new Map(current.pending);
      pending.delete(route.id);
      return { ...current, pending };
    });
    const frames = [
      ...(request.blobs ?? []).flatMap((blob) => blobFrames(blob)),
      { type: "request" as const, id: route.id, operation, input: request.input, timeoutMs },
    ];
    // A stop or a timeout ends the work in Chrome as well, between its steps.
    const cancel = route.channel.send(encode({ type: "cancel", id: route.id }));
    const result = yield* Effect.forEach(frames, (frame) => route.channel.send(encode(frame)), {
      discard: true,
    }).pipe(
      Effect.andThen(
        Deferred.await(deferred).pipe(Effect.timeoutOption(timeoutMs + RESPONSE_GRACE_MS)),
      ),
      Effect.onInterrupt(() => cancel),
      Effect.ensuring(removePending),
    );
    if (Option.isNone(result)) {
      yield* cancel;
      return yield* new ChromeExtensionError({ operation, reason: "timeout" });
    }
    return result.value as A;
  });

  const releaseChat = (chat: { readonly id: string; readonly title: string }) =>
    profiles.pipe(
      Effect.flatMap((targets) =>
        Effect.forEach(
          targets,
          (target) =>
            invoke({ target, operation: "release", input: { thread: chat } }).pipe(Effect.ignore),
          { concurrency: "unbounded", discard: true },
        ),
      ),
    );

  const currentTab = (key: string) =>
    SynchronizedRef.get(currentTabs).pipe(Effect.map((tabs) => tabs.get(key)));

  const setCurrentTab = (key: string, tab: ChromeCurrentTab | undefined) =>
    SynchronizedRef.update(currentTabs, (tabs) => {
      const known = tabs.get(key);
      if (known?.profileKey === tab?.profileKey && known?.tabId === tab?.tabId) return tabs;
      const next = new Map(tabs);
      if (tab === undefined) next.delete(key);
      else next.set(key, tab);
      return next;
    });

  return ChromeExtensionBroker.of({
    status,
    profiles,
    resolveProfile,
    serve,
    invoke,
    currentTab,
    setCurrentTab,
    readTree: trees.read,
    forgetTree: trees.forgetTarget,
    releaseChat,
  });
});

export const layer = Layer.effect(ChromeExtensionBroker, make);
