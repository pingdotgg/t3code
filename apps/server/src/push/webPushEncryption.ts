// @effect-diagnostics-next-line nodeBuiltinImport:off -- Effect's crypto modules have no ECDH, HKDF or AES-GCM.
import * as NodeCrypto from "node:crypto";

const RECORD_SIZE = 4096;

/**
 * RFC 8291 Web Push encryption as a single `aes128gcm` record. The sender key pair and salt are
 * fresh per message; tests inject them to reproduce the RFC's vector.
 */
export function encryptWebPush(input: {
  readonly payload: Uint8Array;
  /** Receiver P-256 public key, uncompressed point, base64url. */
  readonly p256dh: string;
  /** Receiver authentication secret, base64url. */
  readonly auth: string;
  readonly senderPrivateKey?: Uint8Array;
  readonly salt?: Uint8Array;
}): Uint8Array {
  const receiverPublicKey = Buffer.from(input.p256dh, "base64url");
  const authSecret = Buffer.from(input.auth, "base64url");
  const sender = NodeCrypto.createECDH("prime256v1");
  if (input.senderPrivateKey) {
    sender.setPrivateKey(input.senderPrivateKey);
  } else {
    sender.generateKeys();
  }
  const senderPublicKey = sender.getPublicKey();
  const salt = input.salt ?? NodeCrypto.randomBytes(16);
  const ikm = Buffer.from(
    NodeCrypto.hkdfSync(
      "sha256",
      sender.computeSecret(receiverPublicKey),
      authSecret,
      Buffer.concat([Buffer.from("WebPush: info\0"), receiverPublicKey, senderPublicKey]),
      32,
    ),
  );
  const cek = NodeCrypto.hkdfSync("sha256", ikm, salt, "Content-Encoding: aes128gcm\0", 16);
  const nonce = NodeCrypto.hkdfSync("sha256", ikm, salt, "Content-Encoding: nonce\0", 12);
  const cipher = NodeCrypto.createCipheriv("aes-128-gcm", Buffer.from(cek), Buffer.from(nonce));
  const ciphertext = Buffer.concat([
    cipher.update(input.payload),
    // Padding delimiter of the last (and only) record.
    cipher.update(Uint8Array.of(2)),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
  const header = Buffer.alloc(21);
  Buffer.from(salt).copy(header, 0);
  header.writeUInt32BE(RECORD_SIZE, 16);
  header.writeUInt8(senderPublicKey.length, 20);
  return Buffer.concat([header, senderPublicKey, ciphertext]);
}
