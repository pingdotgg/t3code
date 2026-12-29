// oxlint-disable effecttsgo/node-builtin-import -- hashes inside database transactions, which run outside Effect.
import * as NodeCrypto from "node:crypto";

import { CABRICODE_POLICY_PROVIDERS } from "@t3tools/contracts/cabricodeAdmin";
import { ManagedPolicyDocument } from "@t3tools/contracts/managedPolicy";
import { ServerSettings } from "@t3tools/contracts/settings";
import * as Schema from "effect/Schema";

/** Part of what a machine checks (`aud`), so the pointer and the token must spell it alike. */
export const policyUrlOf = (publicOrigin: string, orgSlug: string) =>
  `${publicOrigin}/v1/policies/${encodeURIComponent(orgSlug)}/policy.jwt`;

/** The JSON a host hashes, with the keys in the schema's order. */
export const encodePolicyJson = Schema.encodeSync(Schema.fromJsonString(ManagedPolicyDocument));

/** What `ManagedPolicy.loadedPolicy` in `apps/server` reports for the same document. */
export const policyFingerprint = (document: ManagedPolicyDocument) =>
  NodeCrypto.createHash("sha256").update(encodePolicyJson(document)).digest("hex").slice(0, 12);

/** A host reads at most 1 MiB of token, and base64 adds a third. */
const MAX_POLICY_BYTES = 512 * 1024;
/** `\u0000` and halves of a surrogate pair: JSON can escape them, and `jsonb` stores neither. */
const UNSTORABLE = /(?:^|[^\\])(?:\\\\)*\\u(?:0000|d[89a-f])/iu;
export const isStorableJson = (json: string) => !UNSTORABLE.test(json);

/**
 * Why hosts would not start with this policy, as far as the cloud can tell, or undefined. A host
 * also checks the value of each setting, against its own version.
 */
export const policyProblem = (document: ManagedPolicyDocument): string | undefined => {
  if (document.remote !== undefined) return "A hosted policy cannot point at another one.";
  const json = encodePolicyJson(document);
  if (Buffer.byteLength(json) > MAX_POLICY_BYTES) return "The policy is larger than 512 KiB.";
  if (!isStorableJson(json)) return "The policy contains a character that cannot be stored.";
  // Also refuses retired settings. A host rewrites those, and then reports another fingerprint.
  const setting = Object.keys(document.settings ?? {}).find(
    (path) => !Object.hasOwn(ServerSettings.fields, path.split(".")[0] ?? ""),
  );
  if (setting !== undefined) return `"${setting}" is not a setting that a policy can manage.`;
  const { allowedDrivers = [], instances = {} } = document.limits?.providers ?? {};
  for (const driver of allowedDrivers) {
    if (!CABRICODE_POLICY_PROVIDERS.some((known) => known.driver === driver)) {
      return `"${driver}" is not a known provider.`;
    }
  }
  for (const [driver, pin] of Object.entries(instances)) {
    const known = CABRICODE_POLICY_PROVIDERS.find((provider) => provider.driver === driver);
    if (known === undefined) return `"${driver}" is not a known provider.`;
    for (const field of ["binaryPath", "launchArgs"] as const) {
      if (pin[field] !== undefined && !known.pins.includes(field)) {
        return `${known.label} has no ${field} setting.`;
      }
    }
    // Windows ignores the case of a variable's name.
    const names = (pin.environment ?? []).map(({ name }) => name.toUpperCase());
    if (new Set(names).size < names.length) {
      return `The environment of ${known.label} names a variable twice.`;
    }
  }
  return undefined;
};
