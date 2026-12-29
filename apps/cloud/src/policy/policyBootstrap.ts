// oxlint-disable effecttsgo/node-builtin-import -- pure functions that need one hash.
import * as NodeCrypto from "node:crypto";

import type { CabriCodeOrgPolicyBootstrap } from "@t3tools/contracts/cabricodeAdmin";
import { WINDOWS_POLICY_KEY } from "@t3tools/shared/managedPolicyFile";

const escapeXml = (text: string) =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

type PlistValue = string | number | true | ReadonlyArray<PlistValue> | PlistDict;
interface PlistDict {
  readonly [key: string]: PlistValue;
}
const isList = (value: PlistValue): value is ReadonlyArray<PlistValue> => Array.isArray(value);

const plistValue = (value: PlistValue, indent: string): string => {
  const inner = `${indent}  `;
  if (typeof value === "string") return `${indent}<string>${escapeXml(value)}</string>`;
  if (value === true) return `${indent}<true />`;
  if (typeof value === "number") return `${indent}<integer>${value}</integer>`;
  if (isList(value)) {
    return `${indent}<array>\n${value.map((item) => plistValue(item, inner)).join("\n")}\n${indent}</array>`;
  }
  return `${indent}<dict>\n${Object.entries(value)
    .map(([key, item]) => `${inner}<key>${key}</key>\n${plistValue(item, inner)}`)
    .join("\n")}\n${indent}</dict>`;
};

/** The same for the same profile, so that a device sees a new one only when something changed. */
const stableUuid = (content: string) => {
  const hex = NodeCrypto.createHash("sha256").update(content).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
};

/**
 * The pointer in each form a host reads. The profile has to equal what `macosProfile` in
 * `apps/server` writes, which `fork-tests/` checks; that app is not part of the cloud's image.
 */
export const makeBootstrap = (input: {
  readonly organization: string;
  readonly policyUrl: string;
  readonly publicKeys: ReadonlyArray<string>;
}): CabriCodeOrgPolicyBootstrap => {
  const { policyUrl, publicKeys } = input;
  // No control characters, which XML cannot hold.
  const organization = input.organization.replace(/\p{Cc}+/gu, " ").trim();
  const pointer = {
    schemaVersion: 1,
    organization,
    remote: { url: policyUrl, publicKeys, required: true },
  } as const;
  const json = JSON.stringify(pointer);
  const [profileUuid, payloadUuid] = ["profile", "payload"].map((part) =>
    stableUuid(`${part} ${json}`),
  ) as [string, string];
  const profile: PlistDict = {
    PayloadContent: [
      {
        PayloadDisplayName: "CabriCode policy",
        PayloadIdentifier: `com.cabricode.desktop.policy.${payloadUuid}`,
        PayloadType: "com.cabricode.desktop",
        PayloadUUID: payloadUuid,
        PayloadVersion: 1,
        ...pointer,
      },
    ],
    PayloadDescription: "Configures CabriCode for every user on this Mac.",
    PayloadDisplayName: `CabriCode policy for ${organization}`,
    PayloadIdentifier: "com.cabricode.desktop.policy",
    PayloadOrganization: organization,
    PayloadScope: "System",
    PayloadType: "Configuration",
    PayloadUUID: profileUuid,
    PayloadVersion: 1,
  };
  // ASCII only: regedit reads a file without a byte order mark in the machine's own code page.
  const registryJson = json
    .replace(/[^\x20-\x7e]/g, (unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`)
    .replace(/[\\"]/g, "\\$&");
  return {
    policyUrl,
    publicKeys,
    policyJson: `${JSON.stringify(pointer, null, 2)}\n`,
    macosMobileconfig: `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
${plistValue(profile, "")}
</plist>
`,
    // The template's values cannot hold a pointer, so it goes into `Policy` as a whole.
    windowsReg: [
      "Windows Registry Editor Version 5.00",
      "",
      `[${WINDOWS_POLICY_KEY.replace(/^HKLM/, "HKEY_LOCAL_MACHINE")}]`,
      `"Policy"="${registryJson}"`,
      "",
      "",
    ].join("\r\n"),
  };
};
