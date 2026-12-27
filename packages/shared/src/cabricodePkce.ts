import { sha256 } from "@noble/hashes/sha2";
import * as Base64Url from "effect/encoding/Base64Url";

/** The `S256` challenge of RFC 7636. React Native has no `crypto.subtle` to make it with. */
export const pkceChallenge = (verifier: string): string =>
  Base64Url.encode(sha256(new TextEncoder().encode(verifier)));
