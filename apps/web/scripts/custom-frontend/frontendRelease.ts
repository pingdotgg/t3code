// oxlint-disable effecttsgo/node-builtin-import -- Shared by plain Node CLIs and services on the user's machine, outside the Effect runtime.
/**
 * What a published build looks like. `latest.json` in the GitHub release for one T3 Code version
 * holds a signed description of an archive. The archive carries only the files that differ from
 * that app's bundled client, which every user already has.
 */
import * as NodeCrypto from "node:crypto";

/** Raise when an older helper could no longer install the archive. */
export const RELEASE_FORMAT = 1;
export const DESCRIPTOR = "latest.json";
export const releaseTag = (appVersion: string) => `better-t3-${appVersion}`;

export interface Release {
  readonly format: number;
  readonly appVersion: string;
  readonly commit: string;
  /** Publish time in ms. Orders builds of one app version, so an old one can't be replayed. */
  readonly sequence: number;
  /** What changed for the person, newest first, from docs/custom-frontend/changes.md. */
  readonly changes: ReadonlyArray<string>;
  readonly archive: Archive;
  /** The whole build, for someone whose T3 Code is newer than any build. Older releases lack it. */
  readonly complete?: Archive;
}

export interface Archive {
  readonly name: string;
  readonly sha256: string;
  readonly size: number;
}

/** `manifest.json` in the archive: every file of the build. `shared` ones come from the app. */
export interface Manifest {
  readonly files: Record<string, { readonly sha256: string; readonly shared: boolean }>;
}

/** What `next` changes for someone who has `installed`, however many builds they skipped. */
export function changesSince(
  next: Pick<Release, "changes">,
  installed: Pick<Release, "changes"> | null,
): ReadonlyArray<string> {
  const known = new Set(installed?.changes);
  return next.changes.filter((change) => !known.has(change)).slice(0, 6);
}

export const sha256 = (bytes: Uint8Array) =>
  NodeCrypto.createHash("sha256").update(bytes).digest("hex");

export function signRelease(release: Release, privateKey: string): string {
  const payload = JSON.stringify(release);
  const signature = NodeCrypto.sign(null, Buffer.from(payload), privateKey).toString("base64");
  return JSON.stringify({ payload, signature });
}

/** Orders T3 Code versions the way semver does: 0.1.19-nightly.2 < 0.1.19-nightly.10 < 0.1.19. */
export function compareVersions(a: string, b: string): number {
  const left = versionParts(a);
  const right = versionParts(b);
  const core = compareParts(left.core, right.core);
  if (core !== 0) return core;
  if (left.rest.length === 0 || right.rest.length === 0) {
    return Math.sign(right.rest.length - left.rest.length);
  }
  return compareParts(left.rest, right.rest);
}

function versionParts(version: string) {
  const [core = "", ...rest] = version.split("-");
  return { core: core.split("."), rest: rest.join("-").split(".").filter(Boolean) };
}

function compareParts(a: ReadonlyArray<string>, b: ReadonlyArray<string>): number {
  for (let index = 0; index < Math.max(a.length, b.length); index++) {
    const order = (a[index] ?? "").localeCompare(b[index] ?? "", "en", { numeric: true });
    if (order !== 0) return Math.sign(order);
  }
  return 0;
}

/**
 * Returns the release only if `publicKey` signed it. With an `appVersion` it must be for exactly
 * that one.
 */
export function openRelease(text: string, publicKey: string, appVersion?: string): Release {
  const { payload, signature } = JSON.parse(text) as { payload: string; signature: string };
  if (!NodeCrypto.verify(null, Buffer.from(payload), publicKey, Buffer.from(signature, "base64"))) {
    throw new Error("The build's signature is not valid");
  }
  const release = JSON.parse(payload) as Release;
  if (release.format !== RELEASE_FORMAT) {
    throw new Error(`The build needs a newer Better T3 helper (format ${release.format})`);
  }
  if (appVersion !== undefined && release.appVersion !== appVersion) {
    throw new Error(`The build is for ${release.appVersion}, not ${appVersion}`);
  }
  return release;
}
