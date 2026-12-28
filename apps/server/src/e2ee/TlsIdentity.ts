/**
 * The host's TLS identity for the E2EE tunnel: a P-256 key kept in the secret store and a
 * self-signed certificate made from it at startup. Clients pin the key, not the certificate,
 * so the certificate's dates and serial never matter and it needs no renewal.
 */
import { spkiPin } from "@t3tools/shared/e2eeTunnel";
import * as Asn1 from "asn1js";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect has no EC key or X.509 support.
import * as NodeCrypto from "node:crypto";
import * as Pkijs from "pkijs";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";

const KEY_SECRET = "e2ee-tls-key-v1";

export class TlsIdentityError extends Schema.TaggedError<TlsIdentityError>()("TlsIdentityError", {
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return "Could not create the E2EE tunnel certificate.";
  }
}

export class TlsIdentity extends Context.Service<
  TlsIdentity,
  {
    readonly keyPem: string;
    readonly certPem: string;
    /** What clients pin; see `spkiPin`. */
    readonly pin: string;
  }
>()("t3/e2ee/TlsIdentity") {}

const generatePkcs8 = () =>
  NodeCrypto.generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({
    type: "pkcs8",
    format: "der",
  });

/** Reads the key, creating it on first use. Also used by the CLI to put the pin in pairing links. */
export const loadPrivateKey = Effect.fn("TlsIdentity.loadPrivateKey")(function* (
  secrets: ServerSecretStore.ServerSecretStore["Service"],
) {
  const toKey = (pkcs8: Uint8Array) =>
    NodeCrypto.createPrivateKey({ key: Buffer.from(pkcs8), format: "der", type: "pkcs8" });
  const stored = yield* secrets.get(KEY_SECRET);
  if (Option.isSome(stored)) return toKey(stored.value);
  const generated = generatePkcs8();
  // Another process may create the key first; then its key is the one to use.
  return toKey(
    yield* secrets.create(KEY_SECRET, generated).pipe(
      Effect.as<Uint8Array>(generated),
      Effect.catchIf(ServerSecretStore.isSecretAlreadyExistsError, () =>
        secrets.get(KEY_SECRET).pipe(Effect.flatMap(Effect.fromOption)),
      ),
      Effect.orDie,
    ),
  );
});

export const pinForKey = (privateKey: NodeCrypto.KeyObject): string =>
  spkiPin(NodeCrypto.createPublicKey(privateKey).export({ type: "spki", format: "der" }));

const toPem = (label: string, der: ArrayBuffer) =>
  `-----BEGIN ${label}-----\n${Buffer.from(der)
    .toString("base64")
    .replace(/.{64}/g, "$&\n")}\n-----END ${label}-----\n`;

const ECDSA_P256 = { name: "ECDSA", namedCurve: "P-256" } as const;

const selfSign = (privateKey: NodeCrypto.KeyObject, now: DateTime.Utc) =>
  Effect.tryPromise({
    try: async () => {
      const subtle = NodeCrypto.webcrypto.subtle;
      const signingKey = await subtle.importKey(
        "pkcs8",
        privateKey.export({ type: "pkcs8", format: "der" }),
        ECDSA_P256,
        false,
        ["sign"],
      );
      const publicKey = await subtle.importKey(
        "spki",
        NodeCrypto.createPublicKey(privateKey).export({ type: "spki", format: "der" }),
        ECDSA_P256,
        true,
        ["verify"],
      );
      const name = new Pkijs.AttributeTypeAndValue({
        type: "2.5.4.3",
        value: new Asn1.Utf8String({ value: "T3 Code environment" }),
      });
      const certificate = new Pkijs.Certificate();
      certificate.version = 2;
      certificate.serialNumber = new Asn1.Integer({
        valueHex: NodeCrypto.randomBytes(16).fill(0x7f, 0, 1),
      });
      certificate.issuer.typesAndValues.push(name);
      certificate.subject.typesAndValues.push(name);
      certificate.notBefore.value = DateTime.toDate(DateTime.subtract(now, { hours: 1 }));
      certificate.notAfter.value = DateTime.toDate(DateTime.add(now, { days: 365 }));
      await certificate.subjectPublicKeyInfo.importKey(publicKey, cryptoEngine);
      await certificate.sign(signingKey, "SHA-256", cryptoEngine);
      return toPem("CERTIFICATE", certificate.toSchema().toBER());
    },
    catch: (cause) => new TlsIdentityError({ cause }),
  });

const cryptoEngine = new Pkijs.CryptoEngine({ name: "node", crypto: NodeCrypto.webcrypto });

/** The identity for a key: a certificate made from it now, and the pin clients check. */
export const fromPrivateKey = Effect.fn("TlsIdentity.fromPrivateKey")(function* (
  privateKey: NodeCrypto.KeyObject,
) {
  const certPem = yield* selfSign(privateKey, yield* DateTime.now);
  return TlsIdentity.of({
    keyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    certPem,
    pin: pinForKey(privateKey),
  });
});

export const layer = Layer.effect(
  TlsIdentity,
  ServerSecretStore.ServerSecretStore.pipe(
    Effect.flatMap(loadPrivateKey),
    Effect.flatMap(fromPrivateKey),
  ),
);
