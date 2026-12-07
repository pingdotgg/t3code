// @effect-diagnostics nodeBuiltinImport:off - The group port's certificate and pinned TLS client use node:crypto and node:tls directly.
import * as Schema from "effect/Schema";
import * as DateTime from "effect/DateTime";
import * as NodeCrypto from "node:crypto";
import type * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import type * as NodeStream from "node:stream";
import * as NodeTls from "node:tls";

import { isLanAddress } from "./network.ts";

/**
 * The group port's self-signed certificate, written as DER by hand because the repo has no
 * certificate library. ECDSA P-256, valid 10 years. Members pin the SHA-256 of its public key, so
 * re-signing for a new LAN address keeps the link's fingerprint.
 */
const der = (tag: number, content: Buffer): Buffer => {
  const length = content.length;
  if (length < 0x80) return Buffer.concat([Buffer.from([tag, length]), content]);
  const bytes: Array<number> = [];
  for (let rest = length; rest > 0; rest = Math.floor(rest / 256)) bytes.unshift(rest % 256);
  return Buffer.concat([Buffer.from([tag, 0x80 | bytes.length, ...bytes]), content]);
};
const sequence = (...items: ReadonlyArray<Buffer>) => der(0x30, Buffer.concat(items));
const oid = (dotted: string) => {
  const [first = 0, second = 0, ...rest] = dotted.split(".").map(Number);
  const bytes = [first * 40 + second];
  for (const part of rest) {
    const chunk = [part % 128];
    for (let value = Math.floor(part / 128); value > 0; value = Math.floor(value / 128)) {
      chunk.unshift((value % 128) | 0x80);
    }
    bytes.push(...chunk);
  }
  return der(0x06, Buffer.from(bytes));
};
// DER wants the shortest form: no leading zero bytes, except one before a high bit.
const positiveInteger = (bytes: Buffer) => {
  let start = 0;
  while (start < bytes.length - 1 && bytes[start] === 0) start += 1;
  const minimal = bytes.subarray(start);
  return der(0x02, (minimal[0] ?? 0) & 0x80 ? Buffer.concat([Buffer.from([0]), minimal]) : minimal);
};
const time = (date: DateTime.Utc) => {
  const digits = DateTime.formatIso(date).replace(/[-:T]/g, "").slice(0, 14);
  // UTCTime until 2049, GeneralizedTime after (RFC 5280, 4.1.2.5).
  return DateTime.getPartUtc(date, "year") < 2050
    ? der(0x17, Buffer.from(`${digits.slice(2)}Z`))
    : der(0x18, Buffer.from(`${digits}Z`));
};
const extension = (id: string, critical: boolean, value: Buffer) =>
  sequence(oid(id), ...(critical ? [der(0x01, Buffer.from([0xff]))] : []), der(0x04, value));

const ECDSA_WITH_SHA256 = "1.2.840.10045.4.3.2";
const COMMON_NAME = "2.5.4.3";
const SUBJECT_ALT_NAME = "2.5.29.17";
const BASIC_CONSTRAINTS = "2.5.29.19";
const KEY_USAGE = "2.5.29.15";
const EXTENDED_KEY_USAGE = "2.5.29.37";
const SERVER_AUTH = "1.3.6.1.5.5.7.3.1";
const VALID_YEARS = 10;

const ipv4Bytes = (address: string) => Buffer.from(address.split(".").map(Number));
const isDnsName = (name: string) =>
  /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/i.test(name);

export interface CertificateInput {
  /** PKCS#8 PEM. */
  readonly privateKeyPem: string;
  readonly ipAddresses: ReadonlyArray<string>;
  readonly dnsNames: ReadonlyArray<string>;
  /** 16 random bytes. */
  readonly serial: Uint8Array;
  readonly now: DateTime.Utc;
}

export const generatePrivateKeyPem = (): string =>
  NodeCrypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" })
    .privateKey.export({ type: "pkcs8", format: "pem" })
    .toString();

export function signCertificate(input: CertificateInput): string {
  const privateKey = NodeCrypto.createPrivateKey(input.privateKeyPem);
  const spki = NodeCrypto.createPublicKey(privateKey).export({ type: "spki", format: "der" });
  const name = sequence(
    der(0x31, sequence(oid(COMMON_NAME), der(0x0c, Buffer.from("T3 Code LAN group")))),
  );
  const altNames = Buffer.concat([
    ...input.dnsNames.filter(isDnsName).map((dns) => der(0x82, Buffer.from(dns))),
    ...input.ipAddresses.filter((ip) => NodeNet.isIPv4(ip)).map((ip) => der(0x87, ipv4Bytes(ip))),
  ]);
  const algorithm = sequence(oid(ECDSA_WITH_SHA256));
  const tbs = sequence(
    der(0xa0, der(0x02, Buffer.from([2]))),
    positiveInteger(Buffer.from(input.serial)),
    algorithm,
    name,
    // An hour early, for clocks slightly behind the host's.
    sequence(
      time(DateTime.subtract(input.now, { hours: 1 })),
      time(DateTime.add(input.now, { years: VALID_YEARS })),
    ),
    name,
    spki,
    der(
      0xa3,
      sequence(
        extension(SUBJECT_ALT_NAME, false, der(0x30, altNames)),
        extension(BASIC_CONSTRAINTS, true, sequence()),
        // digitalSignature only: a BIT STRING with 7 unused bits.
        extension(KEY_USAGE, true, Buffer.from([0x03, 0x02, 0x07, 0x80])),
        extension(EXTENDED_KEY_USAGE, false, sequence(oid(SERVER_AUTH))),
      ),
    ),
  );
  const signature = NodeCrypto.sign("sha256", tbs, privateKey);
  const certificate = sequence(
    tbs,
    algorithm,
    der(0x03, Buffer.concat([Buffer.from([0]), signature])),
  );
  const base64 = certificate.toString("base64").replace(/(.{64})/g, "$1\n");
  return `-----BEGIN CERTIFICATE-----\n${base64.trimEnd()}\n-----END CERTIFICATE-----\n`;
}

