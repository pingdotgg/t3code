import { DESKTOP_APP_ID } from "./productIdentity.ts";

// Ed25519 SPKI (DER, base64). The private half is the T3CODEJP_MAC_UPDATE_SIGNING_KEY release secret.
export const MAC_UPDATE_PUBLIC_KEY = "MCowBQYDK2VwAyEAG6d04Vi25KtkTcoBfttXd5L1zzgESL3W6yXnYFm4b5w=";

export function macUpdateArchiveArchitecture(archiveName: string): "arm64" | "x64" | undefined {
  if (archiveName.endsWith("-arm64.zip")) return "arm64";
  if (archiveName.endsWith("-x64.zip")) return "x64";
}

/**
 * Unsigned macOS builds bypass Squirrel.Mac's code-signature check, so each update ZIP carries an
 * Ed25519 signature over this message, binding the product, version, CPU, and exact archive.
 */
export function macUpdateSignedMessage(input: {
  readonly version: string;
  readonly arch: string;
  readonly sha512: string;
}): string {
  return ["t3codejp-mac-update/v1", DESKTOP_APP_ID, input.version, input.arch, input.sha512].join(
    "\n",
  );
}
