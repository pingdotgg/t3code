import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { DEFAULT_HOSTED_APP_URL } from "@t3tools/shared/connectAuth";
import { afterEach, expect, it, vi } from "vite-plus/test";

import appleAppSiteAssociation from "../web/public/.well-known/apple-app-site-association.json";
import assetLinks from "../web/public/.well-known/assetlinks.json";

// Keep config parsing independent of local env files and build credentials.
vi.mock("../../scripts/lib/public-config.ts", () => ({
  loadRepoEnv: () => ({ ...process.env }),
}));

afterEach(() => {
  vi.unstubAllEnvs();
});

async function loadConfig(variant: string | undefined) {
  vi.resetModules();
  vi.stubEnv("APP_VARIANT", variant);
  return (await import("./app.config.ts")).default;
}

// expo-updates Android's CertificateChain.isCodeSigningCertificate() requires
// X509v3 Key Usage digitalSignature and Extended Key Usage codeSigning. Node's
// X509Certificate API does not expose the raw keyUsage bits, so parse the DER
// directly; without them every OTA and rollback is rejected on device.
const KEY_USAGE_OID = Buffer.from([0x06, 0x03, 0x55, 0x1d, 0x0f]); // 2.5.29.15
const CODE_SIGNING_EKU_OID = Buffer.from([
  0x06, 0x08, 0x2b, 0x06, 0x01, 0x05, 0x05, 0x07, 0x03, 0x03,
]); // 1.3.6.1.5.5.7.3.3

type DerTlv = { tag: number; contentStart: number; end: number };

function readDerTlv(der: Buffer, offset: number): DerTlv | undefined {
  if (offset + 2 > der.length) return undefined;
  const tag = der[offset];
  const firstLengthByte = der[offset + 1];
  if (tag === undefined || firstLengthByte === undefined) return undefined;

  let contentStart = offset + 2;
  let length = firstLengthByte;
  if ((length & 0x80) !== 0) {
    const lengthByteCount = length & 0x7f;
    if (
      lengthByteCount === 0 ||
      lengthByteCount > 4 ||
      contentStart + lengthByteCount > der.length
    ) {
      return undefined;
    }
    length = 0;
    for (let index = 0; index < lengthByteCount; index += 1) {
      const byte = der[contentStart + index];
      if (byte === undefined) return undefined;
      length = length * 256 + byte;
    }
    contentStart += lengthByteCount;
  }

  const end = contentStart + length;
  return end > der.length ? undefined : { tag, contentStart, end };
}

function hasDigitalSignatureKeyUsage(der: Buffer): boolean {
  const oidOffset = der.indexOf(KEY_USAGE_OID);
  if (oidOffset === -1) return false;

  let value = readDerTlv(der, oidOffset + KEY_USAGE_OID.length);
  if (value?.tag === 0x01) {
    value = readDerTlv(der, value.end); // Skip the critical BOOLEAN.
  }
  if (value?.tag !== 0x04) return false; // extnValue OCTET STRING

  const bitString = readDerTlv(der, value.contentStart);
  if (bitString?.tag !== 0x03) return false;
  const unusedBits = der[bitString.contentStart];
  const firstDataByte = der[bitString.contentStart + 1];
  if (unusedBits === undefined || firstDataByte === undefined) return false;

  // Digital Signature is bit 0 of the keyUsage BIT STRING.
  return (firstDataByte & 0x80) !== 0;
}

function hasCodeSigningExtendedKeyUsage(der: Buffer): boolean {
  return der.indexOf(CODE_SIGNING_EKU_OID) !== -1;
}

it.each(["prod"])("rejects APP_VARIANT=%j before selecting production IDs", async (value) => {
  await expect(loadConfig(value)).rejects.toThrow(
    "APP_VARIANT must be development, preview, or production.",
  );
});

it.each([
  [undefined, "com.t3tools.t3code"],
  ["production", "com.t3tools.t3code"],
])("keeps the iOS and Android identifiers for APP_VARIANT=%j", async (value, identifier) => {
  const config = await loadConfig(value);
  expect(config.ios?.bundleIdentifier).toBe(identifier);
  expect(config.android?.package).toBe(identifier);
  // Copied thread links open this app only while app.t3.codes lists it.
  const host = new URL(DEFAULT_HOSTED_APP_URL).host;
  expect(config.ios?.associatedDomains).toContain(`applinks:${host}`);
  expect(appleAppSiteAssociation.applinks.details[0]?.appIDs).toContain(
    `${config.ios?.appleTeamId}.${identifier}`,
  );
  expect(config.android?.intentFilters?.[0]?.data).toEqual([
    { scheme: "https", host, pathPrefix: "/threads/" },
  ]);
  expect(assetLinks.map((link) => link.target.package_name)).toContain(identifier);
});