/** SHA-256 of the certificate's public key (SPKI DER), lowercase hex: what invite links carry. */
const publicKeyFingerprint = (certificate: NodeCrypto.X509Certificate): string =>
  NodeCrypto.createHash("sha256")
    .update(certificate.publicKey.export({ type: "spki", format: "der" }))
    .digest("hex");

export const certificateFingerprint = (certificatePem: string): string =>
  publicKeyFingerprint(new NodeCrypto.X509Certificate(certificatePem));

/** The IPv4 addresses a certificate names, to tell whether a new LAN address needs re-signing. */
export const certificateIpAddresses = (certificatePem: string): ReadonlyArray<string> =>
  (new NodeCrypto.X509Certificate(certificatePem).subjectAltName ?? "")
    .split(", ")
    .flatMap((entry) => (entry.startsWith("IP Address:") ? [entry.slice(11)] : []));

export class PinnedCertificateMismatch extends Schema.TaggedError<PinnedCertificateMismatch>()(
  "PinnedCertificateMismatch",
  {},
) {
  override get message() {
    return "The group's certificate does not match the invite link.";
  }
}

export class PeerNotOnLan extends Schema.TaggedError<PeerNotOnLan>()("PeerNotOnLan", {}) {
  override get message() {
    return "The group's computer is not on this local network.";
  }
}

export class TlsHandshakeTimeout extends Schema.TaggedError<TlsHandshakeTimeout>()(
  "TlsHandshakeTimeout",
  {},
) {
  override get message() {
    return "The group's computer did not finish the secure connection in time.";
  }
}

const HANDSHAKE_TIMEOUT_MS = 10_000;

type CreateConnection = (
  options: NodeHttp.ClientRequestArgs,
  callback: (error: Error | null, socket: NodeStream.Duplex) => void,
) => undefined;

export interface PinnedConnection {
  /** For node:https and `ws`, which both accept a connection made asynchronously. */
  readonly createConnection: CreateConnection;
  /** Destroys connections still in their handshake, for a request that was given up. */
  readonly cancel: () => void;
}

/**
 * Connections that finish the TLS handshake and check that the peer is on the LAN and shows the
 * pinned public key before the request, and so any credential, is written. A handshake that
 * does not finish in time fails.
 */
export const pinnedConnection = (
  fingerprint: string,
  options: {
    readonly handshakeTimeoutMs?: number;
    readonly isAllowedPeer?: (address: string | undefined) => boolean;
  } = {},
): PinnedConnection => {
  const pending = new Set<NodeTls.TLSSocket>();
  const isAllowedPeer = options.isAllowedPeer ?? isLanAddress;
  const createConnection: CreateConnection = (request, callback) => {
    const host = request.host ?? "localhost";
    const socket = NodeTls.connect({
      host,
      port: Number(request.port),
      ...(NodeNet.isIP(host) === 0 ? { servername: host } : {}),
      rejectUnauthorized: false,
      ALPNProtocols: ["http/1.1"],
    });
    pending.add(socket);
    let settled = false;
    const settle = (error: Error | null) => {
      if (settled) return;
      settled = true;
      pending.delete(socket);
      socket.off("error", settle);
      socket.setTimeout(0);
      if (error !== null) socket.destroy();
      // The HTTP client listens only from its next tick; an error before that must not throw.
      else socket.on("error", () => undefined);
      callback(error, socket);
    };
    socket.once("error", settle);
    socket.setTimeout(options.handshakeTimeoutMs ?? HANDSHAKE_TIMEOUT_MS, () =>
      settle(new TlsHandshakeTimeout({})),
    );
    socket.once("secureConnect", () => {
      if (!isAllowedPeer(socket.remoteAddress)) return settle(new PeerNotOnLan({}));
      const certificate = socket.getPeerX509Certificate();
      if (certificate === undefined || publicKeyFingerprint(certificate) !== fingerprint) {
        return settle(new PinnedCertificateMismatch({}));
      }
      settle(null);
    });
    return undefined;
  };
  return {
    createConnection,
    cancel: () => {
      for (const socket of pending) socket.destroy();
      pending.clear();
    },
  };
};
