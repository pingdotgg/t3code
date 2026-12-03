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
import * as CollectionStore from "./collectionStore.ts";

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

    return DeliverableService.of({
      list: Effect.fn("DeliverableService.list")(function* (input) {
        const items = yield* store.items();
        return { deliverables: applyFilters(items, input) } satisfies BotDeliverableListResult;
      }),
      subscribeList: (input) =>
        store.changes.pipe(
          Stream.map((current) => ({
            deliverables: applyFilters([...current.items.values()], input),
          })),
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
        return { deliverable } satisfies BotDeliverableIndexResult;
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
        return { deliverable } satisfies BotDeliverablePublishResult;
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
        return { deliverable } satisfies BotDeliverableRevokePublishResult;
      }),
      verifySignedToken: Effect.fn("DeliverableService.verifySignedToken")(function* (token) {
        const [encodedPayload, signature] = token.split(".");
        if (
          encodedPayload === undefined ||
          encodedPayload === "" ||
          signature === undefined ||
          signature === ""
        ) {
          return false;
        }
        const verified = yield* signer
          .verify(encodedPayload, signature)
          .pipe(Effect.orElseSucceed(() => false));
        if (!verified) return false;
        const decodedBytes = Base64Url.decode(encodedPayload);
        if (Result.isFailure(decodedBytes)) return false;
        const payload = parseSignedPayload(new TextDecoder().decode(decodedBytes.success));
        if (payload === null) return false;
        const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
        if (payload.expiresAtMs <= nowMs) return false;
        // A revoked deliverable fails immediately even while the signature is valid.
        const persisted = yield* store.find(payload.id as BotDeliverable["id"]);
        if (persisted === undefined) return false;
        if (persisted.visibility !== "signed_link") return false;
        return persisted.signedToken === token;
      }),
    });
  }),
);
