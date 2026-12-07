// Web Push message encryption (RFC 8291, aes128gcm per RFC 8188) and VAPID (RFC 8292) with
// node:crypto only, so the server pushes straight to a browser's push service.
// @effect-diagnostics nodeBuiltinImport:off -- Web Push needs raw ECDH, HKDF and AES-GCM.
import * as NodeCrypto from "node:crypto";

const P256_PRIVATE_KEY_BYTES = 32;
const RECORD_SIZE = 4096;
// A single record holds the payload: header (86 bytes), padding delimiter and AES-GCM tag fit beside it.
export const WEB_PUSH_MAX_PLAINTEXT_BYTES = RECORD_SIZE - 86 - 1 - 16;
// RFC 8292 allows at most 24 hours; push services reject an `exp` that far out with clock skew.
const VAPID_TOKEN_LIFETIME_SECONDS = 12 * 60 * 60;

export interface VapidKeyPair {
  /** Uncompressed P-256 point, 65 bytes; the browser's `applicationServerKey`. */
  readonly publicKey: Buffer;
  readonly privateKey: Buffer;
}

/** The key pair for a stored private key; throws when the bytes are not a valid P-256 scalar. */
export function vapidKeyPairFromPrivateKey(privateKey: Uint8Array): VapidKeyPair {
  if (privateKey.length !== P256_PRIVATE_KEY_BYTES) {
    throw new Error(`A VAPID private key has ${P256_PRIVATE_KEY_BYTES} bytes.`);
  }
  const ecdh = NodeCrypto.createECDH("prime256v1");
  ecdh.setPrivateKey(Buffer.from(privateKey));
  return { publicKey: ecdh.getPublicKey(), privateKey: Buffer.from(privateKey) };
}

const hmac = (key: Uint8Array, ...data: ReadonlyArray<Uint8Array>) => {
  const mac = NodeCrypto.createHmac("sha256", key);
  for (const chunk of data) mac.update(chunk);
  return mac.digest();
};

export interface WebPushEncryptionInput {
  readonly plaintext: Uint8Array;
  /** The subscription's `p256dh` key, an uncompressed P-256 point. */
  readonly userAgentPublicKey: Uint8Array;
  /** The subscription's `auth` secret, 16 bytes. */
  readonly authSecret: Uint8Array;
  /** Fixed only by tests; a fresh random salt otherwise. */
  readonly salt?: Uint8Array;
  /** Fixed only by tests; a fresh ephemeral key otherwise. */
  readonly applicationServerPrivateKey?: Uint8Array;
}

/** The aes128gcm body of a push message: header with salt and sender key, then one record. */
export function encryptWebPushPayload(input: WebPushEncryptionInput): Buffer {
  if (input.plaintext.length > WEB_PUSH_MAX_PLAINTEXT_BYTES) {
    throw new Error(`A push payload holds at most ${WEB_PUSH_MAX_PLAINTEXT_BYTES} bytes.`);
  }
  const salt = Buffer.from(input.salt ?? NodeCrypto.randomBytes(16));
  const ecdh = NodeCrypto.createECDH("prime256v1");
  if (input.applicationServerPrivateKey === undefined) ecdh.generateKeys();
  else ecdh.setPrivateKey(Buffer.from(input.applicationServerPrivateKey));
  const asPublic = ecdh.getPublicKey();
  const uaPublic = Buffer.from(input.userAgentPublicKey);
  const ecdhSecret = ecdh.computeSecret(uaPublic);

  const prkKey = hmac(input.authSecret, ecdhSecret);
  const keyInfo = Buffer.concat([Buffer.from("WebPush: info\0"), uaPublic, asPublic]);
  const ikm = hmac(prkKey, keyInfo, Buffer.of(1));
  const prk = hmac(salt, ikm);
  const cek = hmac(prk, Buffer.from("Content-Encoding: aes128gcm\0"), Buffer.of(1)).subarray(0, 16);
  const nonce = hmac(prk, Buffer.from("Content-Encoding: nonce\0"), Buffer.of(1)).subarray(0, 12);

  const cipher = NodeCrypto.createCipheriv("aes-128-gcm", cek, nonce);
  const ciphertext = Buffer.concat([
    cipher.update(input.plaintext),
    // The last (and only) record ends with the 0x02 delimiter and no padding.
    cipher.update(Buffer.of(2)),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
  const recordSize = Buffer.alloc(4);
  recordSize.writeUInt32BE(RECORD_SIZE);
  return Buffer.concat([salt, recordSize, Buffer.of(asPublic.length), asPublic, ciphertext]);
}

/** The `Authorization` header value for one push service origin. */
export function vapidAuthorization(input: {
  readonly keys: VapidKeyPair;
  /** The push endpoint; its origin is the token's audience. */
  readonly endpoint: string;
  /** The server owner's contact; left out of the token when none is configured. */
  readonly subject: string | undefined;
  readonly nowSeconds: number;
}): string {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const signingInput = `${encode({ typ: "JWT", alg: "ES256" })}.${encode({
    aud: new URL(input.endpoint).origin,
    exp: input.nowSeconds + VAPID_TOKEN_LIFETIME_SECONDS,
    ...(input.subject === undefined ? {} : { sub: input.subject }),
  })}`;
  const privateKey = NodeCrypto.createPrivateKey({
    key: {
      kty: "EC",
      crv: "P-256",
      d: input.keys.privateKey.toString("base64url"),
      x: input.keys.publicKey.subarray(1, 33).toString("base64url"),
      y: input.keys.publicKey.subarray(33, 65).toString("base64url"),
    },
    format: "jwk",
  });
  // JWS ES256 wants the raw r || s signature, not DER.
  const signature = NodeCrypto.sign("sha256", Buffer.from(signingInput), {
    key: privateKey,
    dsaEncoding: "ieee-p1363",
  });
  return `vapid t=${signingInput}.${signature.toString("base64url")}, k=${input.keys.publicKey.toString("base64url")}`;
}
