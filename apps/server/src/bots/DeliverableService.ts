// Deliverables as first-class results: a versioned index of what a bot
// produced, project-visible by default. Signed links are a separate, revocable
// opt-in and reuse the server's asset signing key; no custom crypto here.
import {
  BotDeliverableError,
  isSafeDeliverableFilePath,
  BotDeliverable,
  type BotDeliverableIndexInput,
  type BotDeliverableIndexResult,
  type BotDeliverableListInput,
  type BotDeliverableListResult,
  type BotDeliverablePublishInput,
  type BotDeliverablePublishResult,
  type BotDeliverableRevokePublishInput,
  type BotDeliverableRevokePublishResult,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as AssetSigner from "../assets/AssetSigner.ts";
import * as ServerConfig from "../config.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import { resolveLocalOrigin } from "../startupAccess.ts";
import * as CollectionStore from "./collectionStore.ts";

/** The bearer token never leaves the server in list or mutation results. */
const stripSignedToken = (deliverable: BotDeliverable): BotDeliverable => {
  const { signedToken: _dropped, ...rest } = deliverable;
  return rest as BotDeliverable;
};

export const DELIVERABLE_ROUTE_PREFIX = "/api/bot-deliverables";

const MIN_TTL_SECONDS = 60;
const MAX_TTL_SECONDS = 7 * 24 * 60 * 60;
const DEFAULT_TTL_SECONDS = 3600;

const deliverableError = (message: string, deliverableId?: string) =>
  new BotDeliverableError({
    message,
    ...(deliverableId === undefined ? {} : { deliverableId }),
  });

export class DeliverableService extends Context.Service<
  DeliverableService,
  {
    readonly list: (
      input: BotDeliverableListInput,
    ) => Effect.Effect<BotDeliverableListResult, BotDeliverableError>;
    readonly subscribeList: (
      input: BotDeliverableListInput,
    ) => Stream.Stream<BotDeliverableListResult, BotDeliverableError>;
    readonly index: (
      input: BotDeliverableIndexInput,
    ) => Effect.Effect<BotDeliverableIndexResult, BotDeliverableError>;
    readonly publish: (
      input: BotDeliverablePublishInput,
    ) => Effect.Effect<BotDeliverablePublishResult, BotDeliverableError>;
    readonly revokePublish: (
      input: BotDeliverableRevokePublishInput,
    ) => Effect.Effect<BotDeliverableRevokePublishResult, BotDeliverableError>;
    readonly verifySignedToken: (token: string) => Effect.Effect<boolean, BotDeliverableError>;
    /**
     * Route-facing resolution: a valid, unexpired, unrevoked token yields the
     * deliverable and the item to serve. Anything else is null, so the route
     * can answer one uniform 404 without leaking which part failed.
     */
    readonly resolveSignedDeliverable: (
      token: string,
    ) => Effect.Effect<{ readonly deliverable: BotDeliverable } | null, BotDeliverableError>;
  }
>()("simplycode/bots/DeliverableService") {}

const decodeDeliverable = Schema.decodeUnknownEffect(BotDeliverable);
const utf8 = (value: string) => new TextEncoder().encode(value);

const SignedPayload = Schema.Struct({
  v: Schema.Literal(1),
  kind: Schema.Literal("bot-deliverable"),
  id: Schema.String,
  projectId: Schema.String,
  version: Schema.Int,
  expiresAtMs: Schema.Number,
});
type SignedPayload = typeof SignedPayload.Type;
const SignedPayloadJson = Schema.fromJsonString(SignedPayload);
const encodeSignedPayload = Schema.encodeSync(SignedPayloadJson);
const decodeSignedPayload = Schema.decodeUnknownSync(SignedPayloadJson);

const parseSignedPayload = (text: string): SignedPayload | null => {
  try {
    return decodeSignedPayload(text);
  } catch {
    return null;
  }
};

const isoFromEpochMs = (ms: number): string => {
  const dateTime = DateTime.make(ms);
  return Option.isSome(dateTime) ? DateTime.formatIso(dateTime.value) : "";
};

export const layer = Layer.effect(
  DeliverableService,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const path = yield* Path.Path;
    const settings = yield* ServerSettings.ServerSettingsService;
    const projects = yield* ProjectStore.ProjectStoreV2;
    const signer = yield* AssetSigner.AssetSigner;
    const store = yield* CollectionStore.makeCollectionStore({
      directory: path.join(config.baseDir, "deliverables"),
      kind: "deliverable",
      decode: decodeDeliverable,
      decodeId: (value) => (value.trim().length > 0 ? (value as BotDeliverable["id"]) : undefined),
    });

    const requireEnabled = Effect.fn("DeliverableService.requireEnabled")(function* () {
      const current = yield* settings.getSettings.pipe(
        Effect.mapError((error) => deliverableError(error.message)),
      );
      if (!current.botDeliverablesEnabled) {
        return yield* deliverableError(
          "Bot deliverables are off. Turn on the bot deliverables lab first.",
        );
      }
    });

    const applyFilters = (items: ReadonlyArray<BotDeliverable>, input: BotDeliverableListInput) =>
      items
        .filter(
          (deliverable) =>
            input.projectId === undefined || deliverable.projectId === input.projectId,
        )
        .filter(
          (deliverable) =>
            input.botId === undefined || deliverable.provenance.botId === input.botId,
        )
        .filter(
          (deliverable) =>
            input.kind === undefined || deliverable.items.some((item) => item.kind === input.kind),
        )
        .toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt));

    /** Shared token verification: valid signature, well-formed payload, unexpired, unrevoked. */
    const verifyPayload = Effect.fnUntraced(function* (token: string) {
      const [encodedPayload, signature] = token.split(".");
      if (
        encodedPayload === undefined ||
        encodedPayload === "" ||
        signature === undefined ||
        signature === ""
      ) {
        return null;
      }
      const verified = yield* signer
        .verify(encodedPayload, signature)
        .pipe(Effect.orElseSucceed(() => false));
      if (!verified) return null;
      const decodedBytes = Base64Url.decode(encodedPayload);
      if (Result.isFailure(decodedBytes)) return null;
      const payload = parseSignedPayload(new TextDecoder().decode(decodedBytes.success));
      if (payload === null) return null;
      const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
      if (payload.expiresAtMs <= nowMs) return null;
      // A revoked deliverable fails immediately even while the signature is valid.
      const persisted = yield* store.find(payload.id as BotDeliverable["id"]);
      if (persisted === undefined) return null;
      if (persisted.visibility !== "signed_link") return null;
      if (persisted.signedToken !== token) return null;
      return { payload, persisted };
    });

    return DeliverableService.of({
      list: Effect.fn("DeliverableService.list")(function* (input) {
        const items = yield* store.items();
        return {
          deliverables: applyFilters(items, input).map(stripSignedToken),
        } satisfies BotDeliverableListResult;
      }),
      subscribeList: (input) =>
        store.changes.pipe(
          Stream.map((current) => ({
            deliverables: applyFilters([...current.items.values()], input).map(stripSignedToken),
          })),
        ),
      resolveSignedDeliverable: Effect.fn("DeliverableService.resolveSignedDeliverable")(
        function* (token) {
          const verified = yield* verifyPayload(token);
          if (verified === null) return null;
          return { deliverable: verified.persisted };
        },
      ),
      index: Effect.fn("DeliverableService.index")(function* (input) {
        yield* requireEnabled();
        const project = yield* projects
          .get(input.projectId)
          .pipe(Effect.mapError((error) => deliverableError(error.message)));
        if (Option.isNone(project)) {
          return yield* deliverableError(`Project ${input.projectId} does not exist.`);
        }
        for (const item of input.items) {
          if (item.kind === "file" && !isSafeDeliverableFilePath(item.reference)) {
            return yield* deliverableError(
              `File item "${item.label}" has a path outside the project.`,
            );
          }
        }
        const items = yield* store.items();
        const existing = items
          .filter(
            (deliverable) =>
              deliverable.projectId === input.projectId &&
              deliverable.logicalKey === input.logicalKey,
          )
          .toSorted((a, b) => b.version - a.version)[0];
        const now = DateTime.formatIso(yield* DateTime.now);
        const deliverable: BotDeliverable = {
          id: yield* store.allocateId(input.logicalKey),
          logicalKey: input.logicalKey,
          projectId: input.projectId,
          title: input.title,
          version: existing === undefined ? 1 : existing.version + 1,
          provenance: input.provenance,
          items: [...input.items],
          // Every deliverable starts project-visible; a signed link is a
          // separate, explicit publish step.
          visibility: "project",
          createdAt: now,
          updatedAt: now,
        };
        yield* store
          .write(deliverable)
          .pipe(Effect.mapError((error) => deliverableError(error.message)));
        return { deliverable: stripSignedToken(deliverable) } satisfies BotDeliverableIndexResult;
      }),
      publish: Effect.fn("DeliverableService.publish")(function* (input) {
        yield* requireEnabled();
        const existing = yield* store.find(input.id);
        if (existing === undefined) {
          return yield* deliverableError("Deliverable not found.", input.id);
        }
        const ttlSeconds = Math.min(
          MAX_TTL_SECONDS,
          Math.max(MIN_TTL_SECONDS, input.ttlSeconds ?? DEFAULT_TTL_SECONDS),
        );
        const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
        const expiresAtMs = nowMs + ttlSeconds * 1000;
        const payload: SignedPayload = {
          v: 1,
          kind: "bot-deliverable",
          id: existing.id,
          projectId: existing.projectId,
          version: existing.version,
          expiresAtMs,
        };
        const encodedPayload = Base64Url.encode(utf8(encodeSignedPayload(payload)));
        const signature = yield* signer
          .sign(encodedPayload)
          .pipe(Effect.mapError((error) => deliverableError(error.message, input.id)));
        const now = DateTime.formatIso(yield* DateTime.now);
        const deliverable: BotDeliverable = {
          ...existing,
          visibility: "signed_link",
          signedToken: `${encodedPayload}.${signature}`,
          signedExpiresAt: isoFromEpochMs(expiresAtMs),
          updatedAt: now,
        };
        yield* store
          .write(deliverable)
          .pipe(Effect.mapError((error) => deliverableError(error.message)));
        // The bearer link is surfaced exactly once, here; it is never in the
        // read model. A configured port of 0 means the server has no stable
        // origin yet, so the path alone is the honest answer.
        const token = `${encodedPayload}.${signature}`;
        const signedUrl =
          config.port === 0
            ? `${DELIVERABLE_ROUTE_PREFIX}/${token}`
            : `${resolveLocalOrigin(config.host, config.port)}${DELIVERABLE_ROUTE_PREFIX}/${token}`;
        return {
          deliverable: stripSignedToken(deliverable),
          signedUrl,
        } satisfies BotDeliverablePublishResult;
      }),
      revokePublish: Effect.fn("DeliverableService.revokePublish")(function* (input) {
        const existing = yield* store.find(input.id);
        if (existing === undefined) {
          return yield* deliverableError("Deliverable not found.", input.id);
        }
        const now = DateTime.formatIso(yield* DateTime.now);
        const {
          signedToken: _droppedToken,
          signedExpiresAt: _droppedExpiry,
          ...projectVisible
        } = existing;
        const deliverable: BotDeliverable = {
          ...projectVisible,
          visibility: "project",
          updatedAt: now,
        };
        yield* store
          .write(deliverable)
          .pipe(Effect.mapError((error) => deliverableError(error.message)));
        return {
          deliverable: stripSignedToken(deliverable),
        } satisfies BotDeliverableRevokePublishResult;
      }),
      verifySignedToken: Effect.fn("DeliverableService.verifySignedToken")(function* (token) {
        return (yield* verifyPayload(token)) !== null;
      }),
    });
  }),
);
