import { sha256 } from "@noble/hashes/sha2";
import { EnvironmentId } from "@t3tools/contracts";
import * as Hex from "effect/encoding/Hex";

/**
 * The environment id of an account's own cloud sandbox. The relay and the sandbox wake worker
 * both derive it, so neither stores a mapping. It doubles as the sandbox name, which the wake
 * worker's `getOrCreate` converges on, so concurrent ensures for one account make one sandbox.
 */
export const sandboxEnvironmentIdForUser = (userId: string): EnvironmentId =>
  EnvironmentId.make(`env-${Hex.encode(sha256(new TextEncoder().encode(userId))).slice(0, 24)}`);
