/**
 * The host's TLS identity for the E2EE tunnel: an ML-DSA-65 key kept in the secret store and a
 * self-signed certificate made from it at startup. Clients pin the key, not the certificate,
 * so the certificate's dates and serial never matter and it needs no renewal.
 */
import { spkiPin } from "@t3tools/shared/e2eeTunnel";
import * as Asn1 from "asn1js";
import * as Context from "effect/Context";
import * as KeyFormat from "effect/crypto/KeyFormat";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Signature from "effect/crypto/Signature";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";

const KEY_SECRET = "e2ee-tls-ml-dsa-65-key";
/** id-ml-dsa-65 (RFC 9881). */
const ML_DSA_65_OID = "2.16.840.1.101.3.4.3.18";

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

type HostKey = Signature.PrivateKey<Signature.MlDsa<65>>;

const generateKey = Signature.Signature.pipe(
  Effect.flatMap((signature) => signature.generateKeyPair(Signature.mlDsa65)),
  Effect.flatMap(({ privateKey }) => KeyFormat.encode(KeyFormat.pkcs8, privateKey)),
  Effect.orDie,
);

/** Reads the key, creating it on first use. */
const loadPrivateKey = Effect.fn("TlsIdentity.loadPrivateKey")(function* (
  secrets: ServerSecretStore.ServerSecretStore["Service"],
) {
  const stored = yield* secrets.get(KEY_SECRET);
  const pkcs8 = Option.isSome(stored)
    ? stored.value
    : yield* generateKey.pipe(
        Effect.tap((generated) => secrets.create(KEY_SECRET, generated)),
        // Another process may create the key first; then its key is the one to use.
        Effect.catchIf(ServerSecretStore.isSecretAlreadyExistsError, () =>
          secrets.get(KEY_SECRET).pipe(Effect.flatMap(Effect.fromOption)),
        ),
        Effect.orDie,
      );
  return yield* Effect.orDie(KeyFormat.decodePrivate(KeyFormat.pkcs8, Signature.mlDsa65, pkcs8));
});

// Untraced: a few steps of the spans that call it.
const spkiOf = Effect.fnUntraced(function* (privateKey: HostKey) {
  const signature = yield* Signature.Signature;
  return yield* KeyFormat.encode(KeyFormat.spki, yield* signature.publicKeyOf(privateKey));
}, Effect.orDie);

const pinForKey = (privateKey: HostKey) => Effect.map(spkiOf(privateKey), spkiPin);

/** What clients pin, for the parts of the server and CLI that need no certificate. */
export const loadPin = (secrets: ServerSecretStore.ServerSecretStore["Service"]) =>
  loadPrivateKey(secrets).pipe(Effect.flatMap(pinForKey));

const toPem = (label: string, der: ArrayBuffer) =>
  `-----BEGIN ${label}-----\n${Buffer.from(der)
    .toString("base64")
    .replace(/.{64}/g, "$&\n")}\n-----END ${label}-----\n`;

const algorithm = () =>
  new Asn1.Sequence({ value: [new Asn1.ObjectIdentifier({ value: ML_DSA_65_OID })] });

const name = () =>
  new Asn1.Sequence({
    value: [
      new Asn1.Set({
        value: [
          new Asn1.Sequence({
            value: [
              new Asn1.ObjectIdentifier({ value: "2.5.4.3" }),
              new Asn1.Utf8String({ value: "T3 Code environment" }),
            ],
          }),
        ],
      }),
    ],
  });

const time = (at: DateTime.Utc) => new Asn1.UTCTime({ valueDate: DateTime.toDate(at) });

const selfSign = Effect.fn("TlsIdentity.selfSign")(
  function* (privateKey: HostKey) {
    const signature = yield* Signature.Signature;
    const now = yield* DateTime.now;
    const serial = yield* (yield* SecureRandom.SecureRandom).randomBytes(16);
    // Positive, and never shortened for a leading zero.
    serial[0] = 0x7f;
    const publicKey = yield* spkiOf(privateKey);
    const tbs = new Asn1.Sequence({
      value: [
        new Asn1.Constructed({
          idBlock: { tagClass: 3, tagNumber: 0 },
          value: [new Asn1.Integer({ value: 2 })],
        }),
        new Asn1.Integer({ valueHex: serial }),
        algorithm(),
        name(),
        new Asn1.Sequence({
          value: [
            time(DateTime.subtract(now, { hours: 1 })),
            time(DateTime.add(now, { days: 365 })),
          ],
        }),
        name(),
        Asn1.fromBER(publicKey).result,
      ],
    });
    const signed = yield* signature.sign(privateKey, new Uint8Array(tbs.toBER()));
    return toPem(
      "CERTIFICATE",
      new Asn1.Sequence({
        value: [tbs, algorithm(), new Asn1.BitString({ valueHex: signed })],
      }).toBER(),
    );
  },
  Effect.mapError((cause) => new TlsIdentityError({ cause })),
);

/** The identity for a key: a certificate made from it now, and the pin clients check. */
export const fromPrivateKey = Effect.fn("TlsIdentity.fromPrivateKey")(function* (
  privateKey: HostKey,
) {
  return TlsIdentity.of({
    keyPem: yield* Effect.orDie(KeyFormat.encode(KeyFormat.pem(KeyFormat.pkcs8), privateKey)),
    certPem: yield* selfSign(privateKey),
    pin: yield* pinForKey(privateKey),
  });
});

export const layer = Layer.effect(
  TlsIdentity,
  ServerSecretStore.ServerSecretStore.pipe(
    Effect.flatMap(loadPrivateKey),
    Effect.flatMap(fromPrivateKey),
  ),
);
