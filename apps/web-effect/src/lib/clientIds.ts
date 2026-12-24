import { CommandId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";

/** A client-minted id: a random UUID, as apps/web mints, so two clients never collide. */
export const nextId = (prefix: string) =>
  Effect.sync(() => `${prefix}-${SecureRandom.uuidV4Unsafe()}`);

// The client mints these ids itself, so this is where they are branded. Wire ids are bare UUIDs.
const uuid = Effect.sync(() => SecureRandom.uuidV4Unsafe());
export const nextCommandId = Effect.map(uuid, CommandId.make);
export const nextMessageId = Effect.map(uuid, MessageId.make);
export const nextThreadId = Effect.map(uuid, ThreadId.make);
