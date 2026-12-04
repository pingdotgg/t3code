import { sha256 } from "@noble/hashes/sha2";
import { EnvironmentId } from "@t3tools/contracts";
import * as Hex from "effect/encoding/Hex";

/**
 * The environment id of an account's own cloud sandbox. The relay and the sandbox wake worker
 * both derive it, so neither stores a mapping, and it doubles as the sandbox name: two creates
 * for one account collide instead of making two sandboxes.
 */
export const sandboxEnvironmentIdForUser = (userId: string): EnvironmentId =>
  EnvironmentId.make(`env-${Hex.encode(sha256(new TextEncoder().encode(userId))).slice(0, 24)}`);
