import { sha256 } from "@noble/hashes/sha2";
import { connectDeviceVerificationCode, EnvironmentId } from "@t3tools/contracts";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

export const PHONE_QR_PREFIX = "t3code://tailscale#";
export const MAX_PHONE_HOSTS = 8;
const invite = Schema.Struct({
  expires: Schema.Int,
  hosts: Schema.Array(
    Schema.Struct({
      url: Schema.String,
      environmentId: EnvironmentId,
      pairId: Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9_-]{43}$/u)),
    }),
  ),
});
export type PhoneInvite = typeof invite.Type;
const encode = Schema.encodeSync(Schema.fromJsonString(invite));
const decode = Schema.decodeUnknownOption(Schema.fromJsonString(invite));

export function encodePhoneInvite(value: PhoneInvite): string {
  return PHONE_QR_PREFIX + Base64Url.encode(encode(value));
}

// Treat a scan as untrusted. No arbitrary destinations, mixed tailnets or duplicate identities.
export function readPhoneInvite(value: string): PhoneInvite | null {
  const text = value.trim();
  if (!text.startsWith(PHONE_QR_PREFIX) || text.length > 2100) return null;
  const bytes = Base64Url.decodeString(text.slice(PHONE_QR_PREFIX.length));
  if (Result.isFailure(bytes)) return null;
  const parsed = decode(bytes.success);
  if (parsed._tag === "None") return null;
  const { hosts } = parsed.value;
  if (hosts.length === 0 || hosts.length > MAX_PHONE_HOSTS) return null;
  const suffixes = new Set<string>();
  const urls = new Set<string>();
  const ids = new Set<string>();
  const requests = new Set<string>();
  for (const { url, environmentId, pairId } of hosts) {
    if (
      !/^https:\/\/[a-z0-9][a-z0-9-]{0,62}\.[a-z0-9][a-z0-9-]{0,62}\.ts\.net(?::[1-9][0-9]{0,4})?\/$/u.test(
        url,
      )
    )
      return null;
    const host = url.slice(8, -1);
    const [name, port] = host.split(":");
    if (port && (Number(port) > 65535 || port === "443")) return null;
    suffixes.add(name!.slice(name!.indexOf(".")));
    urls.add(url);
    ids.add(environmentId);
    requests.add(pairId);
  }
  return suffixes.size === 1 &&
    urls.size === hosts.length &&
    ids.size === hosts.length &&
    requests.size === hosts.length
    ? parsed.value
    : null;
}

// Committing to the complete list also catches a scan with a computer added or swapped.
export function phoneVerificationCode(
  value: PhoneInvite,
  peer: { readonly thumbprint: string; readonly attempt: string },
) {
  return connectDeviceVerificationCode(
    Base64Url.encode(
      sha256(new TextEncoder().encode(peer.thumbprint + "." + peer.attempt + "." + encode(value))),
    ),
  );
}