it("configures a standalone Android release without upstream OTA", async () => {
  vi.stubEnv("T3CODE_ANDROID_PACKAGE", "com.uiliugang.t3code");
  vi.stubEnv("T3CODE_ANDROID_VERSION_CODE", "42");
  vi.stubEnv("T3CODE_MOBILE_VERSION", "1.2.3");
  vi.stubEnv("T3CODE_MOBILE_UPDATES_ENABLED", "0");
  const config = await loadConfig("production");
  expect(config.android?.package).toBe("com.uiliugang.t3code");
  expect(config.android?.versionCode).toBe(42);
  expect(config.version).toBe("1.2.3");
  expect(config.updates?.enabled).toBe(false);
  expect(config.android?.blockedPermissions).toContain(
    "android.permission.REQUEST_INSTALL_PACKAGES",
  );
});

it.each([
  [undefined, true],
  ["0", false],
] as const)(
  "enables APK installation only in builds configured with an update source (T3CODE_MOBILE_UPDATES_ENABLED=%j)",
  async (updatesEnabled, expectedUpdatesEnabled) => {
    vi.stubEnv("T3CODE_ANDROID_APK_UPDATE_URL", "https://example.com/android-update.json");
    if (updatesEnabled !== undefined) {
      vi.stubEnv("T3CODE_MOBILE_UPDATES_ENABLED", updatesEnabled);
    }
    const config = await loadConfig("production");
    expect(config.extra?.androidApkUpdateUrl).toBe("https://example.com/android-update.json");
    expect(config.updates?.enabled).toBe(expectedUpdatesEnabled);
    expect(config.android?.permissions).toContain("android.permission.REQUEST_INSTALL_PACKAGES");
    expect(config.android?.blockedPermissions).not.toContain(
      "android.permission.REQUEST_INSTALL_PACKAGES",
    );
  },
);

it.each(["http://example.com/update.json", "https://user:password@example.com/update.json"])(
  "rejects an unsafe APK update source: %s",
  async (url) => {
    vi.stubEnv("T3CODE_ANDROID_APK_UPDATE_URL", url);
    await expect(loadConfig("production")).rejects.toThrow(
      "must be an HTTPS URL without credentials",
    );
  },
);

it.each(["0", "1.5", "NaN", "2100000001"])("rejects Android versionCode=%s", async (value) => {
  vi.stubEnv("T3CODE_ANDROID_VERSION_CODE", value);
  await expect(loadConfig("production")).rejects.toThrow("T3CODE_ANDROID_VERSION_CODE must be");
});

it("configures self-hosted Expo updates with code signing", async () => {
  vi.stubEnv("T3CODE_MOBILE_UPDATES_URL", "https://ota.uiliugang.site/expo/manifest");
  vi.stubEnv("T3CODE_MOBILE_CODE_SIGNING_CERT", "./certs/fork-ota-certificate.pem");
  const config = await loadConfig("production");
  expect(config.updates?.enabled).toBe(true);
  expect(config.updates?.url).toBe("https://ota.uiliugang.site/expo/manifest");
  expect(config.updates?.codeSigningCertificate).toBe("./certs/fork-ota-certificate.pem");
  expect(config.updates?.codeSigningMetadata).toEqual({
    keyid: "main",
    alg: "rsa-v1_5-sha256",
  });
});

it("ships an expo-updates Android code-signing certificate", () => {
  const certificatePath = NodePath.resolve(import.meta.dirname, "certs/fork-ota-certificate.pem");
  const certificate = new NodeCrypto.X509Certificate(NodeFS.readFileSync(certificatePath));

  // Without these two flags Android's CertificateChain rejects every OTA and
  // rollback, so a regenerated certificate must keep them.
  expect(hasDigitalSignatureKeyUsage(certificate.raw)).toBe(true);
  expect(hasCodeSigningExtendedKeyUsage(certificate.raw)).toBe(true);

  expect(certificate.subject).toBe(certificate.issuer);
  expect(certificate.verify(certificate.publicKey)).toBe(true);
  expect(new Date(certificate.validTo).getTime()).toBeGreaterThan(
    new Date(certificate.validFrom).getTime(),
  );
  expect(certificate.publicKey.asymmetricKeyType).toBe("rsa");
  expect(certificate.publicKey.asymmetricKeyDetails).toMatchObject({ modulusLength: 2048 });
  expect(certificate.signatureAlgorithm).toBe("sha256WithRSAEncryption");
});

it.each(["http://ota.uiliugang.site/expo/manifest", "https://user:pass@ota.uiliugang.site/expo"])(
  "rejects an unsafe Expo updates source: %s",
  async (url) => {
    vi.stubEnv("T3CODE_MOBILE_UPDATES_URL", url);
    await expect(loadConfig("production")).rejects.toThrow(
      "T3CODE_MOBILE_UPDATES_URL must be an HTTPS URL without credentials.",
    );
  },
);
