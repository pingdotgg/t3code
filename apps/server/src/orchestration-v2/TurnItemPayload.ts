import { OrchestrationV2TurnItemJson, hasUnknownUnionTag } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const parseJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const parseJsonSync = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const decodeTurnItemJson = Schema.decodeUnknownEffect(OrchestrationV2TurnItemJson);
const decodeTurnItemJsonSync = Schema.decodeUnknownSync(OrchestrationV2TurnItemJson);
const isUnknownTurnItemJson = hasUnknownUnionTag(OrchestrationV2TurnItemJson.members, "type");
const warnedUnknownTurnItemTypes = new Set<string>();

const asNotice = (raw: Record<string, unknown>) => {
  const inProgress =
    raw.status === "idle" ||
    raw.status === "pending" ||
    raw.status === "running" ||
    raw.status === "waiting";
  return {
    ...raw,
    type: "system_notice",
    status: inProgress ? "cancelled" : raw.status,
    message: `This item (${String(raw.type)}) was recorded by a newer version of T3 Code and can't be shown here.`,
  };
};

/**
 * Rows written by a newer server can carry item types this one lacks; one such row must not make
 * the whole thread unreadable. It reads as a notice that keeps the row's place, and the stored row
 * is left as is. Malformed rows of known types still fail.
 */
export const decodeTurnItemPayload = Effect.fnUntraced(function* (payload: string) {
  const parsed = yield* parseJson(payload);
  if (!isUnknownTurnItemJson(parsed)) return yield* decodeTurnItemJson(parsed);
  const raw = parsed as Record<string, unknown>;
  const unknownType = String(raw.type);
  if (!warnedUnknownTurnItemTypes.has(unknownType)) {
    warnedUnknownTurnItemTypes.add(unknownType);
    yield* Effect.logWarning("Showing turn items of an unknown type as notices", {
      type: unknownType,
      firstItemId: raw.id,
    });
  }
  return yield* decodeTurnItemJson(asNotice(raw));
});

/** `decodeTurnItemPayload` for synchronous loops: it throws instead of failing and does not log. */
export const decodeTurnItemPayloadSync = (payload: string) => {
  const parsed = parseJsonSync(payload);
  return decodeTurnItemJsonSync(
    isUnknownTurnItemJson(parsed) ? asNotice(parsed as Record<string, unknown>) : parsed,
  );
};
