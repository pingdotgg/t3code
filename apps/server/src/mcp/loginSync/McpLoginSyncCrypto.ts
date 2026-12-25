// Seals MCP login grants and wraps the shared sync key to one environment's X25519 key.
// Keys and plaintext never go into logs or errors: a failed open is just `undefined`.
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect has no AES-GCM or X25519.
import * as NodeCrypto from "node:crypto";

const NONCE_BYTES = 12;
const TAG_BYTES = 16;
/** An X25519 public key as SPKI DER. */
const PUBLIC_KEY_BYTES = 44;
const WRAP_INFO = "t3-mcp-login-sync/wrap-key/v1";

export const sha256Hex = (data: Uint8Array | string): string =>
  NodeCrypto.createHash("sha256").update(data).digest("hex");

export const generateSyncKey = (): Uint8Array => new Uint8Array(NodeCrypto.randomBytes(32));

/** Names one approval, so its later refreshes are known to be the same login. */
export const newSignInId = (): string => NodeCrypto.randomUUID();

/** nonce || ciphertext || tag. `key` is 32 bytes; `aad` must match to open. */
export function seal(key: Uint8Array, plaintext: Uint8Array, aad: Uint8Array): Uint8Array {
  const nonce = NodeCrypto.randomBytes(NONCE_BYTES);
  const cipher = NodeCrypto.createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(aad);
  const body = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return new Uint8Array(Buffer.concat([nonce, body, cipher.getAuthTag()]));
}

export function open(key: Uint8Array, sealed: Uint8Array, aad: Uint8Array): Uint8Array | undefined {
  // GCM accepts shortened tags, so a truncated input must not reach it.
  if (sealed.length < NONCE_BYTES + TAG_BYTES) return undefined;
  try {
    const decipher = NodeCrypto.createDecipheriv(
      "aes-256-gcm",
      key,
      sealed.subarray(0, NONCE_BYTES),
      { authTagLength: TAG_BYTES },
    );
    decipher.setAAD(aad);
    decipher.setAuthTag(sealed.subarray(-TAG_BYTES));
    const body = decipher.update(sealed.subarray(NONCE_BYTES, -TAG_BYTES));
    return new Uint8Array(Buffer.concat([body, decipher.final()]));
  } catch {
    return undefined;
  }
}

/** X25519, the public key as SPKI DER and the private key as PKCS#8 DER. */
export function generateWrapKeyPair(): { publicKey: Uint8Array; privateKey: Uint8Array } {
  const pair = NodeCrypto.generateKeyPairSync("x25519", {
    publicKeyEncoding: { type: "spki", format: "der" },
    privateKeyEncoding: { type: "pkcs8", format: "der" },
  });
  return {
    publicKey: new Uint8Array(pair.publicKey),
    privateKey: new Uint8Array(pair.privateKey),
  };
}

/** The public half of a key from `generateWrapKeyPair`, in the same encoding. */
export function wrapPublicKey(privateKey: Uint8Array): Uint8Array {
  const own = NodeCrypto.createPrivateKey({
    key: Buffer.from(privateKey),
    format: "der",
    type: "pkcs8",
  });
  return new Uint8Array(NodeCrypto.createPublicKey(own).export({ type: "spki", format: "der" }));
}

const publicKeyFrom = (der: Uint8Array) =>
  NodeCrypto.createPublicKey({ key: Buffer.from(der), format: "der", type: "spki" });

/** The AES key both sides derive; the salt binds it to this ephemeral key and recipient. */
function wrappingKey(
  privateKey: NodeCrypto.KeyObject,
  publicKey: NodeCrypto.KeyObject,
  ephemeral: Uint8Array,
  recipient: Uint8Array,
): Uint8Array {
  const shared = NodeCrypto.diffieHellman({ privateKey, publicKey });
  const salt = Buffer.concat([ephemeral, recipient]);
  return new Uint8Array(NodeCrypto.hkdfSync("sha256", shared, salt, WRAP_INFO, 32));
}

/** ephemeral public key || sealed sync key. Throws when the recipient key is not X25519. */
export function wrapKey(recipientPublicKey: Uint8Array, syncKey: Uint8Array): Uint8Array {
  const ephemeral = NodeCrypto.generateKeyPairSync("x25519");
  const ephemeralPublic = ephemeral.publicKey.export({ type: "spki", format: "der" });
  const key = wrappingKey(
    ephemeral.privateKey,
    publicKeyFrom(recipientPublicKey),
    ephemeralPublic,
    recipientPublicKey,
  );
  return new Uint8Array(Buffer.concat([ephemeralPublic, seal(key, syncKey, ephemeralPublic)]));
}

export function unwrapKey(privateKey: Uint8Array, wrapped: Uint8Array): Uint8Array | undefined {
  try {
    const own = NodeCrypto.createPrivateKey({
      key: Buffer.from(privateKey),
      format: "der",
      type: "pkcs8",
    });
    const recipient = NodeCrypto.createPublicKey(own).export({ type: "spki", format: "der" });
    const ephemeral = wrapped.subarray(0, PUBLIC_KEY_BYTES);
    const key = wrappingKey(own, publicKeyFrom(ephemeral), ephemeral, recipient);
    return open(key, wrapped.subarray(PUBLIC_KEY_BYTES), ephemeral);
  } catch {
    return undefined;
  }
}
